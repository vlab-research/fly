package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/labstack/echo/v4"
	"github.com/vlab-research/exodus/db"
	"github.com/vlab-research/exodus/platform"
	"github.com/vlab-research/exodus/types"
)

// mockDB implements the database interface for testing
type mockDB struct {
	bails                       []*db.Bail
	events                      []*db.BailEvent
	queryFunc                   func(ctx context.Context, sql string, args ...interface{}) ([]map[string]interface{}, error)
	createFunc                  func(ctx context.Context, bail *db.Bail) error
	updateFunc                  func(ctx context.Context, bail *db.Bail) error
	deleteFunc                  func(ctx context.Context, id uuid.UUID) error
	latestEventsFunc            func(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID]*db.BailEvent, error)
	latestEventsCallCount       int
	latestEventsLastCalled      []uuid.UUID
	latestSummariesFunc         func(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID]*db.BailEventSummary, error)
	latestSummariesCallCount    int
	latestSummariesLastCalled   []uuid.UUID
	latestRunSummariesCallCount int
	credentials                 map[string]platform.Credential
	credentialsError            error
	credentialsCallCount        int
	attemptCounts               map[uuid.UUID]db.AttemptCounts
	attemptCountsCalls          [][]uuid.UUID
	attempts                    map[uuid.UUID][]db.Attempt
	attemptsCalls               []attemptsCall
}

type attemptsCall struct {
	runID         uuid.UUID
	filter        db.AttemptFilter
	limit, offset int
}

func (m *mockDB) GetEventByID(ctx context.Context, id uuid.UUID) (*db.BailEvent, error) {
	for _, event := range m.events {
		if event.ID == id {
			return event, nil
		}
	}
	return nil, fmt.Errorf("%w: %s", db.ErrEventNotFound, id)
}

func (m *mockDB) GetAttemptCounts(ctx context.Context, runIDs []uuid.UUID) (map[uuid.UUID]db.AttemptCounts, error) {
	m.attemptCountsCalls = append(m.attemptCountsCalls, append([]uuid.UUID(nil), runIDs...))
	counts := make(map[uuid.UUID]db.AttemptCounts)
	for _, id := range runIDs {
		if c, ok := m.attemptCounts[id]; ok {
			counts[id] = c
		}
	}
	return counts, nil
}

func (m *mockDB) GetAttempts(ctx context.Context, runID uuid.UUID, filter db.AttemptFilter, limit, offset int) ([]db.Attempt, error) {
	m.attemptsCalls = append(m.attemptsCalls, attemptsCall{runID, filter, limit, offset})
	return m.attempts[runID], nil
}

func (m *mockDB) GetBailsByUser(ctx context.Context, userID uuid.UUID) ([]*db.Bail, error) {
	var result []*db.Bail
	for _, bail := range m.bails {
		if bail.UserID == userID {
			result = append(result, bail)
		}
	}
	return result, nil
}

func (m *mockDB) GetBailByID(ctx context.Context, id uuid.UUID) (*db.Bail, error) {
	for _, bail := range m.bails {
		if bail.ID == id {
			return bail, nil
		}
	}
	return nil, fmt.Errorf("%w: %s", db.ErrBailNotFound, id)
}

func (m *mockDB) CreateBail(ctx context.Context, bail *db.Bail) error {
	if m.createFunc != nil {
		return m.createFunc(ctx, bail)
	}
	bail.ID = uuid.New()
	bail.CreatedAt = time.Now()
	bail.UpdatedAt = time.Now()
	m.bails = append(m.bails, bail)
	return nil
}

func (m *mockDB) UpdateBail(ctx context.Context, bail *db.Bail) error {
	if m.updateFunc != nil {
		return m.updateFunc(ctx, bail)
	}
	for i, b := range m.bails {
		if b.ID == bail.ID {
			bail.UpdatedAt = time.Now()
			m.bails[i] = bail
			return nil
		}
	}
	return fmt.Errorf("%w: %s", db.ErrBailNotFound, bail.ID)
}

func (m *mockDB) DeleteBail(ctx context.Context, id uuid.UUID) error {
	if m.deleteFunc != nil {
		return m.deleteFunc(ctx, id)
	}
	for i, bail := range m.bails {
		if bail.ID == id {
			m.bails = append(m.bails[:i], m.bails[i+1:]...)
			return nil
		}
	}
	return fmt.Errorf("%w: %s", db.ErrBailNotFound, id)
}

func (m *mockDB) GetEventsByBailID(ctx context.Context, bailID uuid.UUID) ([]*db.BailEvent, error) {
	var result []*db.BailEvent
	for _, event := range m.events {
		if event.BailID != nil && *event.BailID == bailID {
			result = append(result, event)
		}
	}
	return result, nil
}

func (m *mockDB) GetLatestEventsByBailIDs(ctx context.Context, bailIDs []uuid.UUID) (map[uuid.UUID]*db.BailEvent, error) {
	m.latestEventsCallCount++
	m.latestEventsLastCalled = append([]uuid.UUID(nil), bailIDs...)
	if m.latestEventsFunc != nil {
		return m.latestEventsFunc(ctx, bailIDs)
	}
	latest := make(map[uuid.UUID]*db.BailEvent, len(bailIDs))
	wanted := make(map[uuid.UUID]struct{}, len(bailIDs))
	for _, id := range bailIDs {
		wanted[id] = struct{}{}
	}
	for _, event := range m.events {
		if event.BailID == nil {
			continue
		}
		if _, ok := wanted[*event.BailID]; !ok {
			continue
		}
		existing, ok := latest[*event.BailID]
		if !ok || event.Timestamp.After(existing.Timestamp) {
			latest[*event.BailID] = event
		}
	}
	return latest, nil
}

func (m *mockDB) GetLatestEventSummariesByBailIDs(ctx context.Context, bailIDs []uuid.UUID) (map[uuid.UUID]*db.BailEventSummary, error) {
	m.latestSummariesCallCount++
	m.latestSummariesLastCalled = append([]uuid.UUID(nil), bailIDs...)
	if m.latestSummariesFunc != nil {
		return m.latestSummariesFunc(ctx, bailIDs)
	}
	return m.latestSummaries(bailIDs, false), nil
}

func (m *mockDB) GetLatestRunSummariesByBailIDs(ctx context.Context, bailIDs []uuid.UUID) (map[uuid.UUID]*db.BailEventSummary, error) {
	m.latestRunSummariesCallCount++
	return m.latestSummaries(bailIDs, true), nil
}

func (m *mockDB) latestSummaries(bailIDs []uuid.UUID, executionsOnly bool) map[uuid.UUID]*db.BailEventSummary {
	latest := make(map[uuid.UUID]*db.BailEventSummary, len(bailIDs))
	wanted := make(map[uuid.UUID]struct{}, len(bailIDs))
	for _, id := range bailIDs {
		wanted[id] = struct{}{}
	}
	for _, event := range m.events {
		if event.BailID == nil {
			continue
		}
		if _, ok := wanted[*event.BailID]; !ok {
			continue
		}
		if executionsOnly && event.EventType != "execution" {
			continue
		}
		existing, ok := latest[*event.BailID]
		if !ok || event.Timestamp.After(existing.Timestamp) {
			latest[*event.BailID] = &db.BailEventSummary{
				ID:            event.ID,
				BailID:        event.BailID,
				EventType:     event.EventType,
				Timestamp:     event.Timestamp,
				UsersMatched:  event.UsersMatched,
				UsersBailed:   event.UsersBailed,
				UsersTargeted: event.UsersTargeted,
				FinishedAt:    event.FinishedAt,
			}
		}
	}
	return latest
}

func (m *mockDB) GetEventsByUser(ctx context.Context, userID uuid.UUID, limit int) ([]*db.BailEvent, error) {
	var result []*db.BailEvent
	count := 0
	for _, event := range m.events {
		if event.UserID == userID {
			result = append(result, event)
			count++
			if count >= limit {
				break
			}
		}
	}
	return result, nil
}

func (m *mockDB) Query(ctx context.Context, sql string, args ...interface{}) ([]map[string]interface{}, error) {
	if m.queryFunc != nil {
		return m.queryFunc(ctx, sql, args...)
	}
	return []map[string]interface{}{}, nil
}

func (m *mockDB) GetMessagingCredentials(ctx context.Context, pageids []string) (map[string]platform.Credential, error) {
	m.credentialsCallCount++
	if m.credentialsError != nil {
		return nil, m.credentialsError
	}
	found := make(map[string]platform.Credential, len(pageids))
	for _, pageid := range pageids {
		if cred, ok := m.credentials[pageid]; ok {
			found[pageid] = cred
		}
	}
	return found, nil
}

func (m *mockDB) Close() {
	// no-op for mock
}

// ownedCredentials connects each pageid to owner as a Messenger account.
func ownedCredentials(owner uuid.UUID, pageids ...string) map[string]platform.Credential {
	creds := make(map[string]platform.Credential, len(pageids))
	for _, pageid := range pageids {
		creds[pageid] = platform.Credential{PageID: pageid, Entity: platform.EntityFacebookPage, OwnerID: owner}
	}
	return creds
}

// userListDefinition builds a user_list definition targeting the given pageids,
// one entry per pageid.
func userListDefinition(pageids ...string) types.BailDefinition {
	users := make([]types.UserListEntry, len(pageids))
	for i, pageid := range pageids {
		users[i] = types.UserListEntry{
			UserID:    fmt.Sprintf("user%d", i+1),
			PageID:    pageid,
			Shortcode: "exit-form",
		}
	}
	return types.BailDefinition{
		Type:      "user_list",
		UserList:  &types.UserList{Users: users},
		Execution: absoluteExecution(),
	}
}

// absoluteExecution fires once, the timing a user_list without conditions must use.
func absoluteExecution() types.Execution {
	datetime, timezone := "2026-12-01T09:00:00", "UTC"
	return types.Execution{Timing: "absolute", Datetime: &datetime, Timezone: &timezone}
}

// Helper to create a test bail definition
func testBailDefinition() types.BailDefinition {
	return types.BailDefinition{
		Conditions: &types.Condition{},
		Execution: types.Execution{
			Timing: "immediate",
		},
		Action: types.Action{
			DestinationForm: "exit-form",
			Metadata:        map[string]interface{}{"reason": "test"},
		},
	}
}

// Helper to create a valid simple condition
func simpleFormCondition(formName string) *types.Condition {
	cond := types.Condition{}
	cond.UnmarshalJSON([]byte(`{"type":"form","value":"` + formName + `"}`))
	return &cond
}

func TestHealth(t *testing.T) {
	mock := &mockDB{}
	server := New(mock)

	req := httptest.NewRequest(http.MethodGet, "/health", nil)
	rec := httptest.NewRecorder()
	c := server.echo.NewContext(req, rec)

	if err := server.Health(c); err != nil {
		t.Fatalf("Health check failed: %v", err)
	}

	if rec.Code != http.StatusOK {
		t.Errorf("Expected status 200, got %d", rec.Code)
	}

	var response map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatalf("Failed to parse response: %v", err)
	}

	if response["status"] != "ok" {
		t.Errorf("Expected status 'ok', got '%s'", response["status"])
	}
}

func TestListBails(t *testing.T) {
	userID := uuid.New()
	bailID := uuid.New()

	def := testBailDefinition()
	def.Conditions = simpleFormCondition("test-form")
	defJSON, _ := json.Marshal(def)

	mock := &mockDB{
		bails: []*db.Bail{
			{
				ID:              bailID,
				UserID:          userID,
				Name:            "Test Bail",
				Description:     "Test description",
				Enabled:         true,
				Definition:      defJSON,
				DestinationForm: "exit-form",
				CreatedAt:       time.Now(),
				UpdatedAt:       time.Now(),
			},
		},
		events: []*db.BailEvent{
			{
				ID:                 uuid.New(),
				BailID:             &bailID,
				UserID:             userID,
				BailName:           "Test Bail",
				EventType:          "execution",
				Timestamp:          time.Now(),
				UsersMatched:       10,
				UsersBailed:        10,
				DefinitionSnapshot: defJSON,
			},
		},
	}

	server := New(mock)

	req := httptest.NewRequest(http.MethodGet, "/users/"+userID.String()+"/bails", nil)
	rec := httptest.NewRecorder()
	c := server.echo.NewContext(req, rec)
	c.SetPath("/users/:userId/bails")
	c.SetParamNames("userId")
	c.SetParamValues(userID.String())

	if err := server.ListBails(c); err != nil {
		t.Fatalf("ListBails failed: %v", err)
	}

	if rec.Code != http.StatusOK {
		t.Errorf("Expected status 200, got %d", rec.Code)
	}

	var response BailsListResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatalf("Failed to parse response: %v", err)
	}

	if len(response.Bails) != 1 {
		t.Errorf("Expected 1 bail, got %d", len(response.Bails))
	}

	if response.Bails[0].Bail.Name != "Test Bail" {
		t.Errorf("Expected bail name 'Test Bail', got '%s'", response.Bails[0].Bail.Name)
	}

	if response.Bails[0].LastEvent == nil {
		t.Error("Expected last event to be present")
	}
}

func TestListBails_AggregatesLatestEventsInOneCall(t *testing.T) {
	userID := uuid.New()
	bailA := uuid.New()
	bailB := uuid.New()
	bailC := uuid.New()

	def := testBailDefinition()
	def.Conditions = simpleFormCondition("test-form")
	defJSON, _ := json.Marshal(def)

	bailAID := bailA
	bailBID := bailB
	bailCID := bailC

	now := time.Now()
	bails := []*db.Bail{
		{ID: bailAID, UserID: userID, Name: "A", Definition: defJSON, DestinationForm: "exit-form", CreatedAt: now, UpdatedAt: now},
		{ID: bailBID, UserID: userID, Name: "B", Definition: defJSON, DestinationForm: "exit-form", CreatedAt: now, UpdatedAt: now},
		{ID: bailCID, UserID: userID, Name: "C", Definition: defJSON, DestinationForm: "exit-form", CreatedAt: now, UpdatedAt: now},
	}

	eventAOld := uuid.New()
	eventANew := uuid.New()
	eventBOld := uuid.New()
	eventBNew := uuid.New()

	events := []*db.BailEvent{
		// Bail A: older then newer.
		{ID: eventAOld, BailID: &bailAID, UserID: userID, BailName: "A", EventType: "execution", Timestamp: now.Add(-2 * time.Hour), UsersMatched: 1, UsersBailed: 1, DefinitionSnapshot: defJSON},
		{ID: eventANew, BailID: &bailAID, UserID: userID, BailName: "A", EventType: "execution", Timestamp: now.Add(-1 * time.Hour), UsersMatched: 2, UsersBailed: 2, DefinitionSnapshot: defJSON},
		// Bail B: newer then older (latest must be picked regardless of insert order).
		{ID: eventBNew, BailID: &bailBID, UserID: userID, BailName: "B", EventType: "execution", Timestamp: now, UsersMatched: 9, UsersBailed: 9, DefinitionSnapshot: defJSON},
		{ID: eventBOld, BailID: &bailBID, UserID: userID, BailName: "B", EventType: "execution", Timestamp: now.Add(-3 * time.Hour), UsersMatched: 3, UsersBailed: 3, DefinitionSnapshot: defJSON},
		// Bail C: no events -- should still appear with LastEvent == nil.
	}

	// Force the new code path by sabotaging the per-bail helper. If ListBails ever
	// regresses to GetEventsByBailID-per-bail, this test will fail unchanged.
	mock := &mockDB{
		bails:  bails,
		events: events,
		latestSummariesFunc: func(ctx context.Context, ids []uuid.UUID) (map[uuid.UUID]*db.BailEventSummary, error) {
			if len(ids) == 1 {
				return nil, fmt.Errorf("GetLatestEventSummariesByBailIDs called per-bail (only %d id)", len(ids))
			}
			return nil, nil
		},
	}
	server := New(mock)

	req := httptest.NewRequest(http.MethodGet, "/users/"+userID.String()+"/bails", nil)
	rec := httptest.NewRecorder()
	c := server.echo.NewContext(req, rec)
	c.SetPath("/users/:userId/bails")
	c.SetParamNames("userId")
	c.SetParamValues(userID.String())

	if err := server.ListBails(c); err != nil {
		t.Fatalf("ListBails failed: %v", err)
	}

	if rec.Code != http.StatusOK {
		t.Fatalf("Expected status 200, got %d (body=%s)", rec.Code, rec.Body.String())
	}

	if mock.latestSummariesCallCount != 1 {
		t.Errorf("Expected exactly 1 call to GetLatestEventSummariesByBailIDs, got %d", mock.latestSummariesCallCount)
	}

	expectedIDs := map[uuid.UUID]bool{bailA: false, bailB: false, bailC: false}
	for _, id := range mock.latestSummariesLastCalled {
		if _, ok := expectedIDs[id]; !ok {
			t.Errorf("Unexpected bail id passed to GetLatestEventSummariesByBailIDs: %s", id)
		}
		expectedIDs[id] = true
	}
	for id, seen := range expectedIDs {
		if !seen {
			t.Errorf("Expected bail id %s to be passed to GetLatestEventSummariesByBailIDs", id)
		}
	}

	// Now drop the sabotage and assert the response shape picks "newest per bail"
	// and leaves bail C with a nil LastEvent.
	mock.latestSummariesFunc = nil
	req2 := httptest.NewRequest(http.MethodGet, "/users/"+userID.String()+"/bails", nil)
	rec2 := httptest.NewRecorder()
	c2 := server.echo.NewContext(req2, rec2)
	c2.SetPath("/users/:userId/bails")
	c2.SetParamNames("userId")
	c2.SetParamValues(userID.String())
	if err := server.ListBails(c2); err != nil {
		t.Fatalf("ListBails second call failed: %v", err)
	}
	var resp BailsListResponse
	if err := json.Unmarshal(rec2.Body.Bytes(), &resp); err != nil {
		t.Fatalf("Failed to parse response: %v", err)
	}
	if len(resp.Bails) != 3 {
		t.Fatalf("Expected 3 bail responses, got %d", len(resp.Bails))
	}
	for _, br := range resp.Bails {
		switch br.Bail.ID {
		case bailA:
			if br.LastEvent == nil || br.LastEvent.ID != eventANew {
				t.Errorf("Bail A: expected most recent event %s, got %v", eventANew, br.LastEvent)
			}
		case bailB:
			if br.LastEvent == nil || br.LastEvent.ID != eventBNew {
				t.Errorf("Bail B: expected most recent event %s, got %v", eventBNew, br.LastEvent)
			}
		case bailC:
			if br.LastEvent != nil {
				t.Errorf("Bail C: expected nil LastEvent, got %v", br.LastEvent)
			}
		}
	}
}

func TestCreateBail_Success(t *testing.T) {
	userID := uuid.New()
	mock := &mockDB{
		bails: []*db.Bail{},
	}

	server := New(mock)

	def := testBailDefinition()
	def.Conditions = simpleFormCondition("test-form")

	reqBody := CreateBailRequest{
		Name:        "New Bail",
		Description: "Test description",
		Definition:  def,
	}
	reqJSON, _ := json.Marshal(reqBody)

	req := httptest.NewRequest(http.MethodPost, "/users/"+userID.String()+"/bails", strings.NewReader(string(reqJSON)))
	req.Header.Set(echo.HeaderContentType, echo.MIMEApplicationJSON)
	rec := httptest.NewRecorder()
	c := server.echo.NewContext(req, rec)
	c.SetPath("/users/:userId/bails")
	c.SetParamNames("userId")
	c.SetParamValues(userID.String())

	if err := server.CreateBail(c); err != nil {
		t.Fatalf("CreateBail failed: %v", err)
	}

	if rec.Code != http.StatusCreated {
		t.Errorf("Expected status 201, got %d", rec.Code)
	}

	var response BailResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatalf("Failed to parse response: %v", err)
	}

	if response.Bail.Name != "New Bail" {
		t.Errorf("Expected bail name 'New Bail', got '%s'", response.Bail.Name)
	}

	if response.Bail.UserID != userID {
		t.Errorf("Expected user ID %s, got %s", userID, response.Bail.UserID)
	}

	if len(mock.bails) != 1 {
		t.Errorf("Expected 1 bail in mock, got %d", len(mock.bails))
	}
}

func TestCreateBail_InvalidDefinition(t *testing.T) {
	userID := uuid.New()
	mock := &mockDB{
		bails: []*db.Bail{},
	}

	server := New(mock)

	def := types.BailDefinition{
		Conditions: simpleFormCondition("test-form"),
		Execution: types.Execution{
			Timing: "immediate",
		},
		Action: types.Action{
			DestinationForm: "",
		},
	}

	reqBody := CreateBailRequest{
		Name:       "Invalid Bail",
		Definition: def,
	}
	reqJSON, _ := json.Marshal(reqBody)

	req := httptest.NewRequest(http.MethodPost, "/users/"+userID.String()+"/bails", strings.NewReader(string(reqJSON)))
	req.Header.Set(echo.HeaderContentType, echo.MIMEApplicationJSON)
	rec := httptest.NewRecorder()
	c := server.echo.NewContext(req, rec)
	c.SetPath("/users/:userId/bails")
	c.SetParamNames("userId")
	c.SetParamValues(userID.String())

	if err := server.CreateBail(c); err != nil {
		t.Fatalf("CreateBail failed: %v", err)
	}

	if rec.Code != http.StatusBadRequest {
		t.Errorf("Expected status 400, got %d", rec.Code)
	}

	var response ErrorResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatalf("Failed to parse response: %v", err)
	}

	if response.Error != "invalid_definition" {
		t.Errorf("Expected error 'invalid_definition', got '%s'", response.Error)
	}

	if len(mock.bails) != 0 {
		t.Errorf("Expected 0 bails in mock, got %d", len(mock.bails))
	}
}

func TestUpdateBail(t *testing.T) {
	userID := uuid.New()
	bailID := uuid.New()

	def := testBailDefinition()
	def.Conditions = simpleFormCondition("test-form")
	defJSON, _ := json.Marshal(def)

	mock := &mockDB{
		bails: []*db.Bail{
			{
				ID:              bailID,
				UserID:          userID,
				Name:            "Original Name",
				Description:     "Original description",
				Enabled:         true,
				Definition:      defJSON,
				DestinationForm: "exit-form",
				CreatedAt:       time.Now(),
				UpdatedAt:       time.Now(),
			},
		},
	}

	server := New(mock)

	newName := "Updated Name"
	newEnabled := false
	reqBody := UpdateBailRequest{
		Name:    &newName,
		Enabled: &newEnabled,
	}
	reqJSON, _ := json.Marshal(reqBody)

	req := httptest.NewRequest(http.MethodPut, "/users/"+userID.String()+"/bails/"+bailID.String(), strings.NewReader(string(reqJSON)))
	req.Header.Set(echo.HeaderContentType, echo.MIMEApplicationJSON)
	rec := httptest.NewRecorder()
	c := server.echo.NewContext(req, rec)
	c.SetPath("/users/:userId/bails/:id")
	c.SetParamNames("userId", "id")
	c.SetParamValues(userID.String(), bailID.String())

	if err := server.UpdateBail(c); err != nil {
		t.Fatalf("UpdateBail failed: %v", err)
	}

	if rec.Code != http.StatusOK {
		t.Errorf("Expected status 200, got %d", rec.Code)
	}

	var response BailResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatalf("Failed to parse response: %v", err)
	}

	if response.Bail.Name != "Updated Name" {
		t.Errorf("Expected bail name 'Updated Name', got '%s'", response.Bail.Name)
	}

	if response.Bail.Enabled {
		t.Error("Expected bail to be disabled")
	}

	if mock.bails[0].Name != "Updated Name" {
		t.Errorf("Expected bail name in mock to be 'Updated Name', got '%s'", mock.bails[0].Name)
	}
}

func TestDeleteBail(t *testing.T) {
	userID := uuid.New()
	bailID := uuid.New()

	def := testBailDefinition()
	def.Conditions = simpleFormCondition("test-form")
	defJSON, _ := json.Marshal(def)

	mock := &mockDB{
		bails: []*db.Bail{
			{
				ID:              bailID,
				UserID:          userID,
				Name:            "Test Bail",
				Description:     "Test description",
				Enabled:         true,
				Definition:      defJSON,
				DestinationForm: "exit-form",
				CreatedAt:       time.Now(),
				UpdatedAt:       time.Now(),
			},
		},
	}

	server := New(mock)

	req := httptest.NewRequest(http.MethodDelete, "/users/"+userID.String()+"/bails/"+bailID.String(), nil)
	rec := httptest.NewRecorder()
	c := server.echo.NewContext(req, rec)
	c.SetPath("/users/:userId/bails/:id")
	c.SetParamNames("userId", "id")
	c.SetParamValues(userID.String(), bailID.String())

	if err := server.DeleteBail(c); err != nil {
		t.Fatalf("DeleteBail failed: %v", err)
	}

	if rec.Code != http.StatusNoContent {
		t.Errorf("Expected status 204, got %d", rec.Code)
	}

	if len(mock.bails) != 0 {
		t.Errorf("Expected 0 bails in mock after delete, got %d", len(mock.bails))
	}
}

func TestGetBailEvents(t *testing.T) {
	userID := uuid.New()
	bailID := uuid.New()

	def := testBailDefinition()
	def.Conditions = simpleFormCondition("test-form")
	defJSON, _ := json.Marshal(def)

	mock := &mockDB{
		bails: []*db.Bail{
			{
				ID:              bailID,
				UserID:          userID,
				Name:            "Test Bail",
				Description:     "Test description",
				Enabled:         true,
				Definition:      defJSON,
				DestinationForm: "exit-form",
				CreatedAt:       time.Now(),
				UpdatedAt:       time.Now(),
			},
		},
		events: []*db.BailEvent{
			{
				ID:                 uuid.New(),
				BailID:             &bailID,
				UserID:             userID,
				BailName:           "Test Bail",
				EventType:          "execution",
				Timestamp:          time.Now(),
				UsersMatched:       10,
				UsersBailed:        10,
				DefinitionSnapshot: defJSON,
			},
			{
				ID:                 uuid.New(),
				BailID:             &bailID,
				UserID:             userID,
				BailName:           "Test Bail",
				EventType:          "execution",
				Timestamp:          time.Now().Add(-1 * time.Hour),
				UsersMatched:       5,
				UsersBailed:        5,
				DefinitionSnapshot: defJSON,
			},
		},
	}

	server := New(mock)

	req := httptest.NewRequest(http.MethodGet, "/users/"+userID.String()+"/bails/"+bailID.String()+"/events", nil)
	rec := httptest.NewRecorder()
	c := server.echo.NewContext(req, rec)
	c.SetPath("/users/:userId/bails/:id/events")
	c.SetParamNames("userId", "id")
	c.SetParamValues(userID.String(), bailID.String())

	if err := server.GetBailEvents(c); err != nil {
		t.Fatalf("GetBailEvents failed: %v", err)
	}

	if rec.Code != http.StatusOK {
		t.Errorf("Expected status 200, got %d", rec.Code)
	}

	var response EventsListResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatalf("Failed to parse response: %v", err)
	}

	if len(response.Events) != 2 {
		t.Errorf("Expected 2 events, got %d", len(response.Events))
	}

	if response.Events[0].UsersMatched != 10 {
		t.Errorf("Expected 10 users matched, got %d", response.Events[0].UsersMatched)
	}
}

func TestPreviewBail(t *testing.T) {
	userID := uuid.New()

	mock := &mockDB{
		queryFunc: func(ctx context.Context, sql string, args ...interface{}) ([]map[string]interface{}, error) {
			return []map[string]interface{}{
				{"userid": "user1", "pageid": "page1"},
				{"userid": "user2", "pageid": "page2"},
				{"userid": "user3", "pageid": "page3"},
			}, nil
		},
	}

	server := New(mock)

	def := testBailDefinition()
	def.Conditions = simpleFormCondition("test-form")

	reqBody := PreviewRequest{
		Definition: def,
	}
	reqJSON, _ := json.Marshal(reqBody)

	req := httptest.NewRequest(http.MethodPost, "/users/"+userID.String()+"/bails/preview", strings.NewReader(string(reqJSON)))
	req.Header.Set(echo.HeaderContentType, echo.MIMEApplicationJSON)
	rec := httptest.NewRecorder()
	c := server.echo.NewContext(req, rec)
	c.SetPath("/users/:userId/bails/preview")
	c.SetParamNames("userId")
	c.SetParamValues(userID.String())

	if err := server.PreviewBail(c); err != nil {
		t.Fatalf("PreviewBail failed: %v", err)
	}

	if rec.Code != http.StatusOK {
		t.Errorf("Expected status 200, got %d", rec.Code)
	}

	var response PreviewResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatalf("Failed to parse response: %v", err)
	}

	if response.Count != 3 {
		t.Errorf("Expected count 3, got %d", response.Count)
	}

	if len(response.Users) != 3 {
		t.Errorf("Expected 3 users, got %d", len(response.Users))
	}

	if response.Users[0].UserID != "user1" {
		t.Errorf("Expected first user to be 'user1', got '%s'", response.Users[0].UserID)
	}

	if response.SQL == "" {
		t.Errorf("Expected non-empty SQL in preview response")
	}

	if response.Params == nil {
		t.Errorf("Expected non-nil Params slice in preview response")
	}
}

func TestCreateBail_UserListType(t *testing.T) {
	userID := uuid.New()
	mock := &mockDB{
		bails:       []*db.Bail{},
		credentials: ownedCredentials(userID, "page1", "page2"),
	}

	server := New(mock)

	// Create a user_list bail definition with 2 entries
	def := types.BailDefinition{
		Type: "user_list",
		UserList: &types.UserList{
			Users: []types.UserListEntry{
				{
					UserID:    "user1",
					PageID:    "page1",
					Shortcode: "first-form",
				},
				{
					UserID:    "user2",
					PageID:    "page2",
					Shortcode: "second-form",
				},
			},
		},
		Execution: absoluteExecution(),
		Action: types.Action{
			Metadata: map[string]interface{}{"reason": "test"},
		},
	}

	reqBody := CreateBailRequest{
		Name:        "User List Bail",
		Description: "Test user list bail",
		Definition:  def,
	}
	reqJSON, _ := json.Marshal(reqBody)

	req := httptest.NewRequest(http.MethodPost, "/users/"+userID.String()+"/bails", strings.NewReader(string(reqJSON)))
	req.Header.Set(echo.HeaderContentType, echo.MIMEApplicationJSON)
	rec := httptest.NewRecorder()
	c := server.echo.NewContext(req, rec)
	c.SetPath("/users/:userId/bails")
	c.SetParamNames("userId")
	c.SetParamValues(userID.String())

	if err := server.CreateBail(c); err != nil {
		t.Fatalf("CreateBail failed: %v", err)
	}

	if rec.Code != http.StatusCreated {
		t.Errorf("Expected status 201, got %d", rec.Code)
	}

	var response BailResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatalf("Failed to parse response: %v", err)
	}

	if response.Bail.Name != "User List Bail" {
		t.Errorf("Expected bail name 'User List Bail', got '%s'", response.Bail.Name)
	}

	if response.Bail.UserID != userID {
		t.Errorf("Expected user ID %s, got %s", userID, response.Bail.UserID)
	}

	// Verify destination_form is empty for user_list bails (destinations are per-user in the definition)
	if response.Bail.DestinationForm != "" {
		t.Errorf("Expected destination_form '', got '%s'", response.Bail.DestinationForm)
	}

	if len(mock.bails) != 1 {
		t.Errorf("Expected 1 bail in mock, got %d", len(mock.bails))
	}

	// Verify the definition is correctly stored with the user list
	if response.Bail.Definition.Type != "user_list" {
		t.Errorf("Expected bail type 'user_list', got '%s'", response.Bail.Definition.Type)
	}

	if response.Bail.Definition.UserList == nil {
		t.Error("Expected user_list in definition")
	} else if len(response.Bail.Definition.UserList.Users) != 2 {
		t.Errorf("Expected 2 users in user_list, got %d", len(response.Bail.Definition.UserList.Users))
	}
}

func TestPreviewBail_UserListType(t *testing.T) {
	userID := uuid.New()
	mock := &mockDB{
		// No queryFunc set - should not be called for user_list type
		credentials: ownedCredentials(userID, "page1", "page2"),
	}

	server := New(mock)

	// Create a user_list bail preview request with 2 entries
	def := types.BailDefinition{
		Type: "user_list",
		UserList: &types.UserList{
			Users: []types.UserListEntry{
				{
					UserID:    "user1",
					PageID:    "page1",
					Shortcode: "first-form",
				},
				{
					UserID:    "user2",
					PageID:    "page2",
					Shortcode: "second-form",
				},
			},
		},
		Execution: types.Execution{
			Timing: "immediate",
		},
		Action: types.Action{
			Metadata: map[string]interface{}{"reason": "test"},
		},
	}

	reqBody := PreviewRequest{
		Definition: def,
	}
	reqJSON, _ := json.Marshal(reqBody)

	req := httptest.NewRequest(http.MethodPost, "/users/"+userID.String()+"/bails/preview", strings.NewReader(string(reqJSON)))
	req.Header.Set(echo.HeaderContentType, echo.MIMEApplicationJSON)
	rec := httptest.NewRecorder()
	c := server.echo.NewContext(req, rec)
	c.SetPath("/users/:userId/bails/preview")
	c.SetParamNames("userId")
	c.SetParamValues(userID.String())

	if err := server.PreviewBail(c); err != nil {
		t.Fatalf("PreviewBail failed: %v", err)
	}

	if rec.Code != http.StatusOK {
		t.Errorf("Expected status 200, got %d", rec.Code)
	}

	var response PreviewResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatalf("Failed to parse response: %v", err)
	}

	// Verify correct user count
	if response.Count != 2 {
		t.Errorf("Expected count 2, got %d", response.Count)
	}

	// Verify correct number of users in response
	if len(response.Users) != 2 {
		t.Errorf("Expected 2 users, got %d", len(response.Users))
	}

	// Verify correct user IDs and page IDs
	if response.Users[0].UserID != "user1" {
		t.Errorf("Expected first user ID to be 'user1', got '%s'", response.Users[0].UserID)
	}

	if response.Users[0].PageID != "page1" {
		t.Errorf("Expected first page ID to be 'page1', got '%s'", response.Users[0].PageID)
	}

	if response.Users[1].UserID != "user2" {
		t.Errorf("Expected second user ID to be 'user2', got '%s'", response.Users[1].UserID)
	}

	if response.Users[1].PageID != "page2" {
		t.Errorf("Expected second page ID to be 'page2', got '%s'", response.Users[1].PageID)
	}

	// Verify SQL and Params are empty (not used for user_list type)
	if response.SQL != "" {
		t.Errorf("Expected empty SQL for user_list type, got '%s'", response.SQL)
	}

	if response.Params != nil && len(response.Params) > 0 {
		t.Errorf("Expected empty Params for user_list type, got %v", response.Params)
	}
}

// A bail id that does not exist must answer 404 bail_not_found on every
// handler that looks one up. This regressed once: db/bails.go turned
// pgx.ErrNoRows into a plain fmt.Errorf, so the handlers' == pgx.ErrNoRows
// check never matched and a missing bail came back as 500 database_error.
// The mock above returns the same wrapped db.ErrBailNotFound the real db
// layer returns, so this test fails if that mapping breaks again.
func TestHandlers_UnknownBailIsNotFound(t *testing.T) {
	userID := uuid.New()
	missingID := uuid.New()

	cases := []struct {
		name    string
		method  string
		path    string
		body    string
		handler func(*Server, echo.Context) error
	}{
		{"GetBail", http.MethodGet, "/users/:userId/bails/:id", "",
			func(s *Server, c echo.Context) error { return s.GetBail(c) }},
		{"UpdateBail", http.MethodPut, "/users/:userId/bails/:id", `{"name":"renamed"}`,
			func(s *Server, c echo.Context) error { return s.UpdateBail(c) }},
		{"DeleteBail", http.MethodDelete, "/users/:userId/bails/:id", "",
			func(s *Server, c echo.Context) error { return s.DeleteBail(c) }},
		{"GetBailEvents", http.MethodGet, "/users/:userId/bails/:id/events", "",
			func(s *Server, c echo.Context) error { return s.GetBailEvents(c) }},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			server := New(&mockDB{})

			var req *http.Request
			if tc.body == "" {
				req = httptest.NewRequest(tc.method, "/", nil)
			} else {
				req = httptest.NewRequest(tc.method, "/", strings.NewReader(tc.body))
				req.Header.Set(echo.HeaderContentType, echo.MIMEApplicationJSON)
			}

			rec := httptest.NewRecorder()
			c := server.echo.NewContext(req, rec)
			c.SetPath(tc.path)
			c.SetParamNames("userId", "id")
			c.SetParamValues(userID.String(), missingID.String())

			if err := tc.handler(server, c); err != nil {
				t.Fatalf("%s returned an error: %v", tc.name, err)
			}

			if rec.Code != http.StatusNotFound {
				t.Fatalf("Expected status 404, got %d (body: %s)", rec.Code, rec.Body.String())
			}

			var response ErrorResponse
			if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
				t.Fatalf("Failed to parse response: %v", err)
			}
			if response.Error != "bail_not_found" {
				t.Errorf("Expected error bail_not_found, got %q", response.Error)
			}
		})
	}
}

// Every pageid in a user_list must belong to a messaging account the caller has
// connected. Rejecting the list here is the difference between a 400 the
// researcher can act on and a bail that silently reaches fewer people.

// postUserList runs one of the write handlers against a user_list definition and
// returns the recorder.
func postUserList(t *testing.T, server *Server, userID uuid.UUID, def types.BailDefinition, path string, handler func(echo.Context) error) *httptest.ResponseRecorder {
	t.Helper()

	reqJSON, err := json.Marshal(map[string]interface{}{"name": "User List Bail", "definition": def})
	if err != nil {
		t.Fatalf("marshal request: %v", err)
	}

	req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(string(reqJSON)))
	req.Header.Set(echo.HeaderContentType, echo.MIMEApplicationJSON)
	rec := httptest.NewRecorder()
	c := server.echo.NewContext(req, rec)
	c.SetPath(path)
	c.SetParamNames("userId")
	c.SetParamValues(userID.String())

	if err := handler(c); err != nil {
		t.Fatalf("handler returned an error: %v", err)
	}
	return rec
}

func assertInvalidPageIDs(t *testing.T, rec *httptest.ResponseRecorder, wantNamed ...string) {
	t.Helper()

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("Expected status 400, got %d (body: %s)", rec.Code, rec.Body.String())
	}

	var response ErrorResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatalf("Failed to parse response: %v", err)
	}
	if response.Error != "invalid_pageids" {
		t.Errorf("Expected error 'invalid_pageids', got '%s'", response.Error)
	}
	for _, pageid := range wantNamed {
		if !strings.Contains(response.Message, pageid) {
			t.Errorf("Expected the message to name %q, got: %s", pageid, response.Message)
		}
	}
}

func TestCreateBail_UserList_RejectsPageIDWithNoCredential(t *testing.T) {
	userID := uuid.New()
	mock := &mockDB{credentials: ownedCredentials(userID, "page_good")}
	server := New(mock)

	rec := postUserList(t, server, userID, userListDefinition("page_good", "page_bad"),
		"/users/:userId/bails", server.CreateBail)

	assertInvalidPageIDs(t, rec, "page_bad")
	if len(mock.bails) != 0 {
		t.Errorf("Expected the bail not to be created, got %d", len(mock.bails))
	}
}

func TestCreateBail_UserList_RejectsPageIDOwnedByAnotherUser(t *testing.T) {
	userID := uuid.New()
	stranger := uuid.New()
	mock := &mockDB{credentials: ownedCredentials(stranger, "page_theirs")}
	server := New(mock)

	rec := postUserList(t, server, userID, userListDefinition("page_theirs"),
		"/users/:userId/bails", server.CreateBail)

	assertInvalidPageIDs(t, rec, "page_theirs")
	if len(mock.bails) != 0 {
		t.Errorf("Expected the bail not to be created, got %d", len(mock.bails))
	}
}

func TestCreateBail_UserList_NamesEveryOffendingPageID(t *testing.T) {
	userID := uuid.New()
	stranger := uuid.New()
	mock := &mockDB{credentials: ownedCredentials(userID, "page_good")}
	mock.credentials["page_theirs"] = platform.Credential{
		PageID: "page_theirs", Entity: platform.EntityFacebookPage, OwnerID: stranger,
	}
	server := New(mock)

	def := userListDefinition("page_zzz", "page_good", "page_theirs", "page_aaa")
	rec := postUserList(t, server, userID, def, "/users/:userId/bails", server.CreateBail)

	assertInvalidPageIDs(t, rec, "page_aaa", "page_theirs", "page_zzz")

	var response ErrorResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatalf("Failed to parse response: %v", err)
	}
	if !strings.Contains(response.Message, "page_aaa, page_theirs, page_zzz") {
		t.Errorf("Expected the offending pageids listed in sorted order, got: %s", response.Message)
	}
	if strings.Contains(response.Message, "page_good") {
		t.Errorf("Expected a connected pageid not to be named, got: %s", response.Message)
	}
}

func TestCreateBail_ConditionsBailSkipsAccountValidation(t *testing.T) {
	userID := uuid.New()
	mock := &mockDB{bails: []*db.Bail{}}
	server := New(mock)

	def := testBailDefinition()
	def.Conditions = simpleFormCondition("test-form")

	rec := postUserList(t, server, userID, def, "/users/:userId/bails", server.CreateBail)

	if rec.Code != http.StatusCreated {
		t.Fatalf("Expected status 201, got %d (body: %s)", rec.Code, rec.Body.String())
	}
	if mock.credentialsCallCount != 0 {
		t.Errorf("Conditions bails resolve accounts in the query, so create must not look them up, got %d calls",
			mock.credentialsCallCount)
	}
}

func TestUpdateBail_UserList_RejectsPageIDWithNoCredential(t *testing.T) {
	userID := uuid.New()
	bailID := uuid.New()

	existing := userListDefinition("page_good")
	existingJSON, _ := json.Marshal(existing)

	mock := &mockDB{
		bails: []*db.Bail{{
			ID:         bailID,
			UserID:     userID,
			Name:       "User List Bail",
			Enabled:    true,
			Definition: existingJSON,
		}},
		credentials: ownedCredentials(userID, "page_good"),
	}
	server := New(mock)

	def := userListDefinition("page_good", "page_bad")
	reqJSON, _ := json.Marshal(map[string]interface{}{"definition": def})

	req := httptest.NewRequest(http.MethodPut, "/users/"+userID.String()+"/bails/"+bailID.String(),
		strings.NewReader(string(reqJSON)))
	req.Header.Set(echo.HeaderContentType, echo.MIMEApplicationJSON)
	rec := httptest.NewRecorder()
	c := server.echo.NewContext(req, rec)
	c.SetPath("/users/:userId/bails/:id")
	c.SetParamNames("userId", "id")
	c.SetParamValues(userID.String(), bailID.String())

	if err := server.UpdateBail(c); err != nil {
		t.Fatalf("UpdateBail returned an error: %v", err)
	}

	assertInvalidPageIDs(t, rec, "page_bad")

	var stored types.BailDefinition
	if err := json.Unmarshal(mock.bails[0].Definition, &stored); err != nil {
		t.Fatalf("stored definition is not valid JSON: %v", err)
	}
	if len(stored.UserList.Users) != 1 {
		t.Errorf("Expected the stored definition to be untouched, got %d users", len(stored.UserList.Users))
	}
}

func TestPreviewBail_UserList_RejectsPageIDWithNoCredential(t *testing.T) {
	userID := uuid.New()
	mock := &mockDB{credentials: ownedCredentials(userID, "page_good")}
	server := New(mock)

	rec := postUserList(t, server, userID, userListDefinition("page_good", "page_bad"),
		"/users/:userId/bails/preview", server.PreviewBail)

	assertInvalidPageIDs(t, rec, "page_bad")
}

func scheduledExecution() types.Execution {
	timeOfDay, timezone := "09:00", "America/Los_Angeles"
	return types.Execution{Timing: "scheduled", TimeOfDay: &timeOfDay, Timezone: &timezone}
}

func putDefinition(t *testing.T, server *Server, userID, bailID uuid.UUID, body map[string]interface{}) *httptest.ResponseRecorder {
	t.Helper()
	reqJSON, _ := json.Marshal(body)
	req := httptest.NewRequest(http.MethodPut, "/users/"+userID.String()+"/bails/"+bailID.String(),
		strings.NewReader(string(reqJSON)))
	req.Header.Set(echo.HeaderContentType, echo.MIMEApplicationJSON)
	rec := httptest.NewRecorder()
	c := server.echo.NewContext(req, rec)
	c.SetPath("/users/:userId/bails/:id")
	c.SetParamNames("userId", "id")
	c.SetParamValues(userID.String(), bailID.String())
	if err := server.UpdateBail(c); err != nil {
		t.Fatalf("UpdateBail returned an error: %v", err)
	}
	return rec
}

func TestCreateBail_UserList_RecurringWithoutConditionsIsRefused(t *testing.T) {
	for _, exec := range []types.Execution{scheduledExecution(), {Timing: "immediate"}} {
		userID := uuid.New()
		created := false
		mock := &mockDB{
			credentials: ownedCredentials(userID, "page1"),
			createFunc:  func(ctx context.Context, b *db.Bail) error { created = true; return nil },
		}
		def := userListDefinition("page1")
		def.Execution = exec

		rec := postUserList(t, New(mock), userID, def, "/users/"+userID.String()+"/bails", New(mock).CreateBail)

		if rec.Code != http.StatusBadRequest {
			t.Fatalf("%s: expected 400, got %d (%s)", exec.Timing, rec.Code, rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), "needs conditions") {
			t.Errorf("%s: expected the error to say why, got %s", exec.Timing, rec.Body.String())
		}
		if created {
			t.Errorf("%s: bail was created despite the refusal", exec.Timing)
		}
	}
}

func TestCreateBail_UserList_ScheduledWithConditionsIsAccepted(t *testing.T) {
	userID := uuid.New()
	mock := &mockDB{credentials: ownedCredentials(userID, "page1")}
	server := New(mock)
	def := userListDefinition("page1")
	def.Execution = scheduledExecution()
	def.Conditions = simpleFormCondition("source")

	rec := postUserList(t, server, userID, def, "/users/"+userID.String()+"/bails", server.CreateBail)

	if rec.Code != http.StatusCreated {
		t.Fatalf("expected 201, got %d (%s)", rec.Code, rec.Body.String())
	}
	var stored types.BailDefinition
	if err := json.Unmarshal(mock.bails[0].Definition, &stored); err != nil {
		t.Fatalf("stored definition: %v", err)
	}
	if stored.Conditions == nil {
		t.Error("conditions were not stored")
	}
}

func TestCreateBail_UserList_InvalidConditionsAreRefused(t *testing.T) {
	userID := uuid.New()
	server := New(&mockDB{credentials: ownedCredentials(userID, "page1")})
	def := userListDefinition("page1")
	def.Conditions = &types.Condition{}
	notElapsed := `{"op": "not", "vars": [{"type": "elapsed_time", "duration": "1 month",
		"since": {"event": "response", "details": {"form": "f", "question_ref": "q"}}}]}`
	if err := json.Unmarshal([]byte(notElapsed), def.Conditions); err != nil {
		t.Fatal(err)
	}

	rec := postUserList(t, server, userID, def, "/users/"+userID.String()+"/bails", server.CreateBail)

	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "invalid conditions") {
		t.Fatalf("expected 400 invalid conditions, got %d (%s)", rec.Code, rec.Body.String())
	}
}

func TestUpdateBail_UserList_StrippingConditionsFromScheduledIsRefused(t *testing.T) {
	userID, bailID := uuid.New(), uuid.New()
	existing := userListDefinition("page1")
	existing.Execution = scheduledExecution()
	existing.Conditions = simpleFormCondition("source")
	existingJSON, _ := json.Marshal(existing)
	mock := &mockDB{
		bails:       []*db.Bail{{ID: bailID, UserID: userID, Name: "list", Enabled: true, Definition: existingJSON}},
		credentials: ownedCredentials(userID, "page1"),
	}
	server := New(mock)

	stripped := existing
	stripped.Conditions = nil
	rec := putDefinition(t, server, userID, bailID, map[string]interface{}{"definition": stripped})

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400, got %d (%s)", rec.Code, rec.Body.String())
	}
	if string(mock.bails[0].Definition) != string(existingJSON) {
		t.Error("stored definition changed despite the refusal")
	}
}

// The dashboard's enable toggle sends only {enabled}; it must keep working on
// any stored bail, including one saved before the recurring guard existed.
func TestUpdateBail_EnabledOnlyBypassesRecurringGuard(t *testing.T) {
	userID, bailID := uuid.New(), uuid.New()
	legacy := userListDefinition("page1")
	legacy.Execution = types.Execution{Timing: "immediate"}
	legacyJSON, _ := json.Marshal(legacy)
	mock := &mockDB{
		bails: []*db.Bail{{ID: bailID, UserID: userID, Name: "list", Enabled: true, Definition: legacyJSON}},
	}

	rec := putDefinition(t, New(mock), userID, bailID, map[string]interface{}{"enabled": false})

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d (%s)", rec.Code, rec.Body.String())
	}
	if mock.bails[0].Enabled {
		t.Error("expected the bail to be disabled")
	}
}

func TestPreviewBail_UserListWithConditions_ReturnsCurrentMatches(t *testing.T) {
	userID := uuid.New()
	var gotSQL string
	var gotArgs []interface{}
	mock := &mockDB{
		credentials: ownedCredentials(userID, "page1", "page2"),
		queryFunc: func(ctx context.Context, sql string, args ...interface{}) ([]map[string]interface{}, error) {
			gotSQL, gotArgs = sql, args
			return []map[string]interface{}{{"userid": "user2", "pageid": "page2", "platform": "messenger"}}, nil
		},
	}
	server := New(mock)
	def := userListDefinition("page1", "page2")
	def.Execution = scheduledExecution()
	def.Conditions = simpleFormCondition("source")

	rec := postUserList(t, server, userID, def, "/users/"+userID.String()+"/bails/preview", server.PreviewBail)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d (%s)", rec.Code, rec.Body.String())
	}
	if !strings.Contains(gotSQL, "unnest(") {
		t.Errorf("expected the preview query to be restricted to the list, got:\n%s", gotSQL)
	}
	if ids, ok := gotArgs[2].([]string); !ok || strings.Join(ids, ",") != "user1,user2" {
		t.Errorf("expected listed userids as $3, got %v", gotArgs)
	}

	var response PreviewResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatalf("parse response: %v", err)
	}
	if response.Count != 1 || len(response.Users) != 1 || response.Users[0].UserID != "user2" {
		t.Errorf("expected only user2 to match, got %+v", response)
	}
	if response.SQL == "" || len(response.Params) == 0 {
		t.Error("expected the preview to carry its SQL and params")
	}
}
