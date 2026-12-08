package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/labstack/echo/v4"
	"github.com/vlab-research/exodus/db"
	"github.com/vlab-research/exodus/platform"
	"github.com/vlab-research/exodus/query"
	"github.com/vlab-research/exodus/types"
)

// Health returns a simple health check response
// GET /health
func (s *Server) Health(c echo.Context) error {
	return c.JSON(http.StatusOK, map[string]string{
		"status": "ok",
	})
}

// ListBails retrieves all bails for a user with their most recent events
// GET /users/:userId/bails
func (s *Server) ListBails(c echo.Context) error {
	userIDStr := c.Param("userId")
	userID, err := uuid.Parse(userIDStr)
	if err != nil {
		return respondError(c, http.StatusBadRequest, "invalid_user_id", "User ID must be a valid UUID")
	}

	ctx, cancel := parseTimeout(c.Request().Context())
	defer cancel()

	dbBails, err := s.db.GetBailsByUser(ctx, userID)
	if err != nil {
		return respondError(c, http.StatusInternalServerError, "database_error", err.Error())
	}

	bailResponses := make([]*BailListItemResponse, len(dbBails))
	if len(dbBails) == 0 {
		return c.JSON(http.StatusOK, BailsListResponse{Bails: bailResponses})
	}

	bailIDs := make([]uuid.UUID, len(dbBails))
	for i, dbBail := range dbBails {
		bailIDs[i] = dbBail.ID
	}

	latestByID, err := s.db.GetLatestEventSummariesByBailIDs(ctx, bailIDs)
	if err != nil {
		return respondError(c, http.StatusInternalServerError, "database_error", err.Error())
	}

	lastRunByID, err := s.db.GetLatestRunSummariesByBailIDs(ctx, bailIDs)
	if err != nil {
		return respondError(c, http.StatusInternalServerError, "database_error", err.Error())
	}

	latestRuns := make([]runEvent, 0, len(latestByID)+len(lastRunByID))
	for _, summary := range latestByID {
		latestRuns = append(latestRuns, summaryRun(summary))
	}
	for _, summary := range lastRunByID {
		latestRuns = append(latestRuns, summaryRun(summary))
	}
	counts, err := s.attemptCounts(ctx, latestRuns)
	if err != nil {
		return respondError(c, http.StatusInternalServerError, "database_error", err.Error())
	}
	now := time.Now()

	for i, dbBail := range dbBails {
		typeBail, err := dbBailToTypesBail(dbBail)
		if err != nil {
			return respondError(c, http.StatusInternalServerError, "conversion_error", fmt.Sprintf("Failed to convert bail: %v", err))
		}

		var lastEvent *types.BailEventSummary
		if dbSummary, ok := latestByID[dbBail.ID]; ok {
			lastEvent = summaryWithProgress(dbSummary, counts, now)
		}

		var lastRun *types.BailEventSummary
		if dbSummary, ok := lastRunByID[dbBail.ID]; ok {
			lastRun = summaryWithProgress(dbSummary, counts, now)
		}

		bailResponses[i] = &BailListItemResponse{
			Bail:      typeBail,
			LastEvent: lastEvent,
			LastRun:   lastRun,
		}
	}

	return c.JSON(http.StatusOK, BailsListResponse{Bails: bailResponses})
}

// GetBail retrieves a single bail by ID
// GET /users/:userId/bails/:id
func (s *Server) GetBail(c echo.Context) error {
	userIDStr := c.Param("userId")
	userID, err := uuid.Parse(userIDStr)
	if err != nil {
		return respondError(c, http.StatusBadRequest, "invalid_user_id", "User ID must be a valid UUID")
	}

	bailIDStr := c.Param("id")
	bailID, err := uuid.Parse(bailIDStr)
	if err != nil {
		return respondError(c, http.StatusBadRequest, "invalid_bail_id", "Bail ID must be a valid UUID")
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

	// Verify bail belongs to the user
	if dbBail.UserID != userID {
		return respondError(c, http.StatusNotFound, "bail_not_found", "Bail not found for this user")
	}

	typeBail, err := dbBailToTypesBail(dbBail)
	if err != nil {
		return respondError(c, http.StatusInternalServerError, "conversion_error", fmt.Sprintf("Failed to convert bail: %v", err))
	}

	events, err := s.db.GetEventsByBailID(ctx, bailID)
	if err != nil {
		return respondError(c, http.StatusInternalServerError, "database_error", err.Error())
	}

	lastEvent, lastRun, code, err := s.latestEventAndRun(ctx, events)
	if err != nil {
		return respondError(c, http.StatusInternalServerError, code, err.Error())
	}

	return c.JSON(http.StatusOK, BailResponse{
		Bail:      typeBail,
		LastEvent: lastEvent,
		LastRun:   lastRun,
	})
}

// CreateBail creates a new bail for a user
// POST /users/:userId/bails
func (s *Server) CreateBail(c echo.Context) error {
	userIDStr := c.Param("userId")
	userID, err := uuid.Parse(userIDStr)
	if err != nil {
		return respondError(c, http.StatusBadRequest, "invalid_user_id", "User ID must be a valid UUID")
	}

	var req CreateBailRequest
	if err := c.Bind(&req); err != nil {
		return respondError(c, http.StatusBadRequest, "invalid_request", "Failed to parse request body")
	}

	if req.Name == "" {
		return respondError(c, http.StatusBadRequest, "missing_field", "Name is required")
	}

	if err := req.Definition.Validate(); err != nil {
		return respondError(c, http.StatusBadRequest, "invalid_definition", err.Error())
	}
	if err := checkRecurringUserList(&req.Definition); err != nil {
		return respondError(c, http.StatusBadRequest, "invalid_definition", err.Error())
	}

	ctx, cancel := parseTimeout(c.Request().Context())
	defer cancel()

	if req.Definition.Type == "user_list" {
		problem, err := s.checkUserListAccounts(ctx, req.Definition.UserList, userID)
		if err != nil {
			return respondError(c, http.StatusInternalServerError, "database_error", err.Error())
		}
		if problem != "" {
			return respondError(c, http.StatusBadRequest, "invalid_pageids", problem)
		}
	}

	definitionJSON, err := json.Marshal(req.Definition)
	if err != nil {
		return respondError(c, http.StatusInternalServerError, "marshal_error", "Failed to marshal definition")
	}

	// Compute destination_form for the database
	// For conditions-based bails, store the destination form from the action
	// For user_list bails, store empty string (destinations are per-user in the definition)
	destForm := ""
	if req.Definition.Type != "user_list" {
		destForm = req.Definition.Action.DestinationForm
	}

	dbBail := &db.Bail{
		UserID:          userID,
		Name:            req.Name,
		Description:     req.Description,
		Enabled:         req.Enabled,
		Definition:      definitionJSON,
		DestinationForm: destForm,
	}

	if err := s.db.CreateBail(ctx, dbBail); err != nil {
		return respondError(c, http.StatusInternalServerError, "database_error", err.Error())
	}

	typeBail, err := dbBailToTypesBail(dbBail)
	if err != nil {
		return respondError(c, http.StatusInternalServerError, "conversion_error", fmt.Sprintf("Failed to convert bail: %v", err))
	}

	return c.JSON(http.StatusCreated, BailResponse{
		Bail:      typeBail,
		LastEvent: nil,
	})
}

// UpdateBail updates an existing bail
// PUT /users/:userId/bails/:id
func (s *Server) UpdateBail(c echo.Context) error {
	userIDStr := c.Param("userId")
	userID, err := uuid.Parse(userIDStr)
	if err != nil {
		return respondError(c, http.StatusBadRequest, "invalid_user_id", "User ID must be a valid UUID")
	}

	bailIDStr := c.Param("id")
	bailID, err := uuid.Parse(bailIDStr)
	if err != nil {
		return respondError(c, http.StatusBadRequest, "invalid_bail_id", "Bail ID must be a valid UUID")
	}

	var req UpdateBailRequest
	if err := c.Bind(&req); err != nil {
		return respondError(c, http.StatusBadRequest, "invalid_request", "Failed to parse request body")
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

	// Verify bail belongs to the user
	if dbBail.UserID != userID {
		return respondError(c, http.StatusNotFound, "bail_not_found", "Bail not found for this user")
	}

	// Apply updates
	if req.Name != nil {
		dbBail.Name = *req.Name
	}
	if req.Description != nil {
		dbBail.Description = *req.Description
	}
	if req.Enabled != nil {
		dbBail.Enabled = *req.Enabled
	}
	if req.Definition != nil {
		if err := req.Definition.Validate(); err != nil {
			return respondError(c, http.StatusBadRequest, "invalid_definition", err.Error())
		}
		if err := checkRecurringUserList(req.Definition); err != nil {
			return respondError(c, http.StatusBadRequest, "invalid_definition", err.Error())
		}

		if req.Definition.Type == "user_list" {
			problem, err := s.checkUserListAccounts(ctx, req.Definition.UserList, userID)
			if err != nil {
				return respondError(c, http.StatusInternalServerError, "database_error", err.Error())
			}
			if problem != "" {
				return respondError(c, http.StatusBadRequest, "invalid_pageids", problem)
			}
		}

		definitionJSON, err := json.Marshal(req.Definition)
		if err != nil {
			return respondError(c, http.StatusInternalServerError, "marshal_error", "Failed to marshal definition")
		}

		// Compute destination_form for the database
		// For conditions-based bails, store the destination form from the action
		// For user_list bails, store empty string (destinations are per-user in the definition)
		destForm := ""
		if req.Definition.Type != "user_list" {
			destForm = req.Definition.Action.DestinationForm
		}

		dbBail.Definition = definitionJSON
		dbBail.DestinationForm = destForm
	}

	if err := s.db.UpdateBail(ctx, dbBail); err != nil {
		if errors.Is(err, db.ErrBailNotFound) {
			return respondError(c, http.StatusNotFound, "bail_not_found", "Bail not found")
		}
		return respondError(c, http.StatusInternalServerError, "database_error", err.Error())
	}

	typeBail, err := dbBailToTypesBail(dbBail)
	if err != nil {
		return respondError(c, http.StatusInternalServerError, "conversion_error", fmt.Sprintf("Failed to convert bail: %v", err))
	}

	events, err := s.db.GetEventsByBailID(ctx, bailID)
	if err != nil {
		return respondError(c, http.StatusInternalServerError, "database_error", err.Error())
	}

	lastEvent, lastRun, code, err := s.latestEventAndRun(ctx, events)
	if err != nil {
		return respondError(c, http.StatusInternalServerError, code, err.Error())
	}

	return c.JSON(http.StatusOK, BailResponse{
		Bail:      typeBail,
		LastEvent: lastEvent,
		LastRun:   lastRun,
	})
}

// DeleteBail removes a bail from the database
// DELETE /users/:userId/bails/:id
func (s *Server) DeleteBail(c echo.Context) error {
	userIDStr := c.Param("userId")
	userID, err := uuid.Parse(userIDStr)
	if err != nil {
		return respondError(c, http.StatusBadRequest, "invalid_user_id", "User ID must be a valid UUID")
	}

	bailIDStr := c.Param("id")
	bailID, err := uuid.Parse(bailIDStr)
	if err != nil {
		return respondError(c, http.StatusBadRequest, "invalid_bail_id", "Bail ID must be a valid UUID")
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

	// Verify bail belongs to the user
	if dbBail.UserID != userID {
		return respondError(c, http.StatusNotFound, "bail_not_found", "Bail not found for this user")
	}

	if err := s.db.DeleteBail(ctx, bailID); err != nil {
		if errors.Is(err, db.ErrBailNotFound) {
			return respondError(c, http.StatusNotFound, "bail_not_found", "Bail not found")
		}
		return respondError(c, http.StatusInternalServerError, "database_error", err.Error())
	}

	return c.NoContent(http.StatusNoContent)
}

// GetBailEvents retrieves event history for a specific bail
// GET /users/:userId/bails/:id/events
func (s *Server) GetBailEvents(c echo.Context) error {
	userIDStr := c.Param("userId")
	userID, err := uuid.Parse(userIDStr)
	if err != nil {
		return respondError(c, http.StatusBadRequest, "invalid_user_id", "User ID must be a valid UUID")
	}

	bailIDStr := c.Param("id")
	bailID, err := uuid.Parse(bailIDStr)
	if err != nil {
		return respondError(c, http.StatusBadRequest, "invalid_bail_id", "Bail ID must be a valid UUID")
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

	// Verify bail belongs to the user
	if dbBail.UserID != userID {
		return respondError(c, http.StatusNotFound, "bail_not_found", "Bail not found for this user")
	}

	dbEvents, err := s.db.GetEventsByBailID(ctx, bailID)
	if err != nil {
		return respondError(c, http.StatusInternalServerError, "database_error", err.Error())
	}

	counts, err := s.eventAttemptCounts(ctx, dbEvents)
	if err != nil {
		return respondError(c, http.StatusInternalServerError, "database_error", err.Error())
	}

	events, err := eventsWithProgress(dbEvents, counts, time.Now())
	if err != nil {
		return respondError(c, http.StatusInternalServerError, "conversion_error", fmt.Sprintf("Failed to convert event: %v", err))
	}

	return c.JSON(http.StatusOK, EventsListResponse{Events: events})
}

// GetUserEvents retrieves recent event history for a user
// GET /users/:userId/bail-events
func (s *Server) GetUserEvents(c echo.Context) error {
	userIDStr := c.Param("userId")
	userID, err := uuid.Parse(userIDStr)
	if err != nil {
		return respondError(c, http.StatusBadRequest, "invalid_user_id", "User ID must be a valid UUID")
	}

	limit := 100
	if limitStr := c.QueryParam("limit"); limitStr != "" {
		if _, err := fmt.Sscanf(limitStr, "%d", &limit); err != nil {
			return respondError(c, http.StatusBadRequest, "invalid_limit", "Limit must be a number")
		}
		if limit < 1 || limit > 1000 {
			return respondError(c, http.StatusBadRequest, "invalid_limit", "Limit must be between 1 and 1000")
		}
	}

	ctx, cancel := parseTimeout(c.Request().Context())
	defer cancel()

	dbEvents, err := s.db.GetEventsByUser(ctx, userID, limit)
	if err != nil {
		return respondError(c, http.StatusInternalServerError, "database_error", err.Error())
	}

	counts, err := s.eventAttemptCounts(ctx, dbEvents)
	if err != nil {
		return respondError(c, http.StatusInternalServerError, "database_error", err.Error())
	}

	events, err := eventsWithProgress(dbEvents, counts, time.Now())
	if err != nil {
		return respondError(c, http.StatusInternalServerError, "conversion_error", fmt.Sprintf("Failed to convert event: %v", err))
	}

	return c.JSON(http.StatusOK, EventsListResponse{Events: events})
}

// PreviewBail performs a dry run of a bail definition without saving
// POST /users/:userId/bails/preview
func (s *Server) PreviewBail(c echo.Context) error {
	userIDStr := c.Param("userId")
	userID, err := uuid.Parse(userIDStr)
	if err != nil {
		return respondError(c, http.StatusBadRequest, "invalid_user_id", "User ID must be a valid UUID")
	}

	var req PreviewRequest
	if err := c.Bind(&req); err != nil {
		return respondError(c, http.StatusBadRequest, "invalid_request", "Failed to parse request body")
	}

	if err := req.Definition.Validate(); err != nil {
		return respondError(c, http.StatusBadRequest, "invalid_definition", err.Error())
	}

	ctx, cancel := parseTimeout(c.Request().Context())
	defer cancel()

	isUserList := req.Definition.Type == "user_list" && req.Definition.UserList != nil
	if isUserList {
		problem, err := s.checkUserListAccounts(ctx, req.Definition.UserList, userID)
		if err != nil {
			return respondError(c, http.StatusInternalServerError, "database_error", err.Error())
		}
		if problem != "" {
			return respondError(c, http.StatusBadRequest, "invalid_pageids", problem)
		}
	}

	// A user list without conditions moves everyone on it, so the list is the preview.
	if isUserList && req.Definition.Conditions == nil {

		users := make([]UserPreview, len(req.Definition.UserList.Users))
		for i, entry := range req.Definition.UserList.Users {
			users[i] = UserPreview{
				UserID: entry.UserID,
				PageID: entry.PageID,
			}
		}
		return c.JSON(http.StatusOK, PreviewResponse{
			Users: users,
			Count: len(users),
		})
	}

	var sqlQuery string
	var params []interface{}
	if isUserList {
		sqlQuery, params, err = query.BuildQueryForUsers(&req.Definition, userID, req.Definition.UserList.Users)
	} else {
		sqlQuery, params, err = query.BuildQuery(&req.Definition, userID)
	}
	if err != nil {
		return respondError(c, http.StatusBadRequest, "query_build_error", err.Error())
	}

	results, err := s.db.Query(ctx, sqlQuery, params...)
	if err != nil {
		return respondError(c, http.StatusInternalServerError, "query_error", err.Error())
	}

	users := make([]UserPreview, len(results))
	for i, row := range results {
		userID, ok := row["userid"].(string)
		if !ok {
			return respondError(c, http.StatusInternalServerError, "conversion_error", "Failed to convert userid")
		}
		pageID, ok := row["pageid"].(string)
		if !ok {
			return respondError(c, http.StatusInternalServerError, "conversion_error", "Failed to convert pageid")
		}
		users[i] = UserPreview{
			UserID: userID,
			PageID: pageID,
		}
	}

	return c.JSON(http.StatusOK, PreviewResponse{
		Users:  users,
		Count:  len(users),
		SQL:    sqlQuery,
		Params: params,
	})
}

// checkRecurringUserList refuses a user_list bail that would move its whole
// list again on every run. It is enforced on create and update only, not in
// Validate, so rows saved before the rule still load and run.
func checkRecurringUserList(def *types.BailDefinition) error {
	if def.Type != "user_list" || def.Conditions != nil {
		return nil
	}
	timing := def.Execution.Timing
	if timing != "scheduled" && timing != "immediate" {
		return nil
	}
	return fmt.Errorf("a user_list bail with %s timing needs conditions: without them every run moves "+
		"everyone on the list again (every day for scheduled, every minute for immediate). "+
		"Add conditions that stop matching once someone has been moved, or use absolute timing to move the list once", timing)
}

// checkUserListAccounts reports which of a user_list's accounts the caller has
// not connected, as a message for the caller, or "" when all of them resolve.
// The error return is a lookup failure, which is not the caller's fault.
//
// Every listed account must resolve at execution time or its participants are
// skipped, so rejecting the list at save time is the difference between a 400 a
// researcher can act on and a bail that quietly reaches fewer people than listed.
func (s *Server) checkUserListAccounts(ctx context.Context, ul *types.UserList, owner uuid.UUID) (string, error) {
	if ul == nil || len(ul.Users) == 0 {
		return "", nil
	}

	pageids := make([]string, len(ul.Users))
	for i, entry := range ul.Users {
		pageids[i] = entry.PageID
	}

	creds, err := s.db.GetMessagingCredentials(ctx, pageids)
	if err != nil {
		return "", err
	}

	unresolved := platform.UnresolvedPageIDs(pageids, creds, owner)
	if len(unresolved) == 0 {
		return "", nil
	}

	return fmt.Sprintf("no messaging account owned by this user for pageids: %s "+
		"(each pageid must be a connected facebook_page or whatsapp_business account)",
		strings.Join(unresolved, ", ")), nil
}

// dbBailToTypesBail converts a db.Bail to types.Bail
func dbBailToTypesBail(dbBail *db.Bail) (*types.Bail, error) {
	var definition types.BailDefinition
	if err := json.Unmarshal(dbBail.Definition, &definition); err != nil {
		return nil, fmt.Errorf("failed to unmarshal definition: %w", err)
	}

	return &types.Bail{
		ID:              dbBail.ID,
		UserID:          dbBail.UserID,
		Name:            dbBail.Name,
		Description:     dbBail.Description,
		Enabled:         dbBail.Enabled,
		Definition:      definition,
		DestinationForm: dbBail.DestinationForm,
		CreatedAt:       dbBail.CreatedAt,
		UpdatedAt:       dbBail.UpdatedAt,
	}, nil
}

// dbEventToTypesEvent converts a db.BailEvent to types.BailEvent
func dbEventToTypesEvent(dbEvent *db.BailEvent) (*types.BailEvent, error) {
	var definition types.BailDefinition
	if err := json.Unmarshal(dbEvent.DefinitionSnapshot, &definition); err != nil {
		return nil, fmt.Errorf("failed to unmarshal definition snapshot: %w", err)
	}

	return &types.BailEvent{
		ID:                 dbEvent.ID,
		BailID:             dbEvent.BailID,
		UserID:             dbEvent.UserID,
		BailName:           dbEvent.BailName,
		EventType:          dbEvent.EventType,
		Timestamp:          dbEvent.Timestamp,
		UsersMatched:       dbEvent.UsersMatched,
		UsersBailed:        dbEvent.UsersBailed,
		DefinitionSnapshot: definition,
		Error:              dbEvent.Error,
		ExecutionResults:   dbEvent.ExecutionResults,
	}, nil
}

// dbEventSummaryToTypesEventSummary converts a db.BailEventSummary to the
// public types.BailEventSummary used by the list endpoint.
func dbEventSummaryToTypesEventSummary(dbSummary *db.BailEventSummary) *types.BailEventSummary {
	return &types.BailEventSummary{
		ID:           dbSummary.ID,
		BailID:       dbSummary.BailID,
		EventType:    dbSummary.EventType,
		Timestamp:    dbSummary.Timestamp,
		UsersMatched: dbSummary.UsersMatched,
		UsersBailed:  dbSummary.UsersBailed,
	}
}
