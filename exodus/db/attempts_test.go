package db

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"
)

func createRunTestBail(t *testing.T, d *DB, userID uuid.UUID) *Bail {
	t.Helper()
	bail := &Bail{
		UserID:          userID,
		Name:            "run-bail",
		Enabled:         true,
		Definition:      CreateTestBailDefinition(),
		DestinationForm: "exit-form",
	}
	if err := d.CreateBail(context.Background(), bail); err != nil {
		t.Fatalf("CreateBail failed: %v", err)
	}
	return bail
}

type runRow struct {
	usersMatched  int
	usersTargeted *int
	usersBailed   int
	timestamp     time.Time
	finishedAt    *time.Time
	results       *json.RawMessage
}

func readRun(t *testing.T, d *DB, id uuid.UUID) runRow {
	t.Helper()
	var r runRow
	err := d.pool.QueryRow(context.Background(), `
		SELECT users_matched, users_targeted, users_bailed, timestamp, finished_at, execution_results
		FROM chatroach.bail_events WHERE id = $1
	`, id).Scan(&r.usersMatched, &r.usersTargeted, &r.usersBailed, &r.timestamp, &r.finishedAt, &r.results)
	if err != nil {
		t.Fatalf("reading run %s: %v", id, err)
	}
	return r
}

func newTestRun(bail *Bail, matched, targeted int) *BailEvent {
	return &BailEvent{
		BailID:             &bail.ID,
		UserID:             bail.UserID,
		BailName:           bail.Name,
		UsersMatched:       matched,
		UsersTargeted:      &targeted,
		DefinitionSnapshot: bail.Definition,
	}
}

func TestStartRunRecordAttemptsFinishRun(t *testing.T) {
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
	if run.ID == uuid.Nil || run.Timestamp.IsZero() {
		t.Fatalf("Expected id and timestamp from the insert, got %s / %v", run.ID, run.Timestamp)
	}
	if run.FinishedAt != nil {
		t.Errorf("Expected a started run to be unfinished, got %v", run.FinishedAt)
	}

	started := readRun(t, d, run.ID)
	if started.usersMatched != 5 || started.usersTargeted == nil || *started.usersTargeted != 3 || started.usersBailed != 0 {
		t.Errorf("matched/targeted/bailed = %d/%v/%d, want 5/3/0", started.usersMatched, started.usersTargeted, started.usersBailed)
	}
	if started.results != nil {
		t.Errorf("Expected null execution_results with nothing skipped, got %s", *started.results)
	}

	// The run is the bail's last execution from the moment it starts.
	last, err := d.GetLastSuccessfulExecution(ctx, bail.ID)
	if err != nil {
		t.Fatalf("GetLastSuccessfulExecution failed: %v", err)
	}
	if last == nil || !last.Equal(run.Timestamp) {
		t.Errorf("Expected the unfinished run (%v) as last execution, got %v", run.Timestamp, last)
	}

	failure := "botserver returned non-200 status: 500"
	now := time.Now().UTC().Truncate(time.Microsecond)
	batch := []Attempt{
		{UserID: "u1", PageID: "p1", AttemptedAt: now},
		{UserID: "u1", PageID: "p2", AttemptedAt: now},
		{UserID: "u2", PageID: "p1", AttemptedAt: now, Error: &failure},
	}
	if err := d.RecordAttempts(ctx, run.ID, batch); err != nil {
		t.Fatalf("RecordAttempts failed: %v", err)
	}
	// A retried batch must not fail on rows it already wrote.
	if err := d.RecordAttempts(ctx, run.ID, batch); err != nil {
		t.Fatalf("RecordAttempts retry failed: %v", err)
	}
	if err := d.RecordAttempts(ctx, run.ID, nil); err != nil {
		t.Fatalf("RecordAttempts with no rows failed: %v", err)
	}

	var total, failed int
	var gotErr string
	err = pool.QueryRow(ctx, `
		SELECT count(*), count(*) FILTER (WHERE error IS NOT NULL), max(error)
		FROM chatroach.bail_attempts WHERE run_id = $1
	`, run.ID).Scan(&total, &failed, &gotErr)
	if err != nil {
		t.Fatalf("counting attempts: %v", err)
	}
	if total != 3 || failed != 1 || gotErr != failure {
		t.Errorf("attempts total/failed/error = %d/%d/%q, want 3/1/%q", total, failed, gotErr, failure)
	}

	if err := d.FinishRun(ctx, run.ID, 2); err != nil {
		t.Fatalf("FinishRun failed: %v", err)
	}
	finished := readRun(t, d, run.ID)
	if finished.finishedAt == nil || finished.finishedAt.Before(finished.timestamp) {
		t.Errorf("Expected finished_at at or after the start, got %v (start %v)", finished.finishedAt, finished.timestamp)
	}
	if finished.usersBailed != 2 {
		t.Errorf("Expected users_bailed 2, got %d", finished.usersBailed)
	}

	if err := d.FinishRun(ctx, uuid.New(), 0); err == nil {
		t.Error("Expected FinishRun of an unknown run to fail")
	}
}

func TestStartRun_FinishedAtInsert(t *testing.T) {
	pool := TestPool()
	defer pool.Close()
	Before(pool)
	d := &DB{pool: pool}
	ctx := context.Background()

	bail := createRunTestBail(t, d, SetupTestUser(t, pool))
	run := newTestRun(bail, 0, 0)
	skipped := json.RawMessage(`{"skipped": [{"userid": "u1", "pageid": "gone", "reason": "account_not_found"}]}`)
	run.ExecutionResults = &skipped

	if err := d.StartRun(ctx, run, true); err != nil {
		t.Fatalf("StartRun failed: %v", err)
	}
	if run.FinishedAt == nil {
		t.Fatal("Expected finished_at to be returned for a run finished at insert")
	}

	got := readRun(t, d, run.ID)
	if got.finishedAt == nil {
		t.Error("Expected finished_at to be stored")
	}
	if got.results == nil {
		t.Fatal("Expected execution_results with the skipped targets")
	}
	var results map[string][]map[string]string
	if err := json.Unmarshal(*got.results, &results); err != nil {
		t.Fatalf("decoding execution_results: %v", err)
	}
	if len(results["skipped"]) != 1 || results["skipped"][0]["pageid"] != "gone" {
		t.Errorf("Expected the skipped target to be stored, got %v", results)
	}
}

func TestRecordAttempts_UnknownRunFails(t *testing.T) {
	pool := TestPool()
	defer pool.Close()
	Before(pool)
	d := &DB{pool: pool}

	err := d.RecordAttempts(context.Background(), uuid.New(), []Attempt{{UserID: "u", PageID: "p", AttemptedAt: time.Now()}})
	if err == nil {
		t.Error("Expected attempts for a run that does not exist to be refused")
	}
}
