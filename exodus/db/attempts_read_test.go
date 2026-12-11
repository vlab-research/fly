package db

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestGetAttemptCounts(t *testing.T) {
	pool := TestPool()
	defer pool.Close()
	Before(pool)
	d := &DB{pool: pool}
	ctx := context.Background()

	bail := createRunTestBail(t, d, SetupTestUser(t, pool))
	a, b, empty := newTestRun(bail, 5, 5), newTestRun(bail, 2, 2), newTestRun(bail, 1, 1)
	for _, run := range []*BailEvent{a, b, empty} {
		if err := d.StartRun(ctx, run, false); err != nil {
			t.Fatalf("StartRun failed: %v", err)
		}
	}

	base := time.Now().UTC().Truncate(time.Microsecond)
	failure := "boom"
	mustRecord(t, d, a.ID, []Attempt{
		{UserID: "u1", PageID: "p", AttemptedAt: base},
		{UserID: "u2", PageID: "p", AttemptedAt: base.Add(time.Second)},
		{UserID: "u3", PageID: "p", AttemptedAt: base.Add(3 * time.Second), Error: &failure},
	})
	mustRecord(t, d, b.ID, []Attempt{{UserID: "u1", PageID: "p", AttemptedAt: base.Add(time.Minute)}})

	counts, err := d.GetAttemptCounts(ctx, []uuid.UUID{a.ID, b.ID, empty.ID, uuid.New()})
	if err != nil {
		t.Fatalf("GetAttemptCounts failed: %v", err)
	}
	if len(counts) != 2 {
		t.Errorf("want counts for the two runs with attempts, got %v", counts)
	}
	if c := counts[a.ID]; c.Sent != 2 || c.Failed != 1 || c.LastAttemptAt == nil || !c.LastAttemptAt.Equal(base.Add(3*time.Second)) {
		t.Errorf("run a: got %+v", c)
	}
	if c := counts[b.ID]; c.Sent != 1 || c.Failed != 0 || !c.LastAttemptAt.Equal(base.Add(time.Minute)) {
		t.Errorf("run b: got %+v", c)
	}

	none, err := d.GetAttemptCounts(ctx, nil)
	if err != nil || len(none) != 0 {
		t.Errorf("no runs: got %v, %v", none, err)
	}
}

func TestGetAttempts_FiltersAndPagesInOrder(t *testing.T) {
	pool := TestPool()
	defer pool.Close()
	Before(pool)
	d := &DB{pool: pool}
	ctx := context.Background()

	bail := createRunTestBail(t, d, SetupTestUser(t, pool))
	run, other := newTestRun(bail, 5, 5), newTestRun(bail, 1, 1)
	for _, r := range []*BailEvent{run, other} {
		if err := d.StartRun(ctx, r, false); err != nil {
			t.Fatalf("StartRun failed: %v", err)
		}
	}

	base := time.Now().UTC().Truncate(time.Microsecond)
	failure := "boom"
	// Pages follow userid, pageid regardless of when or in what order the
	// attempts were made.
	mustRecord(t, d, run.ID, []Attempt{
		{UserID: "u4", PageID: "p", AttemptedAt: base.Add(-time.Hour), Error: &failure},
		{UserID: "u2", PageID: "p", AttemptedAt: base},
		{UserID: "u3", PageID: "q", AttemptedAt: base.Add(time.Second)},
		{UserID: "u1", PageID: "p", AttemptedAt: base},
		{UserID: "u3", PageID: "p", AttemptedAt: base.Add(time.Second)},
	})
	mustRecord(t, d, other.ID, []Attempt{{UserID: "x", PageID: "p", AttemptedAt: base}})

	key := func(as []Attempt) []string {
		out := make([]string, len(as))
		for i, a := range as {
			out[i] = a.UserID + "/" + a.PageID
		}
		return out
	}

	tests := []struct {
		name          string
		filter        AttemptFilter
		limit, offset int
		want          []string
	}{
		{"all", AttemptsAll, 100, 0, []string{"u1/p", "u2/p", "u3/p", "u3/q", "u4/p"}},
		{"first page", AttemptsAll, 2, 0, []string{"u1/p", "u2/p"}},
		{"second page", AttemptsAll, 2, 2, []string{"u3/p", "u3/q"}},
		{"last page", AttemptsAll, 2, 4, []string{"u4/p"}},
		{"past the end", AttemptsAll, 2, 6, []string{}},
		{"sent", AttemptsSent, 100, 0, []string{"u1/p", "u2/p", "u3/p", "u3/q"}},
		{"sent paged", AttemptsSent, 1, 3, []string{"u3/q"}},
		{"failed", AttemptsFailed, 100, 0, []string{"u4/p"}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := d.GetAttempts(ctx, run.ID, tt.filter, tt.limit, tt.offset)
			if err != nil {
				t.Fatalf("GetAttempts failed: %v", err)
			}
			if g := key(got); len(g) != len(tt.want) || (len(g) > 0 && !equalStrings(g, tt.want)) {
				t.Errorf("got %v, want %v", g, tt.want)
			}
		})
	}

	failed, _ := d.GetAttempts(ctx, run.ID, AttemptsFailed, 10, 0)
	if len(failed) != 1 || failed[0].Error == nil || *failed[0].Error != failure || !failed[0].AttemptedAt.Equal(base.Add(-time.Hour)) {
		t.Errorf("failed row = %+v", failed)
	}

	if _, err := d.GetAttempts(ctx, run.ID, AttemptFilter("bogus"), 10, 0); err == nil {
		t.Error("want an unknown filter refused")
	}
}

func TestGetEventByID_AndReadsIncludeRunColumns(t *testing.T) {
	pool := TestPool()
	defer pool.Close()
	Before(pool)
	d := &DB{pool: pool}
	ctx := context.Background()

	bail := createRunTestBail(t, d, SetupTestUser(t, pool))
	run := newTestRun(bail, 5, 3)
	if err := d.StartRun(ctx, run, false); err != nil {
		t.Fatalf("StartRun failed: %v", err)
	}

	got, err := d.GetEventByID(ctx, run.ID)
	if err != nil {
		t.Fatalf("GetEventByID failed: %v", err)
	}
	if got.BailID == nil || *got.BailID != bail.ID || got.UsersTargeted == nil || *got.UsersTargeted != 3 || got.FinishedAt != nil {
		t.Errorf("unexpected event %+v", got)
	}

	if _, err := d.GetEventByID(ctx, uuid.New()); !errors.Is(err, ErrEventNotFound) {
		t.Errorf("unknown event: want ErrEventNotFound, got %v", err)
	}

	if err := d.FinishRun(ctx, run.ID, 3); err != nil {
		t.Fatalf("FinishRun failed: %v", err)
	}

	events, err := d.GetEventsByBailID(ctx, bail.ID)
	if err != nil || len(events) != 1 || events[0].FinishedAt == nil || *events[0].UsersTargeted != 3 {
		t.Errorf("GetEventsByBailID: %+v, %v", events, err)
	}
	byUser, err := d.GetEventsByUser(ctx, bail.UserID, 10)
	if err != nil || len(byUser) != 1 || byUser[0].FinishedAt == nil || *byUser[0].UsersTargeted != 3 {
		t.Errorf("GetEventsByUser: %+v, %v", byUser, err)
	}
	latest, err := d.GetLatestEventsByBailIDs(ctx, []uuid.UUID{bail.ID})
	if err != nil || latest[bail.ID] == nil || latest[bail.ID].FinishedAt == nil {
		t.Errorf("GetLatestEventsByBailIDs: %+v, %v", latest, err)
	}
	summaries, err := d.GetLatestEventSummariesByBailIDs(ctx, []uuid.UUID{bail.ID})
	if err != nil {
		t.Fatalf("GetLatestEventSummariesByBailIDs failed: %v", err)
	}
	s := summaries[bail.ID]
	if s == nil || s.ID != run.ID || s.FinishedAt == nil || s.UsersTargeted == nil || *s.UsersTargeted != 3 || s.UsersBailed != 3 {
		t.Errorf("summary %+v", s)
	}
}

func TestLatestSummaries_LastRunAndTieBreak(t *testing.T) {
	pool := TestPool()
	defer pool.Close()
	Before(pool)
	d := &DB{pool: pool}
	ctx := context.Background()

	bail := createRunTestBail(t, d, SetupTestUser(t, pool))
	onlyErrors := createRunTestBail(t, d, SetupTestUser(t, pool))
	tied := createRunTestBail(t, d, SetupTestUser(t, pool))

	insert := func(b *Bail, id uuid.UUID, eventType string, ts time.Time, targeted *int) {
		t.Helper()
		MustExec(t, pool, `
			INSERT INTO chatroach.bail_events
			  (id, bail_id, user_id, bail_name, event_type, timestamp, users_matched, users_bailed,
			   users_targeted, definition_snapshot)
			VALUES ($1, $2, $3, $4, $5, $6, 5, 0, $7, $8)
		`, id, b.ID, b.UserID, b.Name, eventType, ts, targeted, b.Definition)
	}

	base := time.Now().UTC().Truncate(time.Microsecond)
	five := 5
	runID := uuid.New()
	errID := uuid.New()
	insert(bail, uuid.New(), "execution", base.Add(-time.Hour), &five)
	insert(bail, runID, "execution", base, &five)
	insert(bail, errID, "error", base.Add(time.Second), nil)
	insert(onlyErrors, uuid.New(), "error", base, nil)

	low := uuid.MustParse("00000000-0000-0000-0000-000000000001")
	high := uuid.MustParse("ffffffff-0000-0000-0000-000000000001")
	insert(tied, low, "execution", base, &five)
	insert(tied, high, "execution", base, &five)

	ids := []uuid.UUID{bail.ID, onlyErrors.ID, tied.ID}

	events, err := d.GetLatestEventSummariesByBailIDs(ctx, ids)
	if err != nil {
		t.Fatalf("GetLatestEventSummariesByBailIDs failed: %v", err)
	}
	if events[bail.ID] == nil || events[bail.ID].ID != errID {
		t.Errorf("latest event: want the error event %s, got %+v", errID, events[bail.ID])
	}
	if events[tied.ID] == nil || events[tied.ID].ID != high {
		t.Errorf("tied timestamps: want the higher id %s, got %+v", high, events[tied.ID])
	}

	runs, err := d.GetLatestRunSummariesByBailIDs(ctx, ids)
	if err != nil {
		t.Fatalf("GetLatestRunSummariesByBailIDs failed: %v", err)
	}
	if r := runs[bail.ID]; r == nil || r.ID != runID || r.EventType != "execution" || r.UsersTargeted == nil || *r.UsersTargeted != 5 {
		t.Errorf("latest run: want %s, got %+v", runID, r)
	}
	if _, ok := runs[onlyErrors.ID]; ok {
		t.Errorf("a bail with only error events has no run, got %+v", runs[onlyErrors.ID])
	}
	if runs[tied.ID] == nil || runs[tied.ID].ID != high {
		t.Errorf("tied runs: want the higher id %s, got %+v", high, runs[tied.ID])
	}

	latest, err := d.GetLatestEventsByBailIDs(ctx, []uuid.UUID{tied.ID})
	if err != nil || latest[tied.ID] == nil || latest[tied.ID].ID != high {
		t.Errorf("GetLatestEventsByBailIDs tie: %+v, %v", latest[tied.ID], err)
	}
	history, err := d.GetEventsByBailID(ctx, tied.ID)
	if err != nil || len(history) != 2 || history[0].ID != high {
		t.Errorf("GetEventsByBailID tie: want %s first, got %v", high, err)
	}
}

func mustRecord(t *testing.T, d *DB, runID uuid.UUID, attempts []Attempt) {
	t.Helper()
	if err := d.RecordAttempts(context.Background(), runID, attempts); err != nil {
		t.Fatalf("RecordAttempts failed: %v", err)
	}
}

func equalStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}
