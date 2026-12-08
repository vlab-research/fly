package sender

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestSendBailout_Success(t *testing.T) {
	// Create mock server that captures the request
	var receivedEvent BailoutEvent
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Verify request method and content type
		if r.Method != "POST" {
			t.Errorf("Expected POST request, got %s", r.Method)
		}
		if r.Header.Get("Content-Type") != "application/json" {
			t.Errorf("Expected Content-Type application/json, got %s", r.Header.Get("Content-Type"))
		}

		// Decode and verify payload
		body, err := io.ReadAll(r.Body)
		if err != nil {
			t.Fatalf("Failed to read request body: %v", err)
		}

		err = json.Unmarshal(body, &receivedEvent)
		if err != nil {
			t.Fatalf("Failed to unmarshal request body: %v", err)
		}

		// Return success
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	// Create sender and send bailout
	sender := New(server.URL, 0, false)
	ctx := context.Background()

	metadata := map[string]interface{}{
		"reason": "timeout",
		"count":  5,
	}

	target := UserTarget{
		UserID:   "user123",
		PageID:   "page456",
		Platform: "whatsapp",
	}

	err := sender.SendBailout(ctx, target, "exit-form", metadata)
	if err != nil {
		t.Fatalf("SendBailout failed: %v", err)
	}

	// Verify received event structure
	if receivedEvent.User != "user123" {
		t.Errorf("Expected user=user123, got %s", receivedEvent.User)
	}
	if receivedEvent.AccountID != "page456" {
		t.Errorf("Expected account_id=page456, got %s", receivedEvent.AccountID)
	}
	if receivedEvent.Page != "page456" {
		t.Errorf("Expected page=page456 (deprecated alias), got %s", receivedEvent.Page)
	}
	if receivedEvent.Platform != "whatsapp" {
		t.Errorf("Expected platform=whatsapp, got %s", receivedEvent.Platform)
	}
	if receivedEvent.Event == nil {
		t.Fatal("Event detail is nil")
	}
	if receivedEvent.Event.Type != "bailout" {
		t.Errorf("Expected event type=bailout, got %s", receivedEvent.Event.Type)
	}
	if receivedEvent.Event.Value == nil {
		t.Fatal("Event value is nil")
	}
	if receivedEvent.Event.Value.Form != "exit-form" {
		t.Errorf("Expected form=exit-form, got %s", receivedEvent.Event.Value.Form)
	}
	if receivedEvent.Event.Value.Metadata == nil {
		t.Fatal("Metadata is nil")
	}
	if receivedEvent.Event.Value.Metadata["reason"] != "timeout" {
		t.Errorf("Expected metadata reason=timeout, got %v", receivedEvent.Event.Value.Metadata["reason"])
	}
}

func TestSendBailout_ServerError(t *testing.T) {
	// Create mock server that returns 500
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer server.Close()

	sender := New(server.URL, 0, false)
	ctx := context.Background()

	target := UserTarget{
		UserID:   "user123",
		PageID:   "page456",
		Platform: "messenger",
	}

	err := sender.SendBailout(ctx, target, "exit-form", nil)
	if err == nil {
		t.Fatal("Expected error for 500 response, got nil")
	}
}

func TestSendBailout_ContextCancellation(t *testing.T) {
	// Create mock server with delay
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(100 * time.Millisecond)
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	sender := New(server.URL, 0, false)

	// Create context that will be cancelled
	ctx, cancel := context.WithCancel(context.Background())
	cancel() // Cancel immediately

	target := UserTarget{
		UserID:   "user123",
		PageID:   "page456",
		Platform: "messenger",
	}

	err := sender.SendBailout(ctx, target, "exit-form", nil)
	if err == nil {
		t.Fatal("Expected error for cancelled context, got nil")
	}
}

// collect returns an onAttempt that keeps every attempt it is given.
func collect(attempts *[]Attempt) func(Attempt) error {
	return func(a Attempt) error {
		*attempts = append(*attempts, a)
		return nil
	}
}

func succeeded(attempts []Attempt) []string {
	var ids []string
	for _, a := range attempts {
		if a.Err == nil {
			ids = append(ids, a.UserID)
		}
	}
	return ids
}

func TestSendBailouts_RateLimiting(t *testing.T) {
	requestCount := int32(0)
	var requestTimes []time.Time

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&requestCount, 1)
		requestTimes = append(requestTimes, time.Now())
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	// Use 100ms rate limit for faster test
	rateLimit := 100 * time.Millisecond
	sender := New(server.URL, rateLimit, false)
	ctx := context.Background()

	users := []UserTarget{
		{UserID: "user1", PageID: "page1", Platform: "whatsapp", DestinationForm: "exit-form"},
		{UserID: "user2", PageID: "page2", Platform: "whatsapp", DestinationForm: "exit-form"},
		{UserID: "user3", PageID: "page3", Platform: "whatsapp", DestinationForm: "exit-form"},
	}

	var attempts []Attempt
	startTime := time.Now()
	err := sender.SendBailouts(ctx, users, nil, collect(&attempts))
	duration := time.Since(startTime)

	if err != nil {
		t.Fatalf("SendBailouts failed: %v", err)
	}
	if ids := succeeded(attempts); len(ids) != 3 {
		t.Errorf("Expected 3 successful sends, got %d", len(ids))
	}

	// Verify rate limiting: 3 requests with 100ms delay should take at least 200ms
	// (no delay after the last request)
	expectedMinDuration := rateLimit * 2 // 2 delays for 3 requests
	if duration < expectedMinDuration {
		t.Errorf("Rate limiting not working: expected at least %v, got %v", expectedMinDuration, duration)
	}

	// Verify requests were spaced out
	if len(requestTimes) == 3 {
		gap1 := requestTimes[1].Sub(requestTimes[0])
		gap2 := requestTimes[2].Sub(requestTimes[1])

		// Allow some tolerance (50ms) for timing variations
		minGap := rateLimit - 50*time.Millisecond

		if gap1 < minGap {
			t.Errorf("First gap too short: expected at least %v, got %v", minGap, gap1)
		}
		if gap2 < minGap {
			t.Errorf("Second gap too short: expected at least %v, got %v", minGap, gap2)
		}
	}
}

func TestSendBailouts_DryRun(t *testing.T) {
	// Track whether server was called
	serverCalled := false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		serverCalled = true
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	// Create sender in dry run mode
	sender := New(server.URL, 0, true)
	ctx := context.Background()

	users := []UserTarget{
		{UserID: "user1", PageID: "page1", Platform: "messenger", DestinationForm: "exit-form"},
		{UserID: "user2", PageID: "page2", Platform: "whatsapp", DestinationForm: "exit-form"},
	}

	var attempts []Attempt
	err := sender.SendBailouts(ctx, users, map[string]interface{}{"reason": "test"}, collect(&attempts))
	if err != nil {
		t.Fatalf("SendBailouts failed in dry run: %v", err)
	}

	// A dry run reports each target as a successful attempt
	if ids := succeeded(attempts); len(ids) != 2 {
		t.Errorf("Expected 2 successful dry run sends, got %d", len(ids))
	}

	// Verify server was never called
	if serverCalled {
		t.Error("Server should not be called in dry run mode")
	}
}

// Every send is reported, the failed one with its error, and a failure does not
// stop the rest.
func TestSendBailouts_PartialFailure(t *testing.T) {
	requestCount := int32(0)

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		count := atomic.AddInt32(&requestCount, 1)
		// Fail on second request
		if count == 2 {
			w.WriteHeader(http.StatusInternalServerError)
		} else {
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer server.Close()

	sender := New(server.URL, 0, false)
	ctx := context.Background()

	users := []UserTarget{
		{UserID: "user1", PageID: "page1", Platform: "whatsapp", DestinationForm: "exit-form"},
		{UserID: "user2", PageID: "page2", Platform: "whatsapp", DestinationForm: "exit-form"},
		{UserID: "user3", PageID: "page3", Platform: "whatsapp", DestinationForm: "exit-form"},
	}

	var attempts []Attempt
	err := sender.SendBailouts(ctx, users, nil, collect(&attempts))
	if err != nil {
		t.Fatalf("Expected no error once every user was attempted, got %v", err)
	}

	if len(attempts) != 3 {
		t.Fatalf("Expected 3 attempts reported, got %d", len(attempts))
	}
	for i, a := range attempts {
		if a.UserID != users[i].UserID || a.PageID != users[i].PageID {
			t.Errorf("attempt %d is for %s/%s, want %s/%s", i, a.UserID, a.PageID, users[i].UserID, users[i].PageID)
		}
		if a.AttemptedAt.IsZero() {
			t.Errorf("attempt %d has no attempted_at", i)
		}
	}
	if attempts[1].Err == nil || !strings.Contains(attempts[1].Err.Error(), "500") {
		t.Errorf("Expected user2's attempt to carry the 500, got %v", attempts[1].Err)
	}
	if ids := succeeded(attempts); !reflect.DeepEqual(ids, []string{"user1", "user3"}) {
		t.Errorf("Expected user1 and user3 to succeed, got %v", ids)
	}
}

func TestSendBailouts_EmptyUsers(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	sender := New(server.URL, 0, false)
	ctx := context.Background()

	var attempts []Attempt
	err := sender.SendBailouts(ctx, []UserTarget{}, nil, collect(&attempts))
	if err != nil {
		t.Errorf("Expected no error for empty users, got %v", err)
	}
	if len(attempts) != 0 {
		t.Errorf("Expected 0 attempts, got %d", len(attempts))
	}
}

func TestSendBailouts_ContextCancellation(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(50 * time.Millisecond)
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	sender := New(server.URL, 100*time.Millisecond, false)

	// Create context that will be cancelled after first request
	ctx, cancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
	defer cancel()

	users := []UserTarget{
		{UserID: "user1", PageID: "page1", Platform: "whatsapp", DestinationForm: "exit-form"},
		{UserID: "user2", PageID: "page2", Platform: "whatsapp", DestinationForm: "exit-form"},
		{UserID: "user3", PageID: "page3", Platform: "whatsapp", DestinationForm: "exit-form"},
	}

	var attempts []Attempt
	err := sender.SendBailouts(ctx, users, nil, collect(&attempts))

	if ids := succeeded(attempts); len(ids) < 1 {
		t.Errorf("Expected at least 1 successful send before cancellation, got %d", len(ids))
	}
	if len(attempts) == len(users) {
		t.Errorf("Expected cancellation to stop sending before the last user")
	}
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("Expected the context's error, got %v", err)
	}
}

// An error from onAttempt stops sending after that attempt and is returned.
func TestSendBailouts_OnAttemptErrorStops(t *testing.T) {
	requestCount := int32(0)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&requestCount, 1)
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	sender := New(server.URL, 0, false)
	users := []UserTarget{
		{UserID: "user1", PageID: "page1", Platform: "whatsapp", DestinationForm: "exit-form"},
		{UserID: "user2", PageID: "page2", Platform: "whatsapp", DestinationForm: "exit-form"},
		{UserID: "user3", PageID: "page3", Platform: "whatsapp", DestinationForm: "exit-form"},
	}

	stop := errors.New("cannot save")
	calls := 0
	err := sender.SendBailouts(context.Background(), users, nil, func(a Attempt) error {
		calls++
		if calls == 2 {
			return stop
		}
		return nil
	})

	if !errors.Is(err, stop) {
		t.Fatalf("Expected onAttempt's error, got %v", err)
	}
	if calls != 2 || atomic.LoadInt32(&requestCount) != 2 {
		t.Errorf("Expected sending to stop after the second user, got %d callbacks and %d requests", calls, requestCount)
	}
}

func TestSendBailout_NilMetadata(t *testing.T) {
	var receivedEvent BailoutEvent
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		json.Unmarshal(body, &receivedEvent)
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	sender := New(server.URL, 0, false)
	ctx := context.Background()

	target := UserTarget{
		UserID:   "user123",
		PageID:   "page456",
		Platform: "messenger",
	}

	// Send with nil metadata
	err := sender.SendBailout(ctx, target, "exit-form", nil)
	if err != nil {
		t.Fatalf("SendBailout failed: %v", err)
	}

	// Verify metadata field is omitted or empty in JSON
	if receivedEvent.Event.Value.Metadata != nil && len(receivedEvent.Event.Value.Metadata) > 0 {
		t.Errorf("Expected nil or empty metadata, got %v", receivedEvent.Event.Value.Metadata)
	}
}

// A bailout with no usable platform must not reach botserver at all: the
// receiver would fall back to Messenger and a WhatsApp participant would
// silently lose the form switch.
func TestSendBailout_RefusesUnusablePlatform(t *testing.T) {
	tests := []struct {
		name     string
		platform string
	}{
		{name: "empty platform", platform: ""},
		{name: "unknown platform", platform: "telegram"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			requests := 0
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				requests++
				w.WriteHeader(http.StatusOK)
			}))
			defer server.Close()

			sender := New(server.URL, 0, false)
			target := UserTarget{UserID: "user123", PageID: "page456", Platform: tt.platform}

			err := sender.SendBailout(context.Background(), target, "exit-form", nil)
			if err == nil {
				t.Fatalf("expected an error for platform %q, got nil", tt.platform)
			}
			if !strings.Contains(err.Error(), "user123") || !strings.Contains(err.Error(), "page456") {
				t.Errorf("error must name the user and the account, got: %v", err)
			}
			if requests != 0 {
				t.Errorf("expected no HTTP request, got %d", requests)
			}
		})
	}
}

// The dry-run branch must not be a way past the platform guard: a dry run that
// accepts what a real run refuses reports a bail that could never happen.
func TestSendBailout_RefusesUnusablePlatformInDryRun(t *testing.T) {
	sender := New("http://unused.invalid", 0, true)
	target := UserTarget{UserID: "user123", PageID: "page456"}

	if err := sender.SendBailout(context.Background(), target, "exit-form", nil); err == nil {
		t.Fatal("expected an error for an empty platform in dry-run mode, got nil")
	}
}

// TestBuildBailoutEvent_SyntheticEventContract verifies the pure function builds the correct event shape
// with user, account_id, page (deprecated alias), platform, and event fields as required by the contract
func TestBuildBailoutEvent_SyntheticEventContract(t *testing.T) {
	target := UserTarget{
		UserID:   "user123",
		PageID:   "page456",
		Platform: "whatsapp",
	}

	metadata := map[string]interface{}{
		"reason": "timeout",
	}

	event := buildBailoutEvent(target, "exit-form", metadata)

	// Marshal to JSON to verify all fields are present
	body, err := json.Marshal(event)
	if err != nil {
		t.Fatalf("Failed to marshal event: %v", err)
	}

	var jsonObj map[string]interface{}
	err = json.Unmarshal(body, &jsonObj)
	if err != nil {
		t.Fatalf("Failed to unmarshal event JSON: %v", err)
	}

	// Verify the three required conversation-identity fields
	if user, ok := jsonObj["user"]; !ok || user != "user123" {
		t.Errorf("Missing or incorrect 'user' field, got: %v", user)
	}

	if accountID, ok := jsonObj["account_id"]; !ok || accountID != "page456" {
		t.Errorf("Missing or incorrect 'account_id' field, got: %v", accountID)
	}

	if platform, ok := jsonObj["platform"]; !ok || platform != "whatsapp" {
		t.Errorf("Missing or incorrect 'platform' field, got: %v", platform)
	}

	// Verify page field is also present for backward compatibility
	if page, ok := jsonObj["page"]; !ok || page != "page456" {
		t.Errorf("Missing or incorrect 'page' field (deprecated alias), got: %v", page)
	}

	// Verify event structure
	if _, ok := jsonObj["event"]; !ok {
		t.Errorf("Missing 'event' field")
	}
}

// TestBuildBailoutEvent_UserListBail tests the pure function with a user_list bail where platform comes from the entry
func TestBuildBailoutEvent_UserListBail(t *testing.T) {
	target := UserTarget{
		UserID:   "user_a",
		PageID:   "page_a",
		Platform: "messenger",
	}

	event := buildBailoutEvent(target, "survey_b", map[string]interface{}{})

	// Verify all fields
	if event.User != "user_a" {
		t.Errorf("Expected user=user_a, got %s", event.User)
	}
	if event.AccountID != "page_a" {
		t.Errorf("Expected account_id=page_a, got %s", event.AccountID)
	}
	if event.Page != "page_a" {
		t.Errorf("Expected page=page_a, got %s", event.Page)
	}
	if event.Platform != "messenger" {
		t.Errorf("Expected platform=messenger, got %s", event.Platform)
	}
}

// A send that hangs times out as a failed attempt carrying its error, and the
// run goes on to the next user.
func TestSendBailouts_HungSendTimesOut(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		var event BailoutEvent
		json.Unmarshal(body, &event)
		if event.User == "hung" {
			select {
			case <-r.Context().Done():
			case <-time.After(5 * time.Second):
			}
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	sender := New(server.URL, 0, false)
	if sender.client.Timeout != sendTimeout {
		t.Fatalf("Expected the client to time out after %v, got %v", sendTimeout, sender.client.Timeout)
	}
	sender.client.Timeout = 50 * time.Millisecond

	users := []UserTarget{
		{UserID: "hung", PageID: "page1", Platform: "whatsapp", DestinationForm: "exit-form"},
		{UserID: "next", PageID: "page1", Platform: "whatsapp", DestinationForm: "exit-form"},
	}
	var attempts []Attempt
	start := time.Now()
	if err := sender.SendBailouts(context.Background(), users, nil, collect(&attempts)); err != nil {
		t.Fatalf("Expected the run to continue past a timed-out send, got %v", err)
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Errorf("Expected the hung send to time out quickly, took %v", elapsed)
	}

	if len(attempts) != 2 {
		t.Fatalf("Expected 2 attempts, got %d", len(attempts))
	}
	if attempts[0].Err == nil || !strings.Contains(attempts[0].Err.Error(), "Timeout") {
		t.Errorf("Expected the hung send to fail with a timeout, got %v", attempts[0].Err)
	}
	if attempts[1].Err != nil {
		t.Errorf("Expected the next send to succeed, got %v", attempts[1].Err)
	}
}
