package db

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
)

// Attempt is one send of a bail run to one conversation. Error is nil when the
// send succeeded.
type Attempt struct {
	UserID      string
	PageID      string
	AttemptedAt time.Time
	Error       *string
}

// StartRun inserts the bail_events row for an execution run before its first
// send, so a run that is killed partway still has a record. finished marks a
// run with nothing to send (every target skipped), which is complete at insert.
// event.ID, event.Timestamp and event.FinishedAt are filled from the new row.
func (d *DB) StartRun(ctx context.Context, event *BailEvent, finished bool) error {
	query := `
		INSERT INTO chatroach.bail_events
		  (bail_id, user_id, bail_name, event_type, users_matched, users_targeted,
		   users_bailed, definition_snapshot, execution_results, finished_at)
		VALUES
		  ($1, $2, $3, 'execution', $4, $5, 0, $6, $7, CASE WHEN $8::BOOL THEN now() END)
		RETURNING id, timestamp, finished_at
	`

	err := d.pool.QueryRow(
		ctx,
		query,
		event.BailID,
		event.UserID,
		event.BailName,
		event.UsersMatched,
		event.UsersTargeted,
		event.DefinitionSnapshot,
		event.ExecutionResults,
		finished,
	).Scan(&event.ID, &event.Timestamp, &event.FinishedAt)
	if err != nil {
		return fmt.Errorf("failed to start run: %w", err)
	}

	event.EventType = "execution"
	return nil
}

// RecordAttempts saves a batch of attempts for a run in one statement. A batch
// that is retried after a failure the database actually committed must not
// abort on its own earlier rows, hence DO NOTHING on the key.
func (d *DB) RecordAttempts(ctx context.Context, runID uuid.UUID, attempts []Attempt) error {
	if len(attempts) == 0 {
		return nil
	}

	const cols = 5
	values := make([]string, len(attempts))
	args := make([]interface{}, 0, len(attempts)*cols)
	for i, a := range attempts {
		n := i * cols
		values[i] = fmt.Sprintf("($%d, $%d, $%d, $%d, $%d)", n+1, n+2, n+3, n+4, n+5)
		args = append(args, runID, a.UserID, a.PageID, a.AttemptedAt, a.Error)
	}

	query := `
		INSERT INTO chatroach.bail_attempts (run_id, userid, pageid, attempted_at, error)
		VALUES ` + strings.Join(values, ", ") + `
		ON CONFLICT (run_id, userid, pageid) DO NOTHING
	`

	if _, err := d.pool.Exec(ctx, query, args...); err != nil {
		return fmt.Errorf("failed to record %d attempts for run %s: %w", len(attempts), runID, err)
	}
	return nil
}

// FinishRun marks a run complete. users_bailed is the number of successful
// sends; it is kept for readers that do not yet count bail_attempts.
func (d *DB) FinishRun(ctx context.Context, runID uuid.UUID, usersBailed int) error {
	tag, err := d.pool.Exec(ctx, `
		UPDATE chatroach.bail_events
		   SET finished_at = now(), users_bailed = $2
		 WHERE id = $1
	`, runID, usersBailed)
	if err != nil {
		return fmt.Errorf("failed to finish run %s: %w", runID, err)
	}
	if tag.RowsAffected() != 1 {
		return fmt.Errorf("failed to finish run %s: no such run", runID)
	}
	return nil
}

// AttemptCounts aggregates one run's attempts.
type AttemptCounts struct {
	Sent          int
	Failed        int
	LastAttemptAt *time.Time
}

// GetAttemptCounts aggregates the attempts of each of the given runs in one
// query. Runs with no attempts are absent from the map.
func (d *DB) GetAttemptCounts(ctx context.Context, runIDs []uuid.UUID) (map[uuid.UUID]AttemptCounts, error) {
	counts := make(map[uuid.UUID]AttemptCounts, len(runIDs))
	if len(runIDs) == 0 {
		return counts, nil
	}

	rows, err := d.pool.Query(ctx, `
		SELECT run_id,
		       count(*) FILTER (WHERE error IS NULL),
		       count(*) FILTER (WHERE error IS NOT NULL),
		       max(attempted_at)
		FROM chatroach.bail_attempts
		WHERE run_id = ANY($1::uuid[])
		GROUP BY run_id
	`, runIDs)
	if err != nil {
		return nil, fmt.Errorf("failed to count attempts: %w", err)
	}
	defer rows.Close()

	for rows.Next() {
		var runID uuid.UUID
		var c AttemptCounts
		var last time.Time
		if err := rows.Scan(&runID, &c.Sent, &c.Failed, &last); err != nil {
			return nil, fmt.Errorf("failed to scan attempt counts: %w", err)
		}
		c.LastAttemptAt = &last
		counts[runID] = c
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("error iterating attempt counts: %w", err)
	}
	return counts, nil
}

// AttemptFilter selects a run's attempts by outcome.
type AttemptFilter string

const (
	AttemptsAll    AttemptFilter = ""
	AttemptsSent   AttemptFilter = "sent"
	AttemptsFailed AttemptFilter = "failed"
)

// GetAttempts returns one page of a run's attempts, in the order they were
// made. userid and pageid break ties so that pages never overlap.
func (d *DB) GetAttempts(ctx context.Context, runID uuid.UUID, filter AttemptFilter, limit, offset int) ([]Attempt, error) {
	var outcome string
	switch filter {
	case AttemptsAll:
	case AttemptsSent:
		outcome = "AND error IS NULL"
	case AttemptsFailed:
		outcome = "AND error IS NOT NULL"
	default:
		return nil, fmt.Errorf("unknown attempt filter %q", filter)
	}

	rows, err := d.pool.Query(ctx, `
		SELECT userid, pageid, attempted_at, error
		FROM chatroach.bail_attempts
		WHERE run_id = $1 `+outcome+`
		ORDER BY attempted_at, userid, pageid
		LIMIT $2 OFFSET $3
	`, runID, limit, offset)
	if err != nil {
		return nil, fmt.Errorf("failed to get attempts for run %s: %w", runID, err)
	}
	defer rows.Close()

	attempts := []Attempt{}
	for rows.Next() {
		var a Attempt
		if err := rows.Scan(&a.UserID, &a.PageID, &a.AttemptedAt, &a.Error); err != nil {
			return nil, fmt.Errorf("failed to scan attempt: %w", err)
		}
		attempts = append(attempts, a)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("error iterating attempts: %w", err)
	}
	return attempts, nil
}
