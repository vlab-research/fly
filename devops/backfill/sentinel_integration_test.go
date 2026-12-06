package main

import (
	"context"
	"fmt"
	"reflect"
	"testing"
	"time"

	"github.com/jackc/pgx/v4/pgxpool"
)

// --mode=sentinel against a real CockroachDB, seeded with fixtureRows(): six rows
// the rule derives, one synthetic row with no account, one poison row. All of
// them start NULL, so the derivable six are exactly what D4 is about, and the
// other two have no account to infer from.

const fixtureDerivable, fixtureNoOtherAccount, fixtureBadJSON = 6, 2, 1

func newSentinel(t *testing.T, pool *pgxpool.Pool, slices int, dryRun bool) *SentinelRunner {
	t.Helper()
	r := newRunner(t, pool, 1)
	return &SentinelRunner{
		Pool:       pool,
		AcctExpr:   r.AcctExpr,
		PlatExpr:   r.PlatExpr,
		Slices:     slices,
		WriteBatch: 2,
		DryRun:     dryRun,
		Timeout:    30 * time.Second,
		Log:        func(string) {},
	}
}

func runSentinelToEnd(t *testing.T, r *SentinelRunner) SentinelProgress {
	t.Helper()
	p, err := r.Run(context.Background(), SentinelProgress{}, 0)
	if err != nil {
		t.Fatalf("run: %v", err)
	}
	if !p.Done {
		t.Fatalf("did not reach the end of the keyspace: %+v", p)
	}
	return p
}

func nullCount(t *testing.T, pool *pgxpool.Pool) int {
	t.Helper()
	var n int
	if err := pool.QueryRow(context.Background(), `SELECT count(*) FROM chatroach.messages WHERE account_id IS NULL`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// The fixture is only a test of the slice seams if its rows land on both sides
// of hsh = 0 and in more than one slice.
func TestTheFixtureSpansTheSignedKeyspace(t *testing.T) {
	pool := testPool(t)
	defer pool.Close()
	seed(t, pool, fixtureRows())

	var neg, pos int
	if err := pool.QueryRow(context.Background(),
		`SELECT count(*) FILTER (WHERE hsh < 0), count(*) FILTER (WHERE hsh >= 0) FROM chatroach.messages`).Scan(&neg, &pos); err != nil {
		t.Fatal(err)
	}
	if neg == 0 || pos == 0 {
		t.Fatalf("fixture hsh all on one side of 0 (neg=%d pos=%d)", neg, pos)
	}
}

func TestSentinelDryRunIsTheExactGateAndWritesNothing(t *testing.T) {
	pool := testPool(t)
	defer pool.Close()
	seed(t, pool, fixtureRows())

	p := runSentinelToEnd(t, newSentinel(t, pool, 16, true))

	want := Tally{NullFound: 8, Derived: fixtureDerivable, NoOtherAccount: fixtureNoOtherAccount, BadJSON: fixtureBadJSON}
	got := p.Totals
	got.Labels = nil
	if !reflect.DeepEqual(got, want) {
		t.Errorf("tally = %+v, want %+v", got, want)
	}
	if p.Totals.Labels["synthetic:timeout"] != 2 || p.Totals.Labels["<invalid-json>"] != 1 {
		t.Errorf("labels = %v", p.Totals.Labels)
	}
	if n := nullCount(t, pool); n != 8 {
		t.Errorf("a dry run wrote: %d NULL rows left of 8", n)
	}
}

// D4: a row the rule attributes gets the derived account, exactly what the
// backfill would write; only the rest get ”.
func TestSentinelLiveWritesTheDerivedAccountOrTheSentinel(t *testing.T) {
	pool := testPool(t)
	defer pool.Close()
	rows := fixtureRows()
	seed(t, pool, rows)

	p := runSentinelToEnd(t, newSentinel(t, pool, 16, false))
	if p.Totals.Written != 8 {
		t.Errorf("written = %d, want 8", p.Totals.Written)
	}

	got := derived(t, pool)
	for _, r := range rows {
		g := got[r.content]
		if g[0] != r.wantAccount {
			t.Errorf("account_id = %q, want %q\n  for %s", g[0], r.wantAccount, r.content)
		}
		wantPlat := r.wantPlatform
		if wantPlat == "" {
			wantPlat = "<NULL>"
		}
		if g[1] != wantPlat {
			t.Errorf("platform = %q, want %q\n  for %s", g[1], wantPlat, r.content)
		}
	}

	again := runSentinelToEnd(t, newSentinel(t, pool, 16, true))
	if again.Totals.NullFound != 0 {
		t.Errorf("the second dry run found %d NULL rows; the gate after a live run must read 0", again.Totals.NullFound)
	}
}

func TestSentinelIsIdempotent(t *testing.T) {
	pool := testPool(t)
	defer pool.Close()
	seed(t, pool, fixtureRows())

	runSentinelToEnd(t, newSentinel(t, pool, 4, false))
	before := derived(t, pool)
	second := runSentinelToEnd(t, newSentinel(t, pool, 4, false))
	if second.Totals.Written != 0 || second.Totals.NullFound != 0 {
		t.Errorf("a second live run touched rows: %+v", second.Totals)
	}
	if after := derived(t, pool); fmt.Sprint(after) != fmt.Sprint(before) {
		t.Error("a second live run changed the table")
	}
}

// Every slice count must reach every row: a seam that drops one is a row the
// gate never counts and SET NOT NULL then fails on.
func TestSentinelCoversEveryRowAtEverySliceCount(t *testing.T) {
	pool := testPool(t)
	defer pool.Close()

	for _, n := range []int{2, 16, 1024} {
		t.Run(fmt.Sprint(n), func(t *testing.T) {
			seed(t, pool, fixtureRows())
			if p := runSentinelToEnd(t, newSentinel(t, pool, n, true)); p.Totals.NullFound != 8 {
				t.Errorf("found %d of 8", p.Totals.NullFound)
			}
		})
	}
}

// A row filled after the read and before the write keeps what it was given.
// This is the stale-read guard: reads are AS OF SYSTEM TIME, writes are not.
func TestTheUpdateLeavesARowFilledSinceTheReadAlone(t *testing.T) {
	pool := testPool(t)
	defer pool.Close()
	seed(t, pool, fixtureRows())
	ctx := context.Background()

	rows, err := newSentinel(t, pool, 2, true).read(ctx, Slice{Lo: -1 << 63, Last: true})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE chatroach.messages SET account_id = 'WRITTEN_FORWARD', platform = 'whatsapp'`); err != nil {
		t.Fatal(err)
	}

	q, args := SentinelUpdateQuery(PlanSlice(rows, nil).Writes)
	tag, err := pool.Exec(ctx, q, args...)
	if err != nil {
		t.Fatal(err)
	}
	if tag.RowsAffected() != 0 {
		t.Errorf("overwrote %d rows that were filled after the read", tag.RowsAffected())
	}
}

func TestAPlatformAlreadyOnTheRowIsKept(t *testing.T) {
	pool := testPool(t)
	defer pool.Close()
	seed(t, pool, fixtureRows())
	ctx := context.Background()

	if _, err := pool.Exec(ctx, `UPDATE chatroach.messages SET platform = 'kept'`); err != nil {
		t.Fatal(err)
	}
	runSentinelToEnd(t, newSentinel(t, pool, 4, false))
	for content, v := range derived(t, pool) {
		if v[1] != "kept" {
			t.Errorf("platform overwritten to %q for %s", v[1], content)
		}
	}
}

// insertWithAccount adds rows that already carry an account_id, which is what
// the account lookup reads. content is unique per row because hsh is its hash.
func insertWithAccount(t *testing.T, pool *pgxpool.Pool, userid string, accounts ...string) {
	t.Helper()
	for i, a := range accounts {
		_, err := pool.Exec(context.Background(),
			`INSERT INTO chatroach.messages (userid, content, timestamp, account_id) VALUES ($1, $2, $3, $4)`,
			userid, fmt.Sprintf(`{"existing":%q,"n":%d,"account":%q}`, userid, i, a),
			time.UnixMilli(int64(1700000000000+i*1000)).UTC(), a)
		if err != nil {
			t.Fatalf("inserting %s/%s: %v", userid, a, err)
		}
	}
}

// D5: a row the rule cannot attribute gets its user's only real account; ” is
// not an account; two accounts are ambiguous; content that is not JSON is
// inferred like any other row.
func TestSentinelInfersTheUsersOnlyAccount(t *testing.T) {
	pool := testPool(t)
	defer pool.Close()
	rows := fixtureRows()
	seed(t, pool, rows)

	// PARTICIPANT_5's NULL row is the synthetic one, PARTICIPANT_6's the poison.
	insertWithAccount(t, pool, "PARTICIPANT_5", "ACCOUNT_5", "ACCOUNT_5", "")
	insertWithAccount(t, pool, "PARTICIPANT_6", "ACCOUNT_6A", "ACCOUNT_6B")

	dry := runSentinelToEnd(t, newSentinel(t, pool, 16, true))
	want := Tally{NullFound: 8, Derived: fixtureDerivable, Inferred: 1, Ambiguous: 1, BadJSON: 1}
	got := dry.Totals
	got.Labels = nil
	if !reflect.DeepEqual(got, want) {
		t.Errorf("dry tally = %+v, want %+v", got, want)
	}

	live := runSentinelToEnd(t, newSentinel(t, pool, 16, false))
	if live.Totals.Written != 8 || live.Totals.Inferred != 1 || live.Totals.Ambiguous != 1 {
		t.Errorf("live tally = %+v", live.Totals)
	}
	table := derived(t, pool)
	if a := table[rows[6].content][0]; a != "ACCOUNT_5" {
		t.Errorf("PARTICIPANT_5's row got %q, want its only account ACCOUNT_5", a)
	}
	if a := table[rows[7].content][0]; a != "" {
		t.Errorf("PARTICIPANT_6's row got %q, want '' for an ambiguous user", a)
	}
}

// The lookup batches users lookupBatch to a statement; a slice with more users
// than that must still find every one of them.
func TestSentinelLooksUpMoreUsersThanOneStatementHolds(t *testing.T) {
	pool := testPool(t)
	defer pool.Close()
	seed(t, pool, nil)

	n := 2*lookupBatch + 7
	for i := 0; i < n; i++ {
		u := fmt.Sprintf("MANY_%03d", i)
		if _, err := pool.Exec(context.Background(),
			`INSERT INTO chatroach.messages (userid, content, timestamp) VALUES ($1, $2, now())`,
			u, fmt.Sprintf(`{"source":"synthetic","user":%q,"event":{"type":"external"}}`, u)); err != nil {
			t.Fatal(err)
		}
		insertWithAccount(t, pool, u, "PAGE_"+u)
	}

	p := runSentinelToEnd(t, newSentinel(t, pool, 2, false))
	if p.Totals.Inferred != int64(n) || p.Totals.Written != int64(n) {
		t.Errorf("tally = %+v, want %d inferred and written", p.Totals, n)
	}
	var wrong int
	if err := pool.QueryRow(context.Background(),
		`SELECT count(*) FROM chatroach.messages WHERE account_id IS DISTINCT FROM 'PAGE_' || userid`).Scan(&wrong); err != nil {
		t.Fatal(err)
	}
	if wrong != 0 {
		t.Errorf("%d rows do not carry their user's account", wrong)
	}
}

// The AS OF SYSTEM TIME form parses and runs, with the forced index, in the
// position the statement puts it.
func TestTheHistoricalReadRuns(t *testing.T) {
	pool := testPool(t)
	defer pool.Close()
	seed(t, pool, fixtureRows())
	time.Sleep(1200 * time.Millisecond)

	r := newSentinel(t, pool, 4, true)
	r.AsOf = "-1s"
	if p := runSentinelToEnd(t, r); p.Totals.NullFound != 8 {
		t.Errorf("found %d of 8 through AS OF SYSTEM TIME", p.Totals.NullFound)
	}
}

// --- The durable cursor ---

func sentinelStore(t *testing.T, pool *pgxpool.Pool, key string) *SentinelStore {
	t.Helper()
	ctx := context.Background()
	if _, err := pool.Exec(ctx, `SELECT 1 FROM `+CursorTable+` LIMIT 0`); err != nil {
		t.Skipf("%s missing; apply devops/migrations/31-backfill-cursor.sql (%v)", CursorTable, err)
	}
	q, args := SentinelLoadQuery(key)
	del := "DELETE FROM " + CursorTable + q[len("SELECT cursor_key, hsh, batches, rows_updated, done FROM "+CursorTable):]
	if _, err := pool.Exec(ctx, del, args...); err != nil {
		t.Fatal(err)
	}
	return &SentinelStore{Pool: pool, Key: key, Timeout: 10 * time.Second}
}

// A run interrupted after a few slices and resumed from the stored progress
// reaches the same table and the same totals as one uninterrupted run.
func TestSentinelResumesFromTheStoredProgress(t *testing.T) {
	pool := testPool(t)
	defer pool.Close()
	ctx := context.Background()

	for _, dryRun := range []bool{true, false} {
		t.Run(fmt.Sprintf("dry-run=%t", dryRun), func(t *testing.T) {
			seed(t, pool, fixtureRows())
			store := sentinelStore(t, pool, "test-sentinel-resume")

			first := newSentinel(t, pool, 16, dryRun)
			first.Sink = store
			partial, err := first.Run(ctx, SentinelProgress{}, 5)
			if err != nil {
				t.Fatal(err)
			}
			if partial.Done || partial.NextSlice != 5 {
				t.Fatalf("expected to stop after 5 slices: %+v", partial)
			}

			loaded, err := store.Load(ctx)
			if err != nil {
				t.Fatal(err)
			}
			if err := CheckResumable(store.Key, loaded, dryRun, 16); err != nil {
				t.Fatal(err)
			}
			if loaded.NextSlice != 5 || loaded.Totals.NullFound != partial.Totals.NullFound {
				t.Fatalf("stored %+v, ran %+v", loaded, partial)
			}

			second := newSentinel(t, pool, 16, dryRun)
			second.Sink = store
			final, err := second.Run(ctx, loaded, 0)
			if err != nil {
				t.Fatal(err)
			}
			if !final.Done || final.SlicesDone != 16 || final.Totals.NullFound != 8 {
				t.Errorf("resumed run: %+v", final)
			}

			stored, err := store.Load(ctx)
			if err != nil {
				t.Fatal(err)
			}
			if !stored.Done || stored.Totals.NullFound != 8 || stored.Totals.Derived != fixtureDerivable {
				t.Errorf("stored at the end: %+v", stored)
			}
			if !dryRun && (stored.Totals.Written != 8 || nullCount(t, pool) != 0) {
				t.Errorf("live resume left work: written %d, NULL %d", stored.Totals.Written, nullCount(t, pool))
			}
		})
	}
}

func TestADryRunKeyCannotBeResumedLive(t *testing.T) {
	pool := testPool(t)
	defer pool.Close()
	ctx := context.Background()
	seed(t, pool, fixtureRows())
	store := sentinelStore(t, pool, "test-sentinel-mode")

	r := newSentinel(t, pool, 16, true)
	r.Sink = store
	if _, err := r.Run(ctx, SentinelProgress{}, 3); err != nil {
		t.Fatal(err)
	}
	loaded, err := store.Load(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := CheckResumable(store.Key, loaded, false, 16); err == nil {
		t.Error("a live run accepted a dry run's position")
	}
}

// The sentinel key must never collide with the backfill's own cursor row.
func TestSentinelCountersDoNotDisturbANeighbouringKey(t *testing.T) {
	pool := testPool(t)
	defer pool.Close()
	ctx := context.Background()
	seed(t, pool, fixtureRows())

	other := &CursorStore{Pool: pool, Key: "test-sentinel-neighbour-2", Timeout: 10 * time.Second}
	if err := other.Save(ctx, Cursor{Hsh: 1, UserID: "x", Set: true}, 3, 30, false); err != nil {
		t.Skipf("cursor table: %v", err)
	}
	store := sentinelStore(t, pool, "test-sentinel-neighbour")
	r := newSentinel(t, pool, 4, true)
	r.Sink = store
	runSentinelToEnd(t, r)

	p, err := other.Load(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if p.Batches != 3 || p.Updated != 30 {
		t.Errorf("neighbouring key changed: %+v", p)
	}
	if loaded, err := store.Load(ctx); err != nil || !loaded.Done {
		t.Errorf("%+v %v", loaded, err)
	}
}
