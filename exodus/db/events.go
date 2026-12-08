package db

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v4"
)

// BailEvent represents an event logged when a bail is executed or errors
type BailEvent struct {
	ID                 uuid.UUID        `json:"id"`
	BailID             *uuid.UUID       `json:"bail_id,omitempty"`
	UserID             uuid.UUID        `json:"user_id"`
	BailName           string           `json:"bail_name"`
	EventType          string           `json:"event_type"` // "execution" or "error"
	Timestamp          time.Time        `json:"timestamp"`
	UsersMatched       int              `json:"users_matched"`
	UsersBailed        int              `json:"users_bailed"`
	DefinitionSnapshot json.RawMessage  `json:"definition_snapshot"`
	Error              *json.RawMessage `json:"error,omitempty"`
	ExecutionResults   *json.RawMessage `json:"execution_results,omitempty"`
	// Null on runs written before bail_attempts existed; FinishedAt is also
	// null while a run is going and after it is interrupted.
	UsersTargeted *int       `json:"users_targeted,omitempty"`
	FinishedAt    *time.Time `json:"finished_at,omitempty"`
}

// BailEventSummary is a lightweight projection used for the bail list endpoint.
// It omits the large audit fields (definition_snapshot, error, execution_results)
// so the scan over a bail's history is satisfied by the idx_bail_events_bail index.
type BailEventSummary struct {
	ID            uuid.UUID
	BailID        *uuid.UUID
	EventType     string
	Timestamp     time.Time
	UsersMatched  int
	UsersBailed   int
	UsersTargeted *int
	FinishedAt    *time.Time
}

// RecordEvent inserts a new bail event into the database
// The event.ID and event.Timestamp will be populated with generated values
func (d *DB) RecordEvent(ctx context.Context, event *BailEvent) error {
	query := `
		INSERT INTO chatroach.bail_events
		  (bail_id, user_id, bail_name, event_type, users_matched, users_bailed,
		   definition_snapshot, error, execution_results)
		VALUES
		  ($1, $2, $3, $4, $5, $6, $7, $8, $9)
		RETURNING id, timestamp
	`

	err := d.pool.QueryRow(
		ctx,
		query,
		event.BailID,
		event.UserID,
		event.BailName,
		event.EventType,
		event.UsersMatched,
		event.UsersBailed,
		event.DefinitionSnapshot,
		event.Error,
		event.ExecutionResults,
	).Scan(&event.ID, &event.Timestamp)

	if err != nil {
		return fmt.Errorf("failed to record event: %w", err)
	}

	return nil
}

// GetEventsByBailID retrieves all events for a specific bail, ordered by timestamp descending
func (d *DB) GetEventsByBailID(ctx context.Context, bailID uuid.UUID) ([]*BailEvent, error) {
	query := `
		SELECT id, bail_id, user_id, bail_name, event_type, timestamp,
		       users_matched, users_bailed, definition_snapshot, error, execution_results,
		       users_targeted, finished_at
		FROM chatroach.bail_events
		WHERE bail_id = $1
		ORDER BY timestamp DESC, id DESC
	`

	rows, err := d.pool.Query(ctx, query, bailID)
	if err != nil {
		return nil, fmt.Errorf("failed to query events for bail: %w", err)
	}
	defer rows.Close()

	return scanEvents(rows)
}

// GetLatestEventsByBailIDs returns the most recent event for each of the given bail
// IDs, looked up in a single round-trip. The result map is keyed by bail_id; bails
// with no recorded events are absent from the map (and not an error).
//
// This is intended for the bail list endpoint, which needs only the "last event"
// metadata for every bail behind it -- using GetEventsByBailID in a loop reads the
// entire event history per bail and does not scale linearly.
func (d *DB) GetLatestEventsByBailIDs(ctx context.Context, bailIDs []uuid.UUID) (map[uuid.UUID]*BailEvent, error) {
	latest := make(map[uuid.UUID]*BailEvent, len(bailIDs))
	if len(bailIDs) == 0 {
		return latest, nil
	}

	query := `
		SELECT DISTINCT ON (bail_id)
		       id, bail_id, user_id, bail_name, event_type, timestamp,
		       users_matched, users_bailed, definition_snapshot, error, execution_results,
		       users_targeted, finished_at
		FROM chatroach.bail_events
		WHERE bail_id = ANY($1::uuid[])
		ORDER BY bail_id, timestamp DESC, id DESC
	`

	rows, err := d.pool.Query(ctx, query, bailIDs)
	if err != nil {
		return nil, fmt.Errorf("failed to query latest events for bails: %w", err)
	}
	defer rows.Close()

	events, err := scanEvents(rows)
	if err != nil {
		return nil, err
	}

	for _, event := range events {
		if event.BailID != nil {
			latest[*event.BailID] = event
		}
	}

	return latest, nil
}

// GetLatestEventSummariesByBailIDs returns the most recent event summary for
// each of the given bail IDs, looked up in a single round-trip. The result map
// is keyed by bail_id; bails with no recorded events are absent from the map
// (and not an error).
//
// This is intended for the bail list endpoint, which only needs the "last
// execution" metadata (timestamp and user counts) for the UI. The projection
// avoids the large JSON audit columns (definition_snapshot, error,
// execution_results) so the query remains fast even as event history grows.
func (d *DB) GetLatestEventSummariesByBailIDs(ctx context.Context, bailIDs []uuid.UUID) (map[uuid.UUID]*BailEventSummary, error) {
	return d.latestSummaries(ctx, bailIDs, false)
}

// GetLatestRunSummariesByBailIDs is GetLatestEventSummariesByBailIDs over
// execution events only, so a bail's last run is found even when an error
// event was recorded after it.
func (d *DB) GetLatestRunSummariesByBailIDs(ctx context.Context, bailIDs []uuid.UUID) (map[uuid.UUID]*BailEventSummary, error) {
	return d.latestSummaries(ctx, bailIDs, true)
}

func (d *DB) latestSummaries(ctx context.Context, bailIDs []uuid.UUID, executionsOnly bool) (map[uuid.UUID]*BailEventSummary, error) {
	latest := make(map[uuid.UUID]*BailEventSummary, len(bailIDs))
	if len(bailIDs) == 0 {
		return latest, nil
	}

	// The latest row per bail is found from idx_bail_events_bail alone; only
	// those rows are then looked up for the two columns the index does not store.
	query := `
		WITH latest AS (
		  SELECT DISTINCT ON (bail_id)
		         id, bail_id, event_type, timestamp, users_matched, users_bailed
		  FROM chatroach.bail_events
		  WHERE bail_id = ANY($1::uuid[])
		    AND (NOT $2::BOOL OR event_type = 'execution')
		  ORDER BY bail_id, timestamp DESC, id DESC
		)
		SELECT l.id, l.bail_id, l.event_type, l.timestamp, l.users_matched, l.users_bailed,
		       e.users_targeted, e.finished_at
		FROM latest l
		JOIN chatroach.bail_events e ON e.id = l.id
	`

	rows, err := d.pool.Query(ctx, query, bailIDs, executionsOnly)
	if err != nil {
		return nil, fmt.Errorf("failed to query latest event summaries for bails: %w", err)
	}
	defer rows.Close()

	for rows.Next() {
		summary := &BailEventSummary{}
		err := rows.Scan(
			&summary.ID,
			&summary.BailID,
			&summary.EventType,
			&summary.Timestamp,
			&summary.UsersMatched,
			&summary.UsersBailed,
			&summary.UsersTargeted,
			&summary.FinishedAt,
		)
		if err != nil {
			return nil, fmt.Errorf("failed to scan event summary: %w", err)
		}
		if summary.BailID != nil {
			latest[*summary.BailID] = summary
		}
	}

	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("error iterating event summaries: %w", err)
	}

	return latest, nil
}

// GetEventsByUser retrieves recent events for a specific user with an optional limit
// Events are ordered by timestamp descending (most recent first)
func (d *DB) GetEventsByUser(ctx context.Context, userID uuid.UUID, limit int) ([]*BailEvent, error) {
	query := `
		SELECT id, bail_id, user_id, bail_name, event_type, timestamp,
		       users_matched, users_bailed, definition_snapshot, error, execution_results,
		       users_targeted, finished_at
		FROM chatroach.bail_events
		WHERE user_id = $1
		ORDER BY timestamp DESC, id DESC
		LIMIT $2
	`

	rows, err := d.pool.Query(ctx, query, userID, limit)
	if err != nil {
		return nil, fmt.Errorf("failed to query events for user: %w", err)
	}
	defer rows.Close()

	return scanEvents(rows)
}

// GetLastSuccessfulExecution returns the timestamp of the last successful execution event
// for a given bail. Returns nil if no successful execution has occurred yet.
func (d *DB) GetLastSuccessfulExecution(ctx context.Context, bailID uuid.UUID) (*time.Time, error) {
	query := `
		SELECT timestamp
		FROM chatroach.bail_events
		WHERE bail_id = $1 AND event_type = 'execution'
		ORDER BY timestamp DESC
		LIMIT 1
	`

	var timestamp time.Time
	err := d.pool.QueryRow(ctx, query, bailID).Scan(&timestamp)

	if err == pgx.ErrNoRows {
		return nil, nil // No successful execution yet
	}
	if err != nil {
		return nil, fmt.Errorf("failed to get last successful execution: %w", err)
	}

	return &timestamp, nil
}

// scanEvent scans a single event from a database row
func scanEvent(row pgx.Row) (*BailEvent, error) {
	event := &BailEvent{}
	err := row.Scan(
		&event.ID,
		&event.BailID,
		&event.UserID,
		&event.BailName,
		&event.EventType,
		&event.Timestamp,
		&event.UsersMatched,
		&event.UsersBailed,
		&event.DefinitionSnapshot,
		&event.Error,
		&event.ExecutionResults,
		&event.UsersTargeted,
		&event.FinishedAt,
	)
	if err != nil {
		return nil, err
	}
	return event, nil
}

// scanEvents scans multiple events from database rows
func scanEvents(rows pgx.Rows) ([]*BailEvent, error) {
	var events []*BailEvent

	for rows.Next() {
		event := &BailEvent{}
		err := rows.Scan(
			&event.ID,
			&event.BailID,
			&event.UserID,
			&event.BailName,
			&event.EventType,
			&event.Timestamp,
			&event.UsersMatched,
			&event.UsersBailed,
			&event.DefinitionSnapshot,
			&event.Error,
			&event.ExecutionResults,
			&event.UsersTargeted,
			&event.FinishedAt,
		)
		if err != nil {
			return nil, fmt.Errorf("failed to scan event: %w", err)
		}
		events = append(events, event)
	}

	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("error iterating events: %w", err)
	}

	return events, nil
}

// ErrEventNotFound is returned when an operation names a bail event that does
// not exist. It is wrapped, so test for it with errors.Is.
var ErrEventNotFound = errors.New("bail event not found")

// GetEventByID returns one bail event.
func (d *DB) GetEventByID(ctx context.Context, id uuid.UUID) (*BailEvent, error) {
	query := `
		SELECT id, bail_id, user_id, bail_name, event_type, timestamp,
		       users_matched, users_bailed, definition_snapshot, error, execution_results,
		       users_targeted, finished_at
		FROM chatroach.bail_events
		WHERE id = $1
	`

	event, err := scanEvent(d.pool.QueryRow(ctx, query, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, fmt.Errorf("%w: %s", ErrEventNotFound, id)
	}
	if err != nil {
		return nil, fmt.Errorf("failed to get event %s: %w", id, err)
	}
	return event, nil
}
