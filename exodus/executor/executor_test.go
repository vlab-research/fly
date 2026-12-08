package executor

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/vlab-research/exodus/db"
	"github.com/vlab-research/exodus/platform"
	"github.com/vlab-research/exodus/sender"
	"github.com/vlab-research/exodus/types"
)

// Mock implementations for testing

type mockBailStore struct {
	bails            []*db.Bail
	lastExecution    *time.Time
	credentials      map[string]platform.Credential
	credentialsError error
	getBailsError    error
	getLastExecError error
	recordEventError error
	startRunError    error
	finishRunError   error
	// recordAttemptsFailures is how many RecordAttempts calls fail before
	// they start succeeding; -1 fails every call.
	recordAttemptsFailures int
	// recordAttemptsHook, when set, decides each RecordAttempts call instead:
	// call counts from 1, and a non-nil error fails the call.
	recordAttemptsHook func(ctx context.Context, call int) error

	// RecordAttempts can be called from the batcher's ticker goroutine.
	mu sync.Mutex
	// recordedEvents holds error events and run rows alike, in write order;
	// FinishRun updates a run row in place.
	recordedEvents     []*db.BailEvent
	attempts           []db.Attempt
	recordAttemptCalls int
	ops                []string
}

func (m *mockBailStore) GetEnabledBails(ctx context.Context) ([]*db.Bail, error) {
	if m.getBailsError != nil {
		return nil, m.getBailsError
	}
	return m.bails, nil
}

func (m *mockBailStore) GetLastSuccessfulExecution(ctx context.Context, bailID uuid.UUID) (*time.Time, error) {
	if m.getLastExecError != nil {
		return nil, m.getLastExecError
	}
	return m.lastExecution, nil
}

func (m *mockBailStore) RecordEvent(ctx context.Context, event *db.BailEvent) error {
	if m.recordEventError != nil {
		return m.recordEventError
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.ops = append(m.ops, "event:"+event.EventType)
	m.recordedEvents = append(m.recordedEvents, event)
	return nil
}

func (m *mockBailStore) StartRun(ctx context.Context, event *db.BailEvent, finished bool) error {
	if m.startRunError != nil {
		return m.startRunError
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	event.ID = uuid.New()
	event.Timestamp = time.Now()
	if finished {
		t := event.Timestamp
		event.FinishedAt = &t
	}
	m.ops = append(m.ops, "start")
	m.recordedEvents = append(m.recordedEvents, event)
	return nil
}

func (m *mockBailStore) RecordAttempts(ctx context.Context, runID uuid.UUID, attempts []db.Attempt) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	m.mu.Lock()
	m.recordAttemptCalls++
	call := m.recordAttemptCalls
	m.mu.Unlock()
	if m.recordAttemptsHook != nil {
		if err := m.recordAttemptsHook(ctx, call); err != nil {
			return err
		}
	} else if m.recordAttemptsFailures < 0 || call <= m.recordAttemptsFailures {
		return errors.New("database unavailable")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.runByID(runID) == nil {
		return fmt.Errorf("no run %s", runID)
	}
	m.ops = append(m.ops, fmt.Sprintf("attempts:%d", len(attempts)))
	m.attempts = append(m.attempts, attempts...)
	return nil
}

func (m *mockBailStore) FinishRun(ctx context.Context, runID uuid.UUID, usersBailed int) error {
	if m.finishRunError != nil {
		return m.finishRunError
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	run := m.runByID(runID)
	if run == nil {
		return fmt.Errorf("no run %s", runID)
	}
	now := time.Now()
	run.FinishedAt = &now
	run.UsersBailed = usersBailed
	m.ops = append(m.ops, "finish")
	return nil
}

func (m *mockBailStore) runByID(id uuid.UUID) *db.BailEvent {
	for _, ev := range m.recordedEvents {
		if ev.ID == id {
			return ev
		}
	}
	return nil
}

func (m *mockBailStore) attemptCalls() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.recordAttemptCalls
}

func (m *mockBailStore) savedAttempts() []db.Attempt {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]db.Attempt(nil), m.attempts...)
}

func (m *mockBailStore) GetMessagingCredentials(ctx context.Context, pageids []string) (map[string]platform.Credential, error) {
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

type mockQueryExecutor struct {
	results    []map[string]interface{}
	queryError error
	queries    []string
	lastArgs   []interface{}
}

func (m *mockQueryExecutor) Query(ctx context.Context, sql string, args ...interface{}) ([]map[string]interface{}, error) {
	m.queries = append(m.queries, sql)
	m.lastArgs = args
	if m.queryError != nil {
		return nil, m.queryError
	}
	return m.results, nil
}

type mockBailSender struct {
	sentBailouts []sender.UserTarget
	failUsers    map[string]bool // userids whose send fails
	afterSend    func(i int)     // called after the i'th attempt is reported
}

func (m *mockBailSender) SendBailouts(ctx context.Context, users []sender.UserTarget, metadata map[string]interface{}, onAttempt func(sender.Attempt) error) error {
	for i, u := range users {
		if err := ctx.Err(); err != nil {
			return err
		}
		m.sentBailouts = append(m.sentBailouts, u)
		var sendErr error
		if m.failUsers[u.UserID] {
			sendErr = errors.New("botserver returned non-200 status: 500")
		}
		if err := onAttempt(sender.Attempt{UserID: u.UserID, PageID: u.PageID, AttemptedAt: time.Now(), Err: sendErr}); err != nil {
			return err
		}
		if m.afterSend != nil {
			m.afterSend(i)
		}
	}
	return nil
}

// Helper functions

func createTestBail(id uuid.UUID, name string, timing string, timeOfDay, timezone, datetime *string) *db.Bail {
	userID := uuid.New()

	def := map[string]interface{}{
		"conditions": map[string]interface{}{
			"type":  "form",
			"value": "test_form",
		},
		"execution": map[string]interface{}{
			"timing": timing,
		},
		"action": map[string]interface{}{
			"destination_form": "bailout_form",
		},
	}

	if timeOfDay != nil {
		def["execution"].(map[string]interface{})["time_of_day"] = *timeOfDay
	}
	if timezone != nil {
		def["execution"].(map[string]interface{})["timezone"] = *timezone
	}
	if datetime != nil {
		def["execution"].(map[string]interface{})["datetime"] = *datetime
	}

	defJSON, _ := json.Marshal(def)

	return &db.Bail{
		ID:              id,
		UserID:          userID,
		Name:            name,
		Description:     "Test bail",
		Enabled:         true,
		Definition:      defJSON,
		DestinationForm: "bailout_form",
		CreatedAt:       time.Now(),
		UpdatedAt:       time.Now(),
	}
}

// createTestUserListBail creates a user_list type bail owned by userID, the
// identity whose connected accounts the listed pageids are resolved against.
func createTestUserListBail(id uuid.UUID, userID uuid.UUID, name string, users []map[string]interface{}, timing string) *db.Bail {
	def := map[string]interface{}{
		"type": "user_list",
		"user_list": map[string]interface{}{
			"users": users,
		},
		"execution": map[string]interface{}{
			"timing": timing,
		},
		"action": map[string]interface{}{
			"destination_form": "bailout_form",
		},
	}

	defJSON, _ := json.Marshal(def)

	return &db.Bail{
		ID:              id,
		UserID:          userID,
		Name:            name,
		Description:     "Test user_list bail",
		Enabled:         true,
		Definition:      defJSON,
		DestinationForm: "",
		CreatedAt:       time.Now(),
		UpdatedAt:       time.Now(),
	}
}

// ownedCredentials connects each pageid to owner under the given entity.
func ownedCredentials(owner uuid.UUID, entity string, pageids ...string) map[string]platform.Credential {
	creds := make(map[string]platform.Credential, len(pageids))
	for _, pageid := range pageids {
		creds[pageid] = platform.Credential{PageID: pageid, Entity: entity, OwnerID: owner}
	}
	return creds
}

// executionResults decodes the execution_results of the single recorded event.
func executionResults(t *testing.T, event *db.BailEvent) map[string]interface{} {
	t.Helper()
	if event.ExecutionResults == nil {
		t.Fatal("expected execution_results to be recorded, got nil")
	}
	var results map[string]interface{}
	if err := json.Unmarshal(*event.ExecutionResults, &results); err != nil {
		t.Fatalf("execution_results is not valid JSON: %v", err)
	}
	return results
}

// Tests

func TestExecutor_Run_NoEnabledBails(t *testing.T) {
	store := &mockBailStore{
		bails: []*db.Bail{},
	}
	query := &mockQueryExecutor{}
	sender := &mockBailSender{}

	executor := New(store, query, sender, 100)

	err := executor.Run(context.Background())
	if err != nil {
		t.Errorf("Expected no error, got: %v", err)
	}

	if len(sender.sentBailouts) != 0 {
		t.Errorf("Expected no bailouts sent, got %d", len(sender.sentBailouts))
	}
}

func TestExecutor_Run_SkipsNotReady(t *testing.T) {
	bailID := uuid.New()

	// Create a scheduled bail that shouldn't execute now
	timeOfDay := "03:00"
	timezone := "UTC"
	bail := createTestBail(bailID, "scheduled_bail", "scheduled", &timeOfDay, &timezone, nil)

	// Set last execution to 1 hour ago (within 24 hours)
	lastExec := time.Now().Add(-1 * time.Hour)

	store := &mockBailStore{
		bails:         []*db.Bail{bail},
		lastExecution: &lastExec,
	}
	query := &mockQueryExecutor{
		results: []map[string]interface{}{
			{"userid": "user1", "pageid": "page1", "platform": "messenger"},
		},
	}
	sender := &mockBailSender{}

	executor := New(store, query, sender, 100)

	err := executor.Run(context.Background())
	if err != nil {
		t.Errorf("Expected no error, got: %v", err)
	}

	// Should not have sent any bailouts because timing not met
	if len(sender.sentBailouts) != 0 {
		t.Errorf("Expected no bailouts sent (timing not met), got %d", len(sender.sentBailouts))
	}

	// Should not have recorded any events
	if len(store.recordedEvents) != 0 {
		t.Errorf("Expected no events recorded (bail skipped), got %d", len(store.recordedEvents))
	}
}

func TestExecutor_Run_ExecutesBail(t *testing.T) {
	bailID := uuid.New()

	// Create an immediate bail (always executes)
	bail := createTestBail(bailID, "immediate_bail", "immediate", nil, nil, nil)

	store := &mockBailStore{
		bails:         []*db.Bail{bail},
		lastExecution: nil, // No prior execution
	}
	query := &mockQueryExecutor{
		results: []map[string]interface{}{
			{"userid": "user1", "pageid": "page1", "platform": "messenger"},
			{"userid": "user2", "pageid": "page2", "platform": "messenger"},
		},
	}
	sender := &mockBailSender{}

	executor := New(store, query, sender, 100)

	err := executor.Run(context.Background())
	if err != nil {
		t.Errorf("Expected no error, got: %v", err)
	}

	// Should have sent bailouts for both users
	if len(sender.sentBailouts) != 2 {
		t.Errorf("Expected 2 bailouts sent, got %d", len(sender.sentBailouts))
	}

	// Should have recorded a success event
	if len(store.recordedEvents) != 1 {
		t.Fatalf("Expected 1 event recorded, got %d", len(store.recordedEvents))
	}

	event := store.recordedEvents[0]
	if event.EventType != "execution" {
		t.Errorf("Expected event type 'execution', got '%s'", event.EventType)
	}
	if event.UsersMatched != 2 {
		t.Errorf("Expected 2 users matched, got %d", event.UsersMatched)
	}
	if event.UsersBailed != 2 {
		t.Errorf("Expected 2 users bailed, got %d", event.UsersBailed)
	}
	if event.FinishedAt == nil {
		t.Error("Expected the run to be finished")
	}
	if event.ExecutionResults != nil {
		t.Errorf("Expected no execution_results when nothing was skipped, got %s", *event.ExecutionResults)
	}
}

func TestExecutor_Run_ContinuesOnBailError(t *testing.T) {
	bailID1 := uuid.New()
	bailID2 := uuid.New()

	// First bail will fail (invalid definition)
	badDef := []byte(`{"invalid": "json"}`)
	badBail := &db.Bail{
		ID:              bailID1,
		UserID:          uuid.New(),
		Name:            "bad_bail",
		Description:     "This will fail",
		Enabled:         true,
		Definition:      badDef,
		DestinationForm: "bailout_form",
		CreatedAt:       time.Now(),
		UpdatedAt:       time.Now(),
	}

	// Second bail is good
	goodBail := createTestBail(bailID2, "good_bail", "immediate", nil, nil, nil)

	store := &mockBailStore{
		bails:         []*db.Bail{badBail, goodBail},
		lastExecution: nil,
	}
	query := &mockQueryExecutor{
		results: []map[string]interface{}{
			{"userid": "user1", "pageid": "page1", "platform": "messenger"},
		},
	}
	sender := &mockBailSender{}

	executor := New(store, query, sender, 100)

	err := executor.Run(context.Background())
	if err != nil {
		t.Errorf("Expected no error (should continue despite bad bail), got: %v", err)
	}

	// Should have sent bailouts for the good bail
	if len(sender.sentBailouts) != 1 {
		t.Errorf("Expected 1 bailout sent (from good bail), got %d", len(sender.sentBailouts))
	}

	// Should have recorded 2 events: 1 error for bad bail, 1 success for good bail
	if len(store.recordedEvents) != 2 {
		t.Fatalf("Expected 2 events recorded, got %d", len(store.recordedEvents))
	}

	// First event should be error with nil ExecutionResults
	if store.recordedEvents[0].EventType != "error" {
		t.Errorf("Expected first event to be 'error', got '%s'", store.recordedEvents[0].EventType)
	}
	if store.recordedEvents[0].ExecutionResults != nil {
		t.Error("Expected ExecutionResults to be nil for error event")
	}

	// Second event should be a finished run
	if store.recordedEvents[1].EventType != "execution" {
		t.Errorf("Expected second event to be 'execution', got '%s'", store.recordedEvents[1].EventType)
	}
	if store.recordedEvents[1].FinishedAt == nil {
		t.Error("Expected the good bail's run to be finished")
	}
}

func TestExecutor_ProcessBail_PanicRecovery(t *testing.T) {
	bailID := uuid.New()
	bail := createTestBail(bailID, "panic_bail", "immediate", nil, nil, nil)

	store := &mockBailStore{
		bails:         []*db.Bail{bail},
		lastExecution: nil,
	}

	// Query executor that panics
	query := &mockQueryExecutor{
		queryError: nil,
	}

	sender := &mockBailSender{}

	executor := New(store, query, sender, 100)

	// Modify the query to cause a panic when processing results
	// We'll simulate this by having Query return invalid data
	query.results = []map[string]interface{}{
		{"invalid_column": "test"}, // Missing userid and pageid
	}

	err := executor.Run(context.Background())

	// Should not panic, even though processing failed
	if err != nil {
		t.Errorf("Expected no error (panic should be recovered), got: %v", err)
	}

	// No valid users were parsed from results, so no event should be recorded
	if len(store.recordedEvents) != 0 {
		t.Errorf("Expected no events recorded, got %d", len(store.recordedEvents))
	}
}

func TestExecutor_Run_SystemError(t *testing.T) {
	store := &mockBailStore{
		getBailsError: errors.New("database connection failed"),
	}
	query := &mockQueryExecutor{}
	sender := &mockBailSender{}

	executor := New(store, query, sender, 100)

	err := executor.Run(context.Background())

	// System errors should be returned
	if err == nil {
		t.Error("Expected error for system failure, got nil")
	}

	if !errors.Is(err, errors.New("failed to load enabled bails: database connection failed")) &&
		err.Error() != "failed to load enabled bails: database connection failed" {
		t.Errorf("Expected specific error message, got: %v", err)
	}
}

func TestExecutor_Run_QueryError(t *testing.T) {
	bailID := uuid.New()
	bail := createTestBail(bailID, "query_error_bail", "immediate", nil, nil, nil)

	store := &mockBailStore{
		bails:         []*db.Bail{bail},
		lastExecution: nil,
	}
	query := &mockQueryExecutor{
		queryError: errors.New("SQL syntax error"),
	}
	sender := &mockBailSender{}

	executor := New(store, query, sender, 100)

	err := executor.Run(context.Background())

	// Should not return error (bail errors are isolated)
	if err != nil {
		t.Errorf("Expected no error (bail errors isolated), got: %v", err)
	}

	// Should have recorded an error event
	if len(store.recordedEvents) != 1 {
		t.Fatalf("Expected 1 event recorded, got %d", len(store.recordedEvents))
	}

	event := store.recordedEvents[0]
	if event.EventType != "error" {
		t.Errorf("Expected event type 'error', got '%s'", event.EventType)
	}
}

// A failed send is recorded with its error, and the run still goes on to the
// rest and finishes.
func TestExecutor_Run_PartialSendFailure(t *testing.T) {
	bailID := uuid.New()
	bail := createTestBail(bailID, "partial_fail_bail", "immediate", nil, nil, nil)

	store := &mockBailStore{
		bails:         []*db.Bail{bail},
		lastExecution: nil,
	}
	query := &mockQueryExecutor{
		results: []map[string]interface{}{
			{"userid": "user1", "pageid": "page1", "platform": "messenger"},
			{"userid": "user2", "pageid": "page2", "platform": "messenger"},
			{"userid": "user3", "pageid": "page3", "platform": "messenger"},
		},
	}
	sender := &mockBailSender{failUsers: map[string]bool{"user2": true}}

	executor := New(store, query, sender, 100)

	err := executor.Run(context.Background())

	// Should not return system error
	if err != nil {
		t.Errorf("Expected no error (partial failure handled), got: %v", err)
	}

	if len(store.recordedEvents) != 1 {
		t.Fatalf("Expected 1 event recorded, got %d", len(store.recordedEvents))
	}

	event := store.recordedEvents[0]
	if event.EventType != "execution" {
		t.Errorf("Expected event type 'execution', got '%s'", event.EventType)
	}
	if event.UsersMatched != 3 {
		t.Errorf("Expected 3 users matched, got %d", event.UsersMatched)
	}
	if event.UsersBailed != 2 {
		t.Errorf("Expected 2 users bailed (partial success), got %d", event.UsersBailed)
	}
	if event.FinishedAt == nil {
		t.Error("Expected the run to finish despite a failed send")
	}

	attempts := store.savedAttempts()
	if len(attempts) != 3 {
		t.Fatalf("Expected 3 attempt rows, got %d", len(attempts))
	}
	for _, a := range attempts {
		failed := a.Error != nil
		if failed != (a.UserID == "user2") {
			t.Errorf("attempt for %s has error %v; only user2 should have failed", a.UserID, a.Error)
		}
	}
	if e := attempts[1].Error; e == nil || !strings.Contains(*e, "500") {
		t.Errorf("Expected user2's attempt to carry the send error, got %v", e)
	}
}

func TestExecutor_Run_RespectLimit(t *testing.T) {
	bailID := uuid.New()
	bail := createTestBail(bailID, "limited_bail", "immediate", nil, nil, nil)

	store := &mockBailStore{
		bails:         []*db.Bail{bail},
		lastExecution: nil,
	}
	query := &mockQueryExecutor{
		results: []map[string]interface{}{
			{"userid": "user1", "pageid": "page1", "platform": "messenger"},
			{"userid": "user2", "pageid": "page2", "platform": "messenger"},
			{"userid": "user3", "pageid": "page3", "platform": "messenger"},
			{"userid": "user4", "pageid": "page4", "platform": "messenger"},
			{"userid": "user5", "pageid": "page5", "platform": "messenger"},
		},
	}
	sender := &mockBailSender{}

	// Set limit to 3
	executor := New(store, query, sender, 3)

	err := executor.Run(context.Background())
	if err != nil {
		t.Errorf("Expected no error, got: %v", err)
	}

	// Should have sent bailouts for only 3 users (limit)
	if len(sender.sentBailouts) != 3 {
		t.Errorf("Expected 3 bailouts sent (limit), got %d", len(sender.sentBailouts))
	}

	// Should have recorded matched=5, bailed=3
	if len(store.recordedEvents) != 1 {
		t.Fatalf("Expected 1 event recorded, got %d", len(store.recordedEvents))
	}

	event := store.recordedEvents[0]
	if event.UsersMatched != 5 {
		t.Errorf("Expected 5 users matched, got %d", event.UsersMatched)
	}
	if event.UsersBailed != 3 {
		t.Errorf("Expected 3 users bailed (limit), got %d", event.UsersBailed)
	}
	if event.UsersTargeted == nil || *event.UsersTargeted != 3 {
		t.Errorf("Expected 3 users targeted (after the cap), got %v", event.UsersTargeted)
	}
	if attempts := store.savedAttempts(); len(attempts) != 3 {
		t.Errorf("Expected an attempt row for each targeted user only, got %d", len(attempts))
	}
}

func TestExecutor_Run_NoUsersMatched(t *testing.T) {
	bailID := uuid.New()
	bail := createTestBail(bailID, "no_match_bail", "immediate", nil, nil, nil)

	store := &mockBailStore{
		bails:         []*db.Bail{bail},
		lastExecution: nil,
	}
	query := &mockQueryExecutor{
		results: []map[string]interface{}{}, // No users match
	}
	sender := &mockBailSender{}

	executor := New(store, query, sender, 100)

	err := executor.Run(context.Background())
	if err != nil {
		t.Errorf("Expected no error, got: %v", err)
	}

	// Should not have sent any bailouts
	if len(sender.sentBailouts) != 0 {
		t.Errorf("Expected no bailouts sent, got %d", len(sender.sentBailouts))
	}

	// Should not record any event when no users matched
	if len(store.recordedEvents) != 0 {
		t.Fatalf("Expected 0 events recorded, got %d", len(store.recordedEvents))
	}
}

func TestExecutor_Run_ContextCancellation(t *testing.T) {
	bailID := uuid.New()
	bail := createTestBail(bailID, "cancelled_bail", "immediate", nil, nil, nil)

	store := &mockBailStore{
		bails:         []*db.Bail{bail},
		lastExecution: nil,
	}
	query := &mockQueryExecutor{
		results: []map[string]interface{}{
			{"userid": "user1", "pageid": "page1", "platform": "messenger"},
		},
	}
	sender := &mockBailSender{}

	executor := New(store, query, sender, 100)

	// Create a cancelled context
	ctx, cancel := context.WithCancel(context.Background())
	cancel() // Cancel immediately

	err := executor.Run(ctx)

	// Should return context error
	if err == nil {
		t.Error("Expected error for cancelled context, got nil")
	}

	if !errors.Is(err, context.Canceled) {
		t.Errorf("Expected context.Canceled error, got: %v", err)
	}
}

func TestExecutor_Run_UserListBail(t *testing.T) {
	bailID := uuid.New()
	owner := uuid.New()

	// Create a user_list type bail with 2 users
	users := []map[string]interface{}{
		{
			"userid":    "user1",
			"pageid":    "page1",
			"shortcode": "form1",
		},
		{
			"userid":    "user2",
			"pageid":    "page2",
			"shortcode": "form2",
		},
	}
	bail := createTestUserListBail(bailID, owner, "userlist_bail", users, "immediate")

	store := &mockBailStore{
		bails:         []*db.Bail{bail},
		lastExecution: nil,
		credentials:   ownedCredentials(owner, platform.EntityFacebookPage, "page1", "page2"),
	}
	query := &mockQueryExecutor{} // No query should be executed for user_list type
	sender := &mockBailSender{}

	executor := New(store, query, sender, 100)

	err := executor.Run(context.Background())
	if err != nil {
		t.Errorf("Expected no error, got: %v", err)
	}

	// Should have sent bailouts for both users from the list (not from query)
	if len(sender.sentBailouts) != 2 {
		t.Errorf("Expected 2 bailouts sent, got %d", len(sender.sentBailouts))
	}

	// Check that destination forms were set correctly (from shortcodes)
	if sender.sentBailouts[0].DestinationForm != "form1" {
		t.Errorf("Expected first user destination form 'form1', got '%s'", sender.sentBailouts[0].DestinationForm)
	}
	if sender.sentBailouts[1].DestinationForm != "form2" {
		t.Errorf("Expected second user destination form 'form2', got '%s'", sender.sentBailouts[1].DestinationForm)
	}

	for _, target := range sender.sentBailouts {
		if target.Platform != platform.Messenger {
			t.Errorf("Expected platform resolved from the account's credential, got '%s' for user %s", target.Platform, target.UserID)
		}
	}

	// Should have recorded a success event
	if len(store.recordedEvents) != 1 {
		t.Fatalf("Expected 1 event recorded, got %d", len(store.recordedEvents))
	}

	event := store.recordedEvents[0]
	if event.EventType != "execution" {
		t.Errorf("Expected event type 'execution', got '%s'", event.EventType)
	}
	if event.UsersMatched != 2 {
		t.Errorf("Expected 2 users matched, got %d", event.UsersMatched)
	}
	if event.UsersBailed != 2 {
		t.Errorf("Expected 2 users bailed, got %d", event.UsersBailed)
	}
}

func TestExecutor_Run_UserListBail_WithLimit(t *testing.T) {
	bailID := uuid.New()
	owner := uuid.New()

	// Create a user_list type bail with 3 users
	users := []map[string]interface{}{
		{"userid": "user1", "pageid": "page1", "shortcode": "form1"},
		{"userid": "user2", "pageid": "page2", "shortcode": "form2"},
		{"userid": "user3", "pageid": "page3", "shortcode": "form3"},
	}
	bail := createTestUserListBail(bailID, owner, "userlist_limited_bail", users, "immediate")

	store := &mockBailStore{
		bails:         []*db.Bail{bail},
		lastExecution: nil,
		credentials:   ownedCredentials(owner, platform.EntityFacebookPage, "page1", "page2", "page3"),
	}
	query := &mockQueryExecutor{}
	sender := &mockBailSender{}

	// Set limit to 2
	executor := New(store, query, sender, 2)

	err := executor.Run(context.Background())
	if err != nil {
		t.Errorf("Expected no error, got: %v", err)
	}

	// Should have sent bailouts for only 2 users (limit)
	if len(sender.sentBailouts) != 2 {
		t.Errorf("Expected 2 bailouts sent (limit), got %d", len(sender.sentBailouts))
	}

	// Should have recorded matched=3, bailed=2
	if len(store.recordedEvents) != 1 {
		t.Fatalf("Expected 1 event recorded, got %d", len(store.recordedEvents))
	}

	event := store.recordedEvents[0]
	if event.UsersMatched != 3 {
		t.Errorf("Expected 3 users matched, got %d", event.UsersMatched)
	}
	if event.UsersBailed != 2 {
		t.Errorf("Expected 2 users bailed (limit), got %d", event.UsersBailed)
	}
}

// The error message must reach the database as valid JSON even when it quotes
// the offending value, as every timing error does.
func TestRecordError_MessageWithQuotesIsValidJSON(t *testing.T) {
	store := &mockBailStore{}
	exec := New(store, &mockQueryExecutor{}, &mockBailSender{}, 100)
	bail := &db.Bail{ID: uuid.New(), UserID: uuid.New(), Name: "quoted"}
	msg := `timing check failed: invalid datetime "2026-06-01T09:00:00Z": must be in YYYY-MM-DDTHH:MM:SS format`

	if err := exec.recordError(bail, errors.New(msg)); err != nil {
		t.Fatalf("recordError() error = %v", err)
	}
	if len(store.recordedEvents) != 1 {
		t.Fatalf("recorded %d events, want 1", len(store.recordedEvents))
	}

	encoded, err := json.Marshal(store.recordedEvents[0].Error)
	if err != nil {
		t.Fatalf("error event is not valid JSON: %v", err)
	}
	var decoded map[string]string
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatalf("unmarshal error event: %v", err)
	}
	if decoded["message"] != msg {
		t.Errorf("message = %q, want %q", decoded["message"], msg)
	}
}

// A user_list names accounts the owner may no longer hold. Those targets are
// skipped rather than sent with a guessed platform, and the skips are recorded
// so the researcher can see who was not reached and why.
func TestExecutor_Run_UserListBail_RecordsSkippedTargets(t *testing.T) {
	bailID := uuid.New()
	owner := uuid.New()
	stranger := uuid.New()

	users := []map[string]interface{}{
		{"userid": "user_fb", "pageid": "page_fb", "shortcode": "form1"},
		{"userid": "user_wa", "pageid": "page_wa", "shortcode": "form2"},
		{"userid": "user_unowned", "pageid": "page_unowned", "shortcode": "form3"},
		{"userid": "user_missing", "pageid": "page_missing", "shortcode": "form4"},
	}
	bail := createTestUserListBail(bailID, owner, "userlist_mixed_bail", users, "immediate")

	credentials := ownedCredentials(owner, platform.EntityFacebookPage, "page_fb")
	credentials["page_wa"] = platform.Credential{PageID: "page_wa", Entity: platform.EntityWhatsAppBusiness, OwnerID: owner}
	credentials["page_unowned"] = platform.Credential{PageID: "page_unowned", Entity: platform.EntityFacebookPage, OwnerID: stranger}

	store := &mockBailStore{
		bails:       []*db.Bail{bail},
		credentials: credentials,
	}
	snd := &mockBailSender{}

	executor := New(store, &mockQueryExecutor{}, snd, 100)

	if err := executor.Run(context.Background()); err != nil {
		t.Fatalf("Expected no error, got: %v", err)
	}

	if len(snd.sentBailouts) != 2 {
		t.Fatalf("Expected 2 bailouts sent, got %d: %+v", len(snd.sentBailouts), snd.sentBailouts)
	}
	if got := snd.sentBailouts[0]; got.UserID != "user_fb" || got.Platform != platform.Messenger {
		t.Errorf("Expected user_fb on messenger, got %+v", got)
	}
	if got := snd.sentBailouts[1]; got.UserID != "user_wa" || got.Platform != platform.WhatsApp {
		t.Errorf("Expected user_wa on whatsapp, got %+v", got)
	}

	if len(store.recordedEvents) != 1 {
		t.Fatalf("Expected 1 event recorded, got %d", len(store.recordedEvents))
	}
	event := store.recordedEvents[0]
	if event.UsersMatched != 2 {
		t.Errorf("Expected 2 users matched (resolved targets only), got %d", event.UsersMatched)
	}
	if event.UsersBailed != 2 {
		t.Errorf("Expected 2 users bailed, got %d", event.UsersBailed)
	}

	results := executionResults(t, event)
	skipped, ok := results["skipped"].([]interface{})
	if !ok {
		t.Fatalf("Expected a skipped array in execution_results, got: %v", results)
	}
	if len(skipped) != 2 {
		t.Fatalf("Expected 2 skipped targets, got %d: %v", len(skipped), skipped)
	}

	want := []map[string]interface{}{
		{"userid": "user_unowned", "pageid": "page_unowned", "reason": platform.ReasonNotOwned},
		{"userid": "user_missing", "pageid": "page_missing", "reason": platform.ReasonNotFound},
	}
	for i, expected := range want {
		got, ok := skipped[i].(map[string]interface{})
		if !ok {
			t.Fatalf("skipped[%d] is not an object: %v", i, skipped[i])
		}
		for key, value := range expected {
			if got[key] != value {
				t.Errorf("skipped[%d][%q] = %v, want %v", i, key, got[key], value)
			}
		}
	}
}

// A run that reached nobody because every target was skipped still needs an
// event: without one the researcher sees no trace of a bail that did nothing.
func TestExecutor_Run_UserListBail_AllSkippedStillRecordsEvent(t *testing.T) {
	bailID := uuid.New()
	owner := uuid.New()

	users := []map[string]interface{}{
		{"userid": "user1", "pageid": "page_missing_1", "shortcode": "form1"},
		{"userid": "user2", "pageid": "page_missing_2", "shortcode": "form2"},
	}
	bail := createTestUserListBail(bailID, owner, "userlist_all_skipped", users, "immediate")

	store := &mockBailStore{bails: []*db.Bail{bail}}
	snd := &mockBailSender{}

	executor := New(store, &mockQueryExecutor{}, snd, 100)

	if err := executor.Run(context.Background()); err != nil {
		t.Fatalf("Expected no error, got: %v", err)
	}

	if len(snd.sentBailouts) != 0 {
		t.Errorf("Expected no bailouts sent, got %d", len(snd.sentBailouts))
	}
	if len(store.recordedEvents) != 1 {
		t.Fatalf("Expected 1 event recorded, got %d", len(store.recordedEvents))
	}

	event := store.recordedEvents[0]
	if event.EventType != "execution" {
		t.Errorf("Expected event type 'execution', got '%s'", event.EventType)
	}
	if event.UsersMatched != 0 || event.UsersBailed != 0 {
		t.Errorf("Expected 0 matched and 0 bailed, got %d and %d", event.UsersMatched, event.UsersBailed)
	}
	if event.UsersTargeted == nil || *event.UsersTargeted != 0 {
		t.Errorf("Expected 0 users targeted, got %v", event.UsersTargeted)
	}
	if event.FinishedAt == nil {
		t.Error("Expected a run with nothing to send to be finished at insert")
	}
	if attempts := store.savedAttempts(); len(attempts) != 0 {
		t.Errorf("Expected no attempt rows, got %d", len(attempts))
	}
	if got := strings.Join(store.ops, ","); got != "start" {
		t.Errorf("Expected only the run row to be written, got %s", got)
	}

	results := executionResults(t, event)
	skipped, ok := results["skipped"].([]interface{})
	if !ok || len(skipped) != 2 {
		t.Fatalf("Expected 2 skipped targets in execution_results, got: %v", results)
	}
	if _, ok := results["user_ids"]; ok {
		t.Errorf("Expected no user_ids key for a run recorded in bail_attempts, got: %v", results)
	}
}

// A conditions query joins credentials, so every row it returns already has a
// transport. A row without one means the query is not the one this executor
// expects, which fails the bail instead of reaching people with a guess.
func TestExecutor_Run_ConditionsBail_UnusablePlatformFailsLoudly(t *testing.T) {
	tests := []struct {
		name string
		row  map[string]interface{}
	}{
		{name: "null platform", row: map[string]interface{}{"userid": "user1", "pageid": "page1", "platform": nil}},
		{name: "empty platform", row: map[string]interface{}{"userid": "user1", "pageid": "page1", "platform": ""}},
		{name: "missing platform column", row: map[string]interface{}{"userid": "user1", "pageid": "page1"}},
		{name: "unknown platform", row: map[string]interface{}{"userid": "user1", "pageid": "page1", "platform": "telegram"}},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			bail := createTestBail(uuid.New(), "platform_bail", "immediate", nil, nil, nil)
			store := &mockBailStore{bails: []*db.Bail{bail}}
			query := &mockQueryExecutor{results: []map[string]interface{}{tt.row}}
			snd := &mockBailSender{}

			executor := New(store, query, snd, 100)

			if err := executor.Run(context.Background()); err != nil {
				t.Fatalf("Expected no error from Run (bail errors are isolated), got: %v", err)
			}

			if len(snd.sentBailouts) != 0 {
				t.Errorf("Expected no bailouts sent, got %d", len(snd.sentBailouts))
			}
			if len(store.recordedEvents) != 1 {
				t.Fatalf("Expected 1 event recorded, got %d", len(store.recordedEvents))
			}
			if store.recordedEvents[0].EventType != "error" {
				t.Errorf("Expected an error event, got '%s'", store.recordedEvents[0].EventType)
			}
		})
	}
}

// postedEvents runs the executor against a real sender and returns the JSON
// bodies botserver received, decoded exactly as they went over the wire.
func postedEvents(t *testing.T, store *mockBailStore) []map[string]interface{} {
	t.Helper()

	var bodies []map[string]interface{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, err := io.ReadAll(r.Body)
		if err != nil {
			t.Errorf("reading posted body: %v", err)
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		var body map[string]interface{}
		if err := json.Unmarshal(raw, &body); err != nil {
			t.Errorf("posted body is not valid JSON: %v", err)
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		bodies = append(bodies, body)
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	executor := New(store, &mockQueryExecutor{}, sender.New(server.URL, 0, false), 100)
	if err := executor.Run(context.Background()); err != nil {
		t.Fatalf("Run() error = %v", err)
	}
	return bodies
}

// VIR-64: a Messenger user_list bail went out with "platform": "", replybot took
// its degraded path, and 463 of 587 users silently lost the form switch. The
// platform on the wire must come from the account's credential and must never be
// empty.
func TestExecutor_Run_VIR64_UserListBailPostsPlatformFromCredential(t *testing.T) {
	owner := uuid.New()

	users := []map[string]interface{}{
		{"userid": "user_fb", "pageid": "page_fb", "shortcode": "form1"},
		{"userid": "user_wa", "pageid": "page_wa", "shortcode": "form2"},
	}
	bail := createTestUserListBail(uuid.New(), owner, "vir64_bail", users, "immediate")

	credentials := ownedCredentials(owner, platform.EntityFacebookPage, "page_fb")
	credentials["page_wa"] = platform.Credential{PageID: "page_wa", Entity: platform.EntityWhatsAppBusiness, OwnerID: owner}

	bodies := postedEvents(t, &mockBailStore{bails: []*db.Bail{bail}, credentials: credentials})

	if len(bodies) != 2 {
		t.Fatalf("Expected 2 posted events, got %d: %v", len(bodies), bodies)
	}

	want := map[string]string{"user_fb": platform.Messenger, "user_wa": platform.WhatsApp}
	for _, body := range bodies {
		user, _ := body["user"].(string)
		expected, known := want[user]
		if !known {
			t.Errorf("Unexpected user in posted event: %v", body)
			continue
		}
		got, ok := body["platform"].(string)
		if !ok || got == "" {
			t.Errorf("Posted event for %s carries no platform: %v", user, body)
			continue
		}
		if got != expected {
			t.Errorf("Posted event for %s has platform %q, want %q", user, got, expected)
		}
	}
}

// Definitions saved before the platform was resolved still carry one per entry.
// The stored value is ignored: only the account's credential decides.
func TestExecutor_Run_UserListBail_StoredPlatformLosesToCredential(t *testing.T) {
	owner := uuid.New()

	users := []map[string]interface{}{
		{"userid": "user1", "pageid": "page_fb", "platform": "whatsapp", "shortcode": "form1"},
	}
	bail := createTestUserListBail(uuid.New(), owner, "stored_platform_bail", users, "immediate")

	store := &mockBailStore{
		bails:       []*db.Bail{bail},
		credentials: ownedCredentials(owner, platform.EntityFacebookPage, "page_fb"),
	}

	bodies := postedEvents(t, store)

	if len(bodies) != 1 {
		t.Fatalf("Expected 1 posted event, got %d: %v", len(bodies), bodies)
	}
	if got := bodies[0]["platform"]; got != platform.Messenger {
		t.Errorf("Posted platform = %v, want %q: the credential decides, not the stored value",
			got, platform.Messenger)
	}
}

// createConditionedUserListBail is a scheduled user_list bail whose conditions
// narrow the list to who is waiting at thank_you_timeout on the source form.
func createConditionedUserListBail(owner uuid.UUID, users []map[string]interface{}) *db.Bail {
	def := map[string]interface{}{
		"type":      "user_list",
		"user_list": map[string]interface{}{"users": users},
		"conditions": map[string]interface{}{"op": "and", "vars": []interface{}{
			map[string]interface{}{"type": "form", "value": "source"},
			map[string]interface{}{"type": "current_question", "value": "thank_you_timeout"},
		}},
		"execution": map[string]interface{}{"timing": "immediate"},
		"action":    map[string]interface{}{},
	}
	defJSON, _ := json.Marshal(def)
	return &db.Bail{
		ID:         uuid.New(),
		UserID:     owner,
		Name:       "conditioned_list",
		Enabled:    true,
		Definition: defJSON,
	}
}

func row(userid, pageid string) map[string]interface{} {
	return map[string]interface{}{"userid": userid, "pageid": pageid, "platform": platform.Messenger}
}

func TestExecutor_Run_UserListWithConditions_MovesOnlyListedMatches(t *testing.T) {
	owner := uuid.New()
	bail := createConditionedUserListBail(owner, []map[string]interface{}{
		{"userid": "matching", "pageid": "page1", "shortcode": "dest_a"},
		{"userid": "not_matching", "pageid": "page1", "shortcode": "dest_b"},
		{"userid": "matching_other_page", "pageid": "page2", "shortcode": "dest_c"},
	})
	store := &mockBailStore{
		bails:       []*db.Bail{bail},
		credentials: ownedCredentials(owner, platform.EntityFacebookPage, "page1", "page2"),
	}
	// The query returns a listed match, a match on a pageid the entry does not
	// name, and a match that is not on the list at all. Only the first is moved.
	q := &mockQueryExecutor{results: []map[string]interface{}{
		row("matching", "page1"),
		row("matching_other_page", "page1"),
		row("unlisted", "page1"),
	}}
	snd := &mockBailSender{}

	if err := New(store, q, snd, 100).Run(context.Background()); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	if len(q.queries) != 1 {
		t.Fatalf("expected exactly one condition query, got %d", len(q.queries))
	}
	if !strings.Contains(q.queries[0], "(s.userid, s.pageid) IN (SELECT * FROM unnest(") {
		t.Errorf("expected the query to be restricted to the list, got:\n%s", q.queries[0])
	}

	if len(snd.sentBailouts) != 1 {
		t.Fatalf("expected 1 bailout, got %d: %+v", len(snd.sentBailouts), snd.sentBailouts)
	}
	got := snd.sentBailouts[0]
	if got.UserID != "matching" || got.PageID != "page1" || got.DestinationForm != "dest_a" {
		t.Errorf("expected matching/page1 -> dest_a, got %+v", got)
	}
	if got.Platform != platform.Messenger {
		t.Errorf("expected platform from the credential, got %q", got.Platform)
	}

	if len(store.recordedEvents) != 1 {
		t.Fatalf("expected 1 event, got %d", len(store.recordedEvents))
	}
	if ev := store.recordedEvents[0]; ev.UsersMatched != 1 || ev.UsersBailed != 1 {
		t.Errorf("expected 1 matched / 1 bailed, got %d / %d", ev.UsersMatched, ev.UsersBailed)
	}
}

// Someone moved on an earlier run has left the source form, so the condition
// query no longer returns them and the run reaches no one and records nothing.
func TestExecutor_Run_UserListWithConditions_NoMatchesRecordsNothing(t *testing.T) {
	owner := uuid.New()
	bail := createConditionedUserListBail(owner, []map[string]interface{}{
		{"userid": "already_moved", "pageid": "page1", "shortcode": "dest_a"},
	})
	store := &mockBailStore{
		bails:       []*db.Bail{bail},
		credentials: ownedCredentials(owner, platform.EntityFacebookPage, "page1"),
	}
	q := &mockQueryExecutor{results: []map[string]interface{}{}}
	snd := &mockBailSender{}

	if err := New(store, q, snd, 100).Run(context.Background()); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(snd.sentBailouts) != 0 {
		t.Errorf("expected no bailouts, got %+v", snd.sentBailouts)
	}
	if len(store.recordedEvents) != 0 {
		t.Errorf("expected no event for a run that matched nobody, got %d", len(store.recordedEvents))
	}
}

func TestExecutor_Run_UserListWithConditions_QueryErrorRecordsError(t *testing.T) {
	owner := uuid.New()
	bail := createConditionedUserListBail(owner, []map[string]interface{}{
		{"userid": "u", "pageid": "page1", "shortcode": "dest_a"},
	})
	store := &mockBailStore{bails: []*db.Bail{bail}}
	q := &mockQueryExecutor{queryError: fmt.Errorf("boom")}
	snd := &mockBailSender{}

	if err := New(store, q, snd, 100).Run(context.Background()); err != nil {
		t.Fatalf("Run should isolate bail errors, got: %v", err)
	}
	if len(snd.sentBailouts) != 0 {
		t.Errorf("expected no bailouts, got %+v", snd.sentBailouts)
	}
	if len(store.recordedEvents) != 1 || store.recordedEvents[0].EventType != "error" {
		t.Fatalf("expected one error event, got %+v", store.recordedEvents)
	}
}

func TestFilterUserList(t *testing.T) {
	entries := []types.UserListEntry{
		{UserID: "a", PageID: "p1", Shortcode: "x"},
		{UserID: "b", PageID: "p1", Shortcode: "y"},
		{UserID: "a", PageID: "p2", Shortcode: "z"},
	}
	rows := []map[string]interface{}{row("a", "p2"), row("a", "p1"), row("c", "p1")}

	got := filterUserList(entries, rows)
	want := []types.UserListEntry{entries[0], entries[2]}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("filterUserList = %+v, want %+v", got, want)
	}
}

func messengerRows(n int) []map[string]interface{} {
	rows := make([]map[string]interface{}, n)
	for i := range rows {
		rows[i] = row(fmt.Sprintf("user%d", i), "page1")
	}
	return rows
}

// The run row is written before any send, attempts are saved in batches as the
// run goes, and the run is finished last.
func TestExecutor_Run_WritesRunThenAttemptsThenFinish(t *testing.T) {
	bail := createTestBail(uuid.New(), "batched", "immediate", nil, nil, nil)
	store := &mockBailStore{bails: []*db.Bail{bail}}
	q := &mockQueryExecutor{results: messengerRows(120)}

	exec := New(store, q, &mockBailSender{}, 1000)
	if err := exec.Run(context.Background()); err != nil {
		t.Fatalf("Run() error = %v", err)
	}

	if got, want := strings.Join(store.ops, ","), "start,attempts:50,attempts:50,attempts:20,finish"; got != want {
		t.Errorf("writes = %s, want %s", got, want)
	}
	run := store.recordedEvents[0]
	if run.UsersMatched != 120 || *run.UsersTargeted != 120 || run.UsersBailed != 120 {
		t.Errorf("matched/targeted/bailed = %d/%d/%d, want 120/120/120", run.UsersMatched, *run.UsersTargeted, run.UsersBailed)
	}
	if run.FinishedAt == nil {
		t.Error("Expected the run to be finished")
	}
	if attempts := store.savedAttempts(); len(attempts) != 120 {
		t.Errorf("Expected 120 attempt rows, got %d", len(attempts))
	}
}

// A cancelled run stops sending, still saves what it sent (on a context of its
// own, since the run's is done), and is left unfinished.
func TestExecutor_Run_CancelledMidListSavesAttemptsAndLeavesRunUnfinished(t *testing.T) {
	bail := createTestBail(uuid.New(), "cancelled", "immediate", nil, nil, nil)
	store := &mockBailStore{bails: []*db.Bail{bail}}
	q := &mockQueryExecutor{results: messengerRows(5)}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	snd := &mockBailSender{afterSend: func(i int) {
		if i == 2 {
			cancel()
		}
	}}

	if err := New(store, q, snd, 100).Run(ctx); err != nil {
		t.Fatalf("Run() error = %v", err)
	}

	if len(snd.sentBailouts) != 3 {
		t.Errorf("Expected sending to stop after 3, got %d", len(snd.sentBailouts))
	}
	if attempts := store.savedAttempts(); len(attempts) != 3 {
		t.Errorf("Expected the 3 attempts made to be saved, got %d", len(attempts))
	}
	if len(store.recordedEvents) != 1 {
		t.Fatalf("Expected only the run row, got %d events", len(store.recordedEvents))
	}
	if run := store.recordedEvents[0]; run.FinishedAt != nil {
		t.Error("Expected a cancelled run to be left unfinished")
	}
	if got, want := strings.Join(store.ops, ","), "start,attempts:3"; got != want {
		t.Errorf("writes = %s, want %s", got, want)
	}
}

// When attempts cannot be saved, sending stops: carrying on would move people
// with no record of it. The run is left unfinished and an error event says why.
func TestExecutor_Run_SaveFailingTwiceStopsSending(t *testing.T) {
	bail := createTestBail(uuid.New(), "unsaveable", "immediate", nil, nil, nil)
	store := &mockBailStore{bails: []*db.Bail{bail}, recordAttemptsFailures: -1}
	q := &mockQueryExecutor{results: messengerRows(5)}
	snd := &mockBailSender{}

	exec := New(store, q, snd, 100)
	exec.batchRows = 2
	if err := exec.Run(context.Background()); err != nil {
		t.Fatalf("Run() error = %v", err)
	}

	if len(snd.sentBailouts) != 2 {
		t.Errorf("Expected sending to stop at the first failed batch (2 sends), got %d", len(snd.sentBailouts))
	}
	if len(store.recordedEvents) != 2 {
		t.Fatalf("Expected the run row and an error event, got %d events", len(store.recordedEvents))
	}
	if run := store.recordedEvents[0]; run.FinishedAt != nil {
		t.Error("Expected the run to be left unfinished")
	}
	errEvent := store.recordedEvents[1]
	if errEvent.EventType != "error" || errEvent.Error == nil || !strings.Contains(string(*errEvent.Error), "could not be saved") {
		t.Errorf("Expected an error event about the failed save, got %+v", errEvent)
	}
	// Two tries for the batch, then two more for the final save of what is left.
	if store.recordAttemptCalls != 4 {
		t.Errorf("Expected 4 save calls, got %d", store.recordAttemptCalls)
	}
}

func TestExecutor_Run_SaveFailingOnceIsRetried(t *testing.T) {
	bail := createTestBail(uuid.New(), "flaky", "immediate", nil, nil, nil)
	store := &mockBailStore{bails: []*db.Bail{bail}, recordAttemptsFailures: 1}
	q := &mockQueryExecutor{results: messengerRows(5)}
	snd := &mockBailSender{}

	exec := New(store, q, snd, 100)
	exec.batchRows = 2
	if err := exec.Run(context.Background()); err != nil {
		t.Fatalf("Run() error = %v", err)
	}

	if len(snd.sentBailouts) != 5 {
		t.Errorf("Expected all 5 sent, got %d", len(snd.sentBailouts))
	}
	if attempts := store.savedAttempts(); len(attempts) != 5 {
		t.Errorf("Expected 5 attempt rows, got %d", len(attempts))
	}
	if run := store.recordedEvents[0]; run.FinishedAt == nil || run.UsersBailed != 5 {
		t.Errorf("Expected a finished run with 5 bailed, got finished=%v bailed=%d", run.FinishedAt, run.UsersBailed)
	}
}

// Buffered attempts are saved on the interval even while a send is still in
// progress and no new attempt has arrived.
func TestExecutor_Run_IntervalSavesDuringSlowSend(t *testing.T) {
	bail := createTestBail(uuid.New(), "slow", "immediate", nil, nil, nil)
	store := &mockBailStore{bails: []*db.Bail{bail}}
	q := &mockQueryExecutor{results: messengerRows(2)}

	savedDuringSend := false
	snd := &mockBailSender{afterSend: func(i int) {
		if i != 0 {
			return
		}
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			if len(store.savedAttempts()) == 1 {
				savedDuringSend = true
				return
			}
			time.Sleep(5 * time.Millisecond)
		}
	}}

	exec := New(store, q, snd, 100)
	exec.batchInterval = 20 * time.Millisecond
	if err := exec.Run(context.Background()); err != nil {
		t.Fatalf("Run() error = %v", err)
	}

	if !savedDuringSend {
		t.Error("Expected the first attempt to be saved by the interval while the next send was pending")
	}
	if attempts := store.savedAttempts(); len(attempts) != 2 {
		t.Errorf("Expected 2 attempt rows, got %d", len(attempts))
	}
}

// A panic mid-send still saves what was sent and records the error; the run
// is left unfinished.
func TestExecutor_Run_PanicDuringSendSavesAttempts(t *testing.T) {
	bail := createTestBail(uuid.New(), "panicky", "immediate", nil, nil, nil)
	store := &mockBailStore{bails: []*db.Bail{bail}}
	q := &mockQueryExecutor{results: messengerRows(5)}
	snd := &mockBailSender{afterSend: func(i int) {
		if i == 1 {
			panic("boom")
		}
	}}

	if err := New(store, q, snd, 100).Run(context.Background()); err != nil {
		t.Fatalf("Run() error = %v", err)
	}

	if attempts := store.savedAttempts(); len(attempts) != 2 {
		t.Errorf("Expected the 2 attempts made before the panic to be saved, got %d", len(attempts))
	}
	if len(store.recordedEvents) != 2 || store.recordedEvents[1].EventType != "error" {
		t.Fatalf("Expected the run row then an error event, got %+v", store.recordedEvents)
	}
	if store.recordedEvents[0].FinishedAt != nil {
		t.Error("Expected the run to be left unfinished")
	}
}

// A conversation listed twice is sent to once; the same userid on two accounts
// is two conversations.
func TestExecutor_Run_UserListBail_DuplicatesSentOnce(t *testing.T) {
	owner := uuid.New()
	users := []map[string]interface{}{
		{"userid": "user1", "pageid": "page1", "shortcode": "form1"},
		{"userid": "user1", "pageid": "page1", "shortcode": "form_dup"},
		{"userid": "user1", "pageid": "page2", "shortcode": "form2"},
	}
	bail := createTestUserListBail(uuid.New(), owner, "dups", users, "immediate")
	store := &mockBailStore{
		bails:       []*db.Bail{bail},
		credentials: ownedCredentials(owner, platform.EntityFacebookPage, "page1", "page2"),
	}
	snd := &mockBailSender{}

	if err := New(store, &mockQueryExecutor{}, snd, 100).Run(context.Background()); err != nil {
		t.Fatalf("Run() error = %v", err)
	}

	if len(snd.sentBailouts) != 2 {
		t.Fatalf("Expected 2 sends, got %d: %+v", len(snd.sentBailouts), snd.sentBailouts)
	}
	if snd.sentBailouts[0].DestinationForm != "form1" {
		t.Errorf("Expected the first listing to win, got %s", snd.sentBailouts[0].DestinationForm)
	}
	attempts := store.savedAttempts()
	if len(attempts) != 2 || attempts[0].PageID != "page1" || attempts[1].PageID != "page2" {
		t.Errorf("Expected one attempt row per account, got %+v", attempts)
	}
	if run := store.recordedEvents[0]; run.UsersMatched != 2 {
		t.Errorf("Expected 2 users matched after dedupe, got %d", run.UsersMatched)
	}
}

// The run row exists from the start of the run, so a run-once bail whose last
// run was interrupted is not run again.
func TestExecutor_Run_AbsoluteBailWithUnfinishedRunDoesNotRerun(t *testing.T) {
	datetime := "2020-01-01T00:00:00"
	timezone := "UTC"
	bail := createTestBail(uuid.New(), "once", "absolute", nil, &timezone, &datetime)

	store := &mockBailStore{bails: []*db.Bail{bail}}
	q := &mockQueryExecutor{results: messengerRows(3)}
	ctx, cancel := context.WithCancel(context.Background())
	snd := &mockBailSender{afterSend: func(i int) {
		if i == 0 {
			cancel()
		}
	}}
	if err := New(store, q, snd, 100).Run(ctx); err != nil {
		t.Fatalf("first Run() error = %v", err)
	}
	run := store.recordedEvents[0]
	if run.FinishedAt != nil {
		t.Fatal("setup: expected the first run to be interrupted")
	}

	// GetLastSuccessfulExecution returns any execution row, finished or not.
	store.lastExecution = &run.Timestamp
	snd.sentBailouts = nil
	snd.afterSend = nil
	if err := New(store, q, snd, 100).Run(context.Background()); err != nil {
		t.Fatalf("second Run() error = %v", err)
	}
	if len(snd.sentBailouts) != 0 {
		t.Errorf("Expected no sends on the next tick, got %d", len(snd.sentBailouts))
	}
	if len(store.recordedEvents) != 1 {
		t.Errorf("Expected no new run row, got %d events", len(store.recordedEvents))
	}
}

func TestDedupeTargets(t *testing.T) {
	in := []sender.UserTarget{
		{UserID: "a", PageID: "p1", DestinationForm: "x"},
		{UserID: "a", PageID: "p1", DestinationForm: "y"},
		{UserID: "a", PageID: "p2", DestinationForm: "z"},
		{UserID: "b", PageID: "p1", DestinationForm: "w"},
	}
	got := dedupeTargets(in)
	want := []sender.UserTarget{in[0], in[2], in[3]}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("dedupeTargets = %+v, want %+v", got, want)
	}
}

func TestCapTargets(t *testing.T) {
	in := []sender.UserTarget{{UserID: "a"}, {UserID: "b"}, {UserID: "c"}}
	for _, tt := range []struct {
		limit, want int
	}{{0, 3}, {-1, 3}, {2, 2}, {3, 3}, {10, 3}} {
		if got := len(capTargets(in, tt.limit)); got != tt.want {
			t.Errorf("capTargets(limit=%d) kept %d, want %d", tt.limit, got, tt.want)
		}
	}
}

// Once the run is cancelled, a failed save is not retried, so shutdown fits
// within the pod's grace period: here a save that hangs until its timeout is
// tried once by the final flush, and the error event is still recorded.
func TestExecutor_Run_CancelledRunSavesWithoutRetry(t *testing.T) {
	bail := createTestBail(uuid.New(), "hung_db", "immediate", nil, nil, nil)
	store := &mockBailStore{
		bails: []*db.Bail{bail},
		recordAttemptsHook: func(ctx context.Context, call int) error {
			<-ctx.Done()
			return ctx.Err()
		},
	}
	q := &mockQueryExecutor{results: messengerRows(5)}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	snd := &mockBailSender{afterSend: func(i int) {
		if i == 1 {
			cancel()
		}
	}}

	exec := New(store, q, snd, 100)
	exec.saveTimeout = 50 * time.Millisecond
	start := time.Now()
	if err := exec.Run(ctx); err != nil {
		t.Fatalf("Run() error = %v", err)
	}

	if calls := store.attemptCalls(); calls != 1 {
		t.Errorf("Expected one save try after cancellation, got %d", calls)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Errorf("Expected shutdown within a few save timeouts, took %v", elapsed)
	}
	if len(store.recordedEvents) != 2 || store.recordedEvents[1].EventType != "error" {
		t.Fatalf("Expected the run row and an error event recorded on a fresh context, got %+v", store.recordedEvents)
	}
	if store.recordedEvents[0].FinishedAt != nil {
		t.Error("Expected the run to be left unfinished")
	}
}

// A save that fails while the run is being cancelled is not retried; the final
// flush gets the one remaining try.
func TestExecutor_Run_SaveFailingDuringCancellationIsNotRetried(t *testing.T) {
	bail := createTestBail(uuid.New(), "cancel_mid_save", "immediate", nil, nil, nil)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	store := &mockBailStore{
		bails: []*db.Bail{bail},
		recordAttemptsHook: func(_ context.Context, call int) error {
			cancel()
			return errors.New("database unavailable")
		},
	}
	q := &mockQueryExecutor{results: messengerRows(5)}
	snd := &mockBailSender{}

	exec := New(store, q, snd, 100)
	exec.batchRows = 1
	if err := exec.Run(ctx); err != nil {
		t.Fatalf("Run() error = %v", err)
	}

	if calls := store.attemptCalls(); calls != 2 {
		t.Errorf("Expected 2 save calls (the batch once, the final flush once), got %d", calls)
	}
	if len(snd.sentBailouts) != 1 {
		t.Errorf("Expected sending to stop after the first send, got %d", len(snd.sentBailouts))
	}
}

// Interval saves that fail after the last send do not stop a run whose final
// save succeeds: every target was attempted and every attempt saved, so the
// run finishes and no error event is recorded.
func TestExecutor_Run_FinishesWhenFinalSaveRecoversFromIntervalFailure(t *testing.T) {
	bail := createTestBail(uuid.New(), "recovered", "immediate", nil, nil, nil)
	store := &mockBailStore{
		bails: []*db.Bail{bail},
		recordAttemptsHook: func(_ context.Context, call int) error {
			if call <= 2 {
				return errors.New("database unavailable")
			}
			return nil
		},
	}
	q := &mockQueryExecutor{results: messengerRows(1)}
	snd := &mockBailSender{afterSend: func(int) {
		deadline := time.Now().Add(2 * time.Second)
		for store.attemptCalls() < 2 && time.Now().Before(deadline) {
			time.Sleep(2 * time.Millisecond)
		}
	}}

	exec := New(store, q, snd, 100)
	exec.batchInterval = 5 * time.Millisecond
	if err := exec.Run(context.Background()); err != nil {
		t.Fatalf("Run() error = %v", err)
	}

	if calls := store.attemptCalls(); calls != 3 {
		t.Fatalf("setup: expected the interval save to fail twice and the final save to succeed, got %d calls", calls)
	}
	if len(store.recordedEvents) != 1 {
		t.Fatalf("Expected only the run row, got %+v", store.recordedEvents)
	}
	if run := store.recordedEvents[0]; run.FinishedAt == nil || run.UsersBailed != 1 {
		t.Errorf("Expected a finished run with 1 bailed, got finished=%v bailed=%d", run.FinishedAt, run.UsersBailed)
	}
}

// The panic's error event is recorded even when the run's context is already
// cancelled.
func TestExecutor_Run_PanicAfterCancelStillRecordsError(t *testing.T) {
	bail := createTestBail(uuid.New(), "panic_on_shutdown", "immediate", nil, nil, nil)
	store := &mockBailStore{bails: []*db.Bail{bail}}
	q := &mockQueryExecutor{results: messengerRows(3)}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	snd := &mockBailSender{afterSend: func(int) {
		cancel()
		panic("boom")
	}}

	if err := New(store, q, snd, 100).Run(ctx); err != nil {
		t.Fatalf("Run() error = %v", err)
	}

	if attempts := store.savedAttempts(); len(attempts) != 1 {
		t.Errorf("Expected the attempt made before the panic to be saved, got %d", len(attempts))
	}
	if len(store.recordedEvents) != 2 || store.recordedEvents[1].EventType != "error" {
		t.Fatalf("Expected the run row then an error event, got %+v", store.recordedEvents)
	}
}
