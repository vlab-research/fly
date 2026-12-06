package main

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v4/pgxpool"
)

// The imperative shell of --mode=sentinel. The decisions live in sentinel.go.

// SentinelSink persists progress after every slice. nil keeps it on stdout only.
type SentinelSink interface {
	Save(ctx context.Context, p SentinelProgress) error
}

type SentinelRunner struct {
	Pool       *pgxpool.Pool
	AcctExpr   string
	PlatExpr   string
	Slices     int
	WriteBatch int
	AsOf       string
	DryRun     bool
	Timeout    time.Duration
	Log        func(string)
	Sink       SentinelSink

	// notableLogged caps, per outcome, the per-row log of rows that are not a
	// plain inference. They are expected to be few and are listed so a human can
	// inspect them.
	notableLogged map[Outcome]int
}

const (
	maxNotableLogged = 200
	// lookupBatch is the users per account-lookup statement: one UNION ALL
	// branch, and two placeholders, each.
	lookupBatch = 100
)

// Run processes slices from p.NextSlice until the keyspace ends or maxSlices
// slices have been done in this process (0 = no limit). It returns the progress
// to resume from, including on error: that progress only ever includes slices
// whose writes have all completed.
func (r *SentinelRunner) Run(ctx context.Context, p SentinelProgress, maxSlices int) (SentinelProgress, error) {
	p.Slices, p.DryRun = r.Slices, r.DryRun
	if p.Totals.Labels == nil {
		p.Totals.Labels = map[string]int64{}
	}

	for done := 0; p.NextSlice < r.Slices && (maxSlices == 0 || done < maxSlices); done++ {
		s := SliceAt(p.NextSlice, r.Slices)
		started := time.Now()

		rows, err := r.read(ctx, s)
		if err != nil {
			return p, fmt.Errorf("reading slice %d %s: %w", s.Index, s, err)
		}

		accounts, err := r.userAccounts(ctx, UsersToLookUp(rows))
		if err != nil {
			return p, fmt.Errorf("looking up accounts for slice %d %s: %w", s.Index, s, err)
		}

		plan := PlanSlice(rows, accounts)
		r.logNotable(s, plan.Notable)

		if !r.DryRun {
			for _, chunk := range Chunk(plan.Writes, r.WriteBatch) {
				n, err := r.write(ctx, chunk)
				if err != nil {
					return p, fmt.Errorf("writing slice %d %s: %w", s.Index, s, err)
				}
				plan.Tally.Written += n
			}
		}

		p.Totals = p.Totals.Plus(plan.Tally)
		p.NextSlice++
		p.SlicesDone++
		p.Done = p.NextSlice == r.Slices
		r.save(ctx, p)

		t := plan.Tally
		r.logf("slice %d/%d %s null=%d derived=%d inferred=%d no_other_account=%d ambiguous=%d bad_json=%d written=%d | total null=%d derived=%d inferred=%d sentinel=%d written=%d | %.2fs",
			s.Index+1, r.Slices, s, t.NullFound, t.Derived, t.Inferred, t.NoOtherAccount, t.Ambiguous, t.BadJSON, t.Written,
			p.Totals.NullFound, p.Totals.Derived, p.Totals.Inferred, p.Totals.Sentinel(), p.Totals.Written, time.Since(started).Seconds())
		if !r.DryRun && t.Written != t.NullFound {
			r.logf("NOTE: slice %d wrote %d of %d rows; the rest were filled between the read and the write", s.Index+1, t.Written, t.NullFound)
		}
	}
	return p, nil
}

func (r *SentinelRunner) read(ctx context.Context, s Slice) ([]NullRow, error) {
	q, args := SliceReadQuery(r.AcctExpr, r.PlatExpr, s, r.AsOf)

	ctx, cancel := context.WithTimeout(ctx, r.Timeout)
	defer cancel()

	rows, err := r.Pool.Query(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []NullRow
	for rows.Next() {
		var n NullRow
		if err := rows.Scan(&n.Hsh, &n.UserID, &n.Account, &n.Platform, &n.ValidJSON, &n.Source, &n.EventType); err != nil {
			return nil, err
		}
		out = append(out, n)
	}
	return out, rows.Err()
}

// userAccounts finds every real account each user has in messages. It walks
// all the users in lockstep, one statement per round per lookupBatch users, and
// a round only carries the users whose previous round found an account, so the
// rounds number one more than the most accounts any of them has.
func (r *SentinelRunner) userAccounts(ctx context.Context, users []string) (map[string][]string, error) {
	acc := map[string][]string{}
	open := make([]AccountCursor, len(users))
	for i, u := range users {
		open[i] = AccountCursor{UserID: u}
	}

	for len(open) > 0 {
		found := map[string]string{}
		for _, chunk := range Chunk(open, lookupBatch) {
			if err := r.nextAccounts(ctx, chunk, found); err != nil {
				return nil, err
			}
		}
		open = AdvanceCursors(acc, open, found)
	}
	return acc, nil
}

func (r *SentinelRunner) nextAccounts(ctx context.Context, cs []AccountCursor, found map[string]string) error {
	q, args := NextAccountQuery(cs, r.AsOf)

	ctx, cancel := context.WithTimeout(ctx, r.Timeout)
	defer cancel()

	rows, err := r.Pool.Query(ctx, q, args...)
	if err != nil {
		return err
	}
	defer rows.Close()

	for rows.Next() {
		var u, a string
		if err := rows.Scan(&u, &a); err != nil {
			return err
		}
		found[u] = a
	}
	return rows.Err()
}

func (r *SentinelRunner) write(ctx context.Context, ws []Write) (int64, error) {
	q, args := SentinelUpdateQuery(ws)

	ctx, cancel := context.WithTimeout(ctx, r.Timeout)
	defer cancel()

	tag, err := r.Pool.Exec(ctx, q, args...)
	if err != nil {
		return 0, err
	}
	return tag.RowsAffected(), nil
}

// save runs after the slice's writes have all returned, never before, for the
// reason Runner.save gives: a position ahead of its work skips rows for good. A
// failure is a warning, because the slice is already durable and the totals are
// still on stdout.
func (r *SentinelRunner) save(ctx context.Context, p SentinelProgress) {
	if r.Sink == nil {
		return
	}
	if err := r.Sink.Save(ctx, p); err != nil {
		r.logf("WARNING: could not persist progress (the run continues; a restart redoes the slices since the last save): %v", err)
	}
}

func (r *SentinelRunner) logNotable(s Slice, ds []Decision) {
	if r.notableLogged == nil {
		r.notableLogged = map[Outcome]int{}
	}
	for _, d := range ds {
		o := d.Reason.Outcome
		if r.notableLogged[o] >= maxNotableLogged {
			continue
		}
		r.notableLogged[o]++
		r.logf("%s slice=%d hsh=%d userid=%s account=%q platform=%s reason=%s",
			strings.ToUpper(string(o)), s.Index+1, d.Hsh, d.UserID, d.Account, d.Platform, d.Reason)
		if r.notableLogged[o] == maxNotableLogged {
			r.logf("%s: %d rows listed, no more will be", strings.ToUpper(string(o)), maxNotableLogged)
		}
	}
}

func (r *SentinelRunner) logf(format string, a ...interface{}) {
	if r.Log != nil {
		r.Log(fmt.Sprintf(format, a...))
	}
}

// SentinelStore persists SentinelProgress under one cursor key.
type SentinelStore struct {
	Pool    *pgxpool.Pool
	Key     string
	Timeout time.Duration
}

func (s *SentinelStore) Load(ctx context.Context) (SentinelProgress, error) {
	q, args := SentinelLoadQuery(s.Key)

	ctx, cancel := context.WithTimeout(ctx, s.Timeout)
	defer cancel()

	rows, err := s.Pool.Query(ctx, q, args...)
	if err != nil {
		return SentinelProgress{}, fmt.Errorf("reading %s: %w", CursorTable, err)
	}
	defer rows.Close()

	var stored []StoredRow
	for rows.Next() {
		var r StoredRow
		if err := rows.Scan(&r.Key, &r.Hsh, &r.Batches, &r.Count, &r.Done); err != nil {
			return SentinelProgress{}, fmt.Errorf("reading %s: %w", CursorTable, err)
		}
		stored = append(stored, r)
	}
	if err := rows.Err(); err != nil {
		return SentinelProgress{}, fmt.Errorf("reading %s: %w", CursorTable, err)
	}
	return ProgressFromRows(s.Key, stored)
}

func (s *SentinelStore) Save(ctx context.Context, p SentinelProgress) error {
	q, args := SentinelSaveQuery(s.Key, p)

	ctx, cancel := context.WithTimeout(ctx, s.Timeout)
	defer cancel()

	if _, err := s.Pool.Exec(ctx, q, args...); err != nil {
		return fmt.Errorf("writing %s: %w", CursorTable, err)
	}
	return nil
}
