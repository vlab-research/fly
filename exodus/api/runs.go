package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/labstack/echo/v4"
	"github.com/vlab-research/exodus/db"
	"github.com/vlab-research/exodus/types"
)

const (
	defaultAttemptsLimit = 100
	maxAttemptsLimit     = 1000
)

// GetRunAttempts returns one page of the conversations a run tried to send to
// GET /users/:userId/bails/:id/events/:eventId/attempts?status=sent|failed&limit=&offset=
func (s *Server) GetRunAttempts(c echo.Context) error {
	userID, err := uuid.Parse(c.Param("userId"))
	if err != nil {
		return respondError(c, http.StatusBadRequest, "invalid_user_id", "User ID must be a valid UUID")
	}
	bailID, err := uuid.Parse(c.Param("id"))
	if err != nil {
		return respondError(c, http.StatusBadRequest, "invalid_bail_id", "Bail ID must be a valid UUID")
	}
	eventID, err := uuid.Parse(c.Param("eventId"))
	if err != nil {
		return respondError(c, http.StatusBadRequest, "invalid_event_id", "Event ID must be a valid UUID")
	}

	filter, limit, offset, code, msg := parseAttemptsQuery(c.QueryParam("status"), c.QueryParam("limit"), c.QueryParam("offset"))
	if code != "" {
		return respondError(c, http.StatusBadRequest, code, msg)
	}

	ctx, cancel := parseTimeout(c.Request().Context())
	defer cancel()

	dbBail, err := s.db.GetBailByID(ctx, bailID)
	if err != nil {
		if errors.Is(err, db.ErrBailNotFound) {
			return respondError(c, http.StatusNotFound, "bail_not_found", "Bail not found")
		}
		return respondError(c, http.StatusInternalServerError, "database_error", err.Error())
	}
	if dbBail.UserID != userID {
		return respondError(c, http.StatusNotFound, "bail_not_found", "Bail not found for this user")
	}

	event, err := s.db.GetEventByID(ctx, eventID)
	if err != nil {
		if errors.Is(err, db.ErrEventNotFound) {
			return respondError(c, http.StatusNotFound, "event_not_found", "Event not found")
		}
		return respondError(c, http.StatusInternalServerError, "database_error", err.Error())
	}
	if event.BailID == nil || *event.BailID != bailID || event.UserID != userID {
		return respondError(c, http.StatusNotFound, "event_not_found", "Event not found for this bail")
	}

	if event.EventType != "execution" {
		return c.JSON(http.StatusOK, AttemptsListResponse{Attempts: []AttemptResponse{}})
	}

	if eventRun(event).record.IsLegacy() {
		rows, err := legacyAttempts(event.ExecutionResults, filter, limit, offset)
		if err != nil {
			return respondError(c, http.StatusInternalServerError, "conversion_error", err.Error())
		}
		return c.JSON(http.StatusOK, AttemptsListResponse{Attempts: rows})
	}

	attempts, err := s.db.GetAttempts(ctx, eventID, filter, limit, offset)
	if err != nil {
		return respondError(c, http.StatusInternalServerError, "database_error", err.Error())
	}

	rows := make([]AttemptResponse, len(attempts))
	for i, a := range attempts {
		pageID, attemptedAt := a.PageID, a.AttemptedAt
		rows[i] = AttemptResponse{UserID: a.UserID, PageID: &pageID, AttemptedAt: &attemptedAt, Error: a.Error}
	}
	return c.JSON(http.StatusOK, AttemptsListResponse{Attempts: rows})
}

// parseAttemptsQuery validates the attempts endpoint's query parameters. A
// non-empty code is the error to answer with.
func parseAttemptsQuery(status, limitStr, offsetStr string) (filter db.AttemptFilter, limit, offset int, code, msg string) {
	switch db.AttemptFilter(status) {
	case db.AttemptsAll, db.AttemptsSent, db.AttemptsFailed:
		filter = db.AttemptFilter(status)
	default:
		return "", 0, 0, "invalid_status", "Status must be sent or failed"
	}

	limit = defaultAttemptsLimit
	if limitStr != "" {
		n, err := strconv.Atoi(limitStr)
		if err != nil || n < 1 || n > maxAttemptsLimit {
			return "", 0, 0, "invalid_limit", fmt.Sprintf("Limit must be a number between 1 and %d", maxAttemptsLimit)
		}
		limit = n
	}

	if offsetStr != "" {
		n, err := strconv.Atoi(offsetStr)
		if err != nil || n < 0 {
			return "", 0, 0, "invalid_offset", "Offset must be a number of 0 or more"
		}
		offset = n
	}

	return filter, limit, offset, "", ""
}

// legacyAttempts pages through the user_ids a run recorded in
// execution_results before bail_attempts existed, sorted as GetAttempts sorts.
// Those runs recorded only successes, so every row is sent and the failed
// filter is always empty.
func legacyAttempts(results *json.RawMessage, filter db.AttemptFilter, limit, offset int) ([]AttemptResponse, error) {
	rows := []AttemptResponse{}
	if filter == db.AttemptsFailed || results == nil {
		return rows, nil
	}

	var parsed struct {
		UserIDs []string `json:"user_ids"`
	}
	if err := json.Unmarshal(*results, &parsed); err != nil {
		return nil, fmt.Errorf("failed to read execution_results: %w", err)
	}

	sort.Strings(parsed.UserIDs)
	if offset >= len(parsed.UserIDs) {
		return rows, nil
	}
	end := offset + limit
	if end > len(parsed.UserIDs) {
		end = len(parsed.UserIDs)
	}
	for _, id := range parsed.UserIDs[offset:end] {
		rows = append(rows, AttemptResponse{UserID: id})
	}
	return rows, nil
}

func runRecord(eventType string, timestamp time.Time, finishedAt *time.Time, matched, bailed int, targeted *int) types.RunRecord {
	return types.RunRecord{
		EventType:     eventType,
		Timestamp:     timestamp,
		FinishedAt:    finishedAt,
		UsersMatched:  matched,
		UsersBailed:   bailed,
		UsersTargeted: targeted,
	}
}

// runFields works out the progress fields of one event. usersBailed is what
// the response reports as users_bailed: the run's sends so far.
func runFields(run types.RunRecord, counts db.AttemptCounts, now time.Time) (fields types.RunFields, usersBailed int) {
	outcome := types.RunProgress(run, types.AttemptCounts{
		Sent:          counts.Sent,
		Failed:        counts.Failed,
		LastAttemptAt: counts.LastAttemptAt,
	}, now)

	usersBailed = run.UsersBailed
	if outcome.UsersSent != nil {
		usersBailed = *outcome.UsersSent
	}

	return types.RunFields{
		UsersTargeted:   run.UsersTargeted,
		FinishedAt:      run.FinishedAt,
		Status:          outcome.Status,
		UsersSent:       outcome.UsersSent,
		UsersFailed:     outcome.UsersFailed,
		UsersNotReached: outcome.UsersNotReached,
	}, usersBailed
}

// countedRunIDs lists the runs whose counts come from bail_attempts, once each.
func countedRunIDs(events []runEvent) []uuid.UUID {
	var ids []uuid.UUID
	seen := make(map[uuid.UUID]bool)
	for _, e := range events {
		if e.record.NeedsAttemptCounts() && !seen[e.id] {
			seen[e.id] = true
			ids = append(ids, e.id)
		}
	}
	return ids
}

type runEvent struct {
	id     uuid.UUID
	record types.RunRecord
}

func eventRun(e *db.BailEvent) runEvent {
	return runEvent{e.ID, runRecord(e.EventType, e.Timestamp, e.FinishedAt, e.UsersMatched, e.UsersBailed, e.UsersTargeted)}
}

func summaryRun(e *db.BailEventSummary) runEvent {
	return runEvent{e.ID, runRecord(e.EventType, e.Timestamp, e.FinishedAt, e.UsersMatched, e.UsersBailed, e.UsersTargeted)}
}

// eventAttemptCounts aggregates the attempts of every run among events in one query.
func (s *Server) eventAttemptCounts(ctx context.Context, events []*db.BailEvent) (map[uuid.UUID]db.AttemptCounts, error) {
	runs := make([]runEvent, len(events))
	for i, e := range events {
		runs[i] = eventRun(e)
	}
	return s.attemptCounts(ctx, runs)
}

func (s *Server) attemptCounts(ctx context.Context, runs []runEvent) (map[uuid.UUID]db.AttemptCounts, error) {
	ids := countedRunIDs(runs)
	if len(ids) == 0 {
		return map[uuid.UUID]db.AttemptCounts{}, nil
	}
	return s.db.GetAttemptCounts(ctx, ids)
}

// eventsWithProgress converts events to the API type, with each run's progress
// worked out from counts at time now.
func eventsWithProgress(dbEvents []*db.BailEvent, counts map[uuid.UUID]db.AttemptCounts, now time.Time) ([]*types.BailEvent, error) {
	events := make([]*types.BailEvent, len(dbEvents))
	for i, e := range dbEvents {
		event, err := dbEventToTypesEvent(e)
		if err != nil {
			return nil, err
		}
		event.RunFields, event.UsersBailed = runFields(eventRun(e).record, counts[e.ID], now)
		events[i] = event
	}
	return events, nil
}

// summaryWithProgress converts a latest-event summary to the API type.
func summaryWithProgress(dbSummary *db.BailEventSummary, counts map[uuid.UUID]db.AttemptCounts, now time.Time) *types.BailEventSummary {
	summary := dbEventSummaryToTypesEventSummary(dbSummary)
	summary.RunFields, summary.UsersBailed = runFields(summaryRun(dbSummary).record, counts[dbSummary.ID], now)
	return summary
}

// latestEventAndRun converts the most recent of events and the most recent
// execution among them, either nil if there is none. events must be newest
// first. On error, code is the error code to answer with.
func (s *Server) latestEventAndRun(ctx context.Context, events []*db.BailEvent) (lastEvent, lastRun *types.BailEvent, code string, err error) {
	if len(events) == 0 {
		return nil, nil, "", nil
	}
	picked := []*db.BailEvent{events[0]}
	for _, e := range events {
		if e.EventType == "execution" {
			picked = append(picked, e)
			break
		}
	}

	counts, err := s.eventAttemptCounts(ctx, picked)
	if err != nil {
		return nil, nil, "database_error", err
	}
	converted, err := eventsWithProgress(picked, counts, time.Now())
	if err != nil {
		return nil, nil, "conversion_error", fmt.Errorf("failed to convert event: %w", err)
	}
	if len(converted) == 2 {
		lastRun = converted[1]
	}
	return converted[0], lastRun, "", nil
}
