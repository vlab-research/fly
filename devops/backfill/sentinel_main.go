package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"

	"github.com/jackc/pgx/v4/pgxpool"
)

// runSentinel is --mode=sentinel's shell: banner, confirmation, cursor, loop.
func runSentinel(cfg config) error {
	acctExpr, err := ReadExpr(filepath.Join(cfg.sqlDir, "messages-account-id-expr.sql"))
	if err != nil {
		return err
	}
	platExpr, err := ReadExpr(filepath.Join(cfg.sqlDir, "messages-platform-expr.sql"))
	if err != nil {
		return err
	}

	fmt.Println("=========================================")
	fmt.Println("  MESSAGES ACCOUNT SENTINEL PASS")
	fmt.Println("=========================================")
	fmt.Printf("  target       %s\n", redactDSN(cfg.dsn))
	fmt.Printf("  slices       %d (hsh keyspace)\n", cfg.slices)
	fmt.Printf("  write batch  %d rows per UPDATE\n", cfg.writeBatch)
	fmt.Printf("  as of        %q\n", cfg.asOf)
	fmt.Printf("  rule         %s/messages-{account-id,platform}-expr.sql\n", cfg.sqlDir)
	if cfg.cursorKey != "" {
		fmt.Printf("  cursor       %s key=%s\n", CursorTable, cfg.cursorKey)
	}
	if cfg.dryRun {
		fmt.Println("  DRY RUN      counting only: migration 26's REMOVAL GATE. Nothing is written to messages.")
	} else {
		fmt.Println("  LIVE         NULL account_id -> derived account, else the user's only account, else ''")
	}
	fmt.Println("=========================================")

	if !cfg.assumeYes && !cfg.dryRun {
		if err := confirm(cfg.dsn); err != nil {
			return err
		}
	}

	ctx := context.Background()
	pool, err := pgxpool.Connect(ctx, cfg.dsn)
	if err != nil {
		return fmt.Errorf("connecting: %w", err)
	}
	defer pool.Close()

	var sink SentinelSink
	var start SentinelProgress
	if cfg.cursorKey != "" {
		store := &SentinelStore{Pool: pool, Key: cfg.cursorKey, Timeout: cfg.statementTO}
		start, err = store.Load(ctx)
		if err != nil {
			return fmt.Errorf("%w\n(is devops/migrations/31-backfill-cursor.sql applied?)", err)
		}
		if err := CheckResumable(cfg.cursorKey, start, cfg.dryRun, cfg.slices); err != nil {
			return err
		}
		if start.Done {
			fmt.Printf("ALREADY DONE: %s key=%s records a completed run. Its result:\n", CursorTable, cfg.cursorKey)
			for _, l := range SummaryLines(start) {
				fmt.Println(l)
			}
			return nil
		}
		if start.Found {
			fmt.Printf("RESUMING at slice %d/%d (%d null rows found so far, %d written)\n",
				start.NextSlice+1, cfg.slices, start.Totals.NullFound, start.Totals.Written)
		}

		// Prove the sink writes before any work depends on it, as the backfill
		// does. A dry run's cursor is real here: it is what makes the gate
		// resumable.
		probe := start
		probe.Slices, probe.DryRun = cfg.slices, cfg.dryRun
		if probe.Totals.Labels == nil {
			probe.Totals.Labels = map[string]int64{}
		}
		if err := store.Save(ctx, probe); err != nil {
			return fmt.Errorf("%w\n(the cursor table is readable but not writable by this user)", err)
		}
		sink = store
	}

	r := &SentinelRunner{
		Pool:       pool,
		AcctExpr:   acctExpr,
		PlatExpr:   platExpr,
		Slices:     cfg.slices,
		WriteBatch: cfg.writeBatch,
		AsOf:       cfg.asOf,
		DryRun:     cfg.dryRun,
		Timeout:    cfg.statementTO,
		Log:        func(s string) { fmt.Println(s) },
		Sink:       sink,
	}

	res, err := r.Run(ctx, start, cfg.maxSlices)
	for _, l := range SummaryLines(res) {
		fmt.Println(l)
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "\nfailed at slice %d/%d; a restart with the same --cursor-key resumes there\n", res.NextSlice+1, cfg.slices)
		return err
	}
	if !res.Done {
		fmt.Printf("STOPPED at --max-slices=%d; a restart with the same --cursor-key resumes at slice %d\n", cfg.maxSlices, res.NextSlice+1)
	}
	return nil
}
