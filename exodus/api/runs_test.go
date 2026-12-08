package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/vlab-research/exodus/db"
	"github.com/vlab-research/exodus/types"
)

type runFixture struct {
	userID, bailID uuid.UUID
	defJSON        []byte
	mock           *mockDB
	server         *Server
}

func newRunFixture(t *testing.T) *runFixture {
	t.Helper()
	def := testBailDefinition()
	def.Conditions = simpleFormCondition("test-form")
	defJSON, _ := json.Marshal(def)

	f := &runFixture{userID: uuid.New(), bailID: uuid.New(), defJSON: defJSON}
	f.mock = &mockDB{
		bails: []*db.Bail{{
			ID: f.bailID, UserID: f.userID, Name: "b", Enabled: true,
			Definition: defJSON, DestinationForm: "exit-form",
		}},
		attemptCounts: map[uuid.UUID]db.AttemptCounts{},
		attempts:      map[uuid.UUID][]db.Attempt{},
	}
	f.server = New(f.mock)
	return f
}

// addRun adds an event for the fixture's bail. targeted nil makes a run that
// predates bail_attempts.
func (f *runFixture) addRun(eventType string, started time.Time, finished *time.Time, matched, bailed int, targeted *int, results string) *db.BailEvent {
	e := &db.BailEvent{
		ID: uuid.New(), BailID: &f.bailID, UserID: f.userID, BailName: "b",
		EventType: eventType, Timestamp: started, UsersMatched: matched, UsersBailed: bailed,
		DefinitionSnapshot: f.defJSON, UsersTargeted: targeted, FinishedAt: finished,
	}
	if results != "" {
		raw := json.RawMessage(results)
		e.ExecutionResults = &raw
	}
	f.mock.events = append(f.mock.events, e)
	return e
}

func (f *runFixture) get(t *testing.T, path string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, path, nil)
	rec := httptest.NewRecorder()
	f.server.Router().ServeHTTP(rec, req)
	return rec
}

func (f *runFixture) attemptsPath(eventID uuid.UUID, query string) string {
	p := "/users/" + f.userID.String() + "/bails/" + f.bailID.String() + "/events/" + eventID.String() + "/attempts"
	if query != "" {
		p += "?" + query
	}
	return p
}

func intp(n int) *int { return &n }

func decodeAttempts(t *testing.T, rec *httptest.ResponseRecorder) []map[string]interface{} {
	t.Helper()
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Attempts []map[string]interface{} `json:"attempts"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if body.Attempts == nil {
		t.Fatalf("attempts must be a list, got %s", rec.Body.String())
	}
	return body.Attempts
}

func TestGetRunAttempts_ReturnsRowsAndPassesPaging(t *testing.T) {
	f := newRunFixture(t)
	run := f.addRun("execution", time.Now(), nil, 3, 0, intp(3), "")
	at := time.Date(2026, 12, 4, 11, 0, 0, 0, time.UTC)
	reason := "botserver returned 500"
	f.mock.attempts[run.ID] = []db.Attempt{{UserID: "u1", PageID: "p1", AttemptedAt: at, Error: &reason}}

	rows := decodeAttempts(t, f.get(t, f.attemptsPath(run.ID, "status=failed&limit=50&offset=100")))

	if len(rows) != 1 || rows[0]["userid"] != "u1" || rows[0]["pageid"] != "p1" || rows[0]["error"] != reason ||
		rows[0]["attempted_at"] != "2026-12-04T11:00:00Z" {
		t.Errorf("unexpected rows %v", rows)
	}
	want := attemptsCall{run.ID, db.AttemptsFailed, 50, 100}
	if len(f.mock.attemptsCalls) != 1 || f.mock.attemptsCalls[0] != want {
		t.Errorf("GetAttempts calls = %+v, want [%+v]", f.mock.attemptsCalls, want)
	}
}

func TestGetRunAttempts_Defaults(t *testing.T) {
	f := newRunFixture(t)
	run := f.addRun("execution", time.Now(), nil, 3, 0, intp(3), "")

	rows := decodeAttempts(t, f.get(t, f.attemptsPath(run.ID, "")))

	if len(rows) != 0 {
		t.Errorf("want no rows, got %v", rows)
	}
	want := attemptsCall{run.ID, db.AttemptsAll, defaultAttemptsLimit, 0}
	if len(f.mock.attemptsCalls) != 1 || f.mock.attemptsCalls[0] != want {
		t.Errorf("GetAttempts calls = %+v, want [%+v]", f.mock.attemptsCalls, want)
	}
}

func TestGetRunAttempts_LegacyRunPagesThroughUserIDs(t *testing.T) {
	f := newRunFixture(t)
	run := f.addRun("execution", time.Now(), nil, 5, 4, nil, `{"user_ids": ["a", "b", "c", "d"]}`)

	tests := []struct {
		query string
		want  []string
	}{
		{"", []string{"a", "b", "c", "d"}},
		{"status=sent&limit=2", []string{"a", "b"}},
		{"status=sent&limit=2&offset=2", []string{"c", "d"}},
		{"limit=2&offset=3", []string{"d"}},
		{"offset=4", []string{}},
		{"status=failed", []string{}},
	}
	for _, tt := range tests {
		t.Run(tt.query, func(t *testing.T) {
			rows := decodeAttempts(t, f.get(t, f.attemptsPath(run.ID, tt.query)))
			if len(rows) != len(tt.want) {
				t.Fatalf("got %v, want %v", rows, tt.want)
			}
			for i, row := range rows {
				if row["userid"] != tt.want[i] || row["pageid"] != nil || row["attempted_at"] != nil || row["error"] != nil {
					t.Errorf("row %d = %v, want sent row for %s with null pageid and attempted_at", i, row, tt.want[i])
				}
			}
		})
	}
	if len(f.mock.attemptsCalls) != 0 {
		t.Errorf("a legacy run must not read bail_attempts, got %+v", f.mock.attemptsCalls)
	}
}

func TestGetRunAttempts_LegacyRunWithoutResultsIsEmpty(t *testing.T) {
	f := newRunFixture(t)
	run := f.addRun("execution", time.Now(), nil, 2, 2, nil, "")
	if rows := decodeAttempts(t, f.get(t, f.attemptsPath(run.ID, ""))); len(rows) != 0 {
		t.Errorf("got %v", rows)
	}
}

func TestGetRunAttempts_ErrorEventIsEmpty(t *testing.T) {
	f := newRunFixture(t)
	run := f.addRun("error", time.Now(), nil, 0, 0, nil, "")
	if rows := decodeAttempts(t, f.get(t, f.attemptsPath(run.ID, ""))); len(rows) != 0 {
		t.Errorf("got %v", rows)
	}
}

func TestGetRunAttempts_NotFound(t *testing.T) {
	f := newRunFixture(t)
	run := f.addRun("execution", time.Now(), nil, 1, 0, intp(1), "")

	otherBailID := uuid.New()
	f.mock.bails = append(f.mock.bails, &db.Bail{ID: otherBailID, UserID: f.userID, Definition: f.defJSON})
	otherRun := &db.BailEvent{ID: uuid.New(), BailID: &otherBailID, UserID: f.userID, EventType: "execution", DefinitionSnapshot: f.defJSON}
	f.mock.events = append(f.mock.events, otherRun)

	strangerBailID := uuid.New()
	f.mock.bails = append(f.mock.bails, &db.Bail{ID: strangerBailID, UserID: uuid.New(), Definition: f.defJSON})

	base := "/users/" + f.userID.String() + "/bails/"
	tests := []struct {
		name, path, code string
	}{
		{"unknown event", f.attemptsPath(uuid.New(), ""), "event_not_found"},
		{"event of another bail", f.attemptsPath(otherRun.ID, ""), "event_not_found"},
		{"unknown bail", base + uuid.New().String() + "/events/" + run.ID.String() + "/attempts", "bail_not_found"},
		{"another user's bail", base + strangerBailID.String() + "/events/" + run.ID.String() + "/attempts", "bail_not_found"},
		{"another user", "/users/" + uuid.New().String() + "/bails/" + f.bailID.String() + "/events/" + run.ID.String() + "/attempts", "bail_not_found"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			rec := f.get(t, tt.path)
			if rec.Code != http.StatusNotFound {
				t.Fatalf("status %d, want 404: %s", rec.Code, rec.Body.String())
			}
			var body ErrorResponse
			_ = json.Unmarshal(rec.Body.Bytes(), &body)
			if body.Error != tt.code {
				t.Errorf("error = %q, want %q", body.Error, tt.code)
			}
		})
	}
	if len(f.mock.attemptsCalls) != 0 {
		t.Errorf("no attempts may be read for a run the caller does not own, got %+v", f.mock.attemptsCalls)
	}
}

func TestGetRunAttempts_InvalidQuery(t *testing.T) {
	f := newRunFixture(t)
	run := f.addRun("execution", time.Now(), nil, 1, 0, intp(1), "")

	tests := []struct{ query, code string }{
		{"status=all", "invalid_status"},
		{"limit=0", "invalid_limit"},
		{"limit=1001", "invalid_limit"},
		{"limit=10abc", "invalid_limit"},
		{"offset=-1", "invalid_offset"},
		{"offset=x", "invalid_offset"},
	}
	for _, tt := range tests {
		t.Run(tt.query, func(t *testing.T) {
			rec := f.get(t, f.attemptsPath(run.ID, tt.query))
			var body ErrorResponse
			_ = json.Unmarshal(rec.Body.Bytes(), &body)
			if rec.Code != http.StatusBadRequest || body.Error != tt.code {
				t.Errorf("got %d %q, want 400 %q", rec.Code, body.Error, tt.code)
			}
		})
	}

	rec := f.get(t, "/users/"+f.userID.String()+"/bails/"+f.bailID.String()+"/events/not-a-uuid/attempts")
	if rec.Code != http.StatusBadRequest {
		t.Errorf("invalid event id: status %d, want 400", rec.Code)
	}
}

func TestGetBailEvents_RunProgress(t *testing.T) {
	f := newRunFixture(t)
	now := time.Now()
	finishedAt := now.Add(-time.Hour)
	finished := f.addRun("execution", now.Add(-2*time.Hour), &finishedAt, 10, 7, intp(8), "")
	running := f.addRun("execution", now.Add(-time.Hour), nil, 5, 0, intp(5), "")
	interrupted := f.addRun("execution", now.Add(-3*time.Hour), nil, 4339, 0, intp(4339), "")
	legacy := f.addRun("execution", now.Add(-4*time.Hour), &finishedAt, 10, 8, nil, `{"user_ids": ["a"]}`)
	errEvent := f.addRun("error", now.Add(-5*time.Hour), nil, 0, 0, nil, "")

	recent := now.Add(-10 * time.Second)
	old := now.Add(-time.Hour)
	f.mock.attemptCounts[finished.ID] = db.AttemptCounts{Sent: 7, Failed: 1, LastAttemptAt: &old}
	f.mock.attemptCounts[running.ID] = db.AttemptCounts{Sent: 2, LastAttemptAt: &recent}
	f.mock.attemptCounts[interrupted.ID] = db.AttemptCounts{Sent: 3589, LastAttemptAt: &old}

	rec := f.get(t, "/users/"+f.userID.String()+"/bails/"+f.bailID.String()+"/events")
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	var resp EventsListResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}

	if len(f.mock.attemptCountsCalls) != 1 {
		t.Fatalf("want one aggregate query, got %d", len(f.mock.attemptCountsCalls))
	}
	if got := f.mock.attemptCountsCalls[0]; len(got) != 3 {
		t.Errorf("only runs with attempt rows should be aggregated, got %v", got)
	}

	type want struct {
		status                           string
		bailed, sent, failed, notReached int
	}
	wants := map[uuid.UUID]want{
		finished.ID:    {types.RunFinished, 7, 7, 1, 0},
		running.ID:     {types.RunRunning, 2, 2, 0, 3},
		interrupted.ID: {types.RunInterrupted, 3589, 3589, 0, 750},
		legacy.ID:      {types.RunFinished, 8, 8, 0, 2},
	}
	for _, e := range resp.Events {
		if e.ID == errEvent.ID {
			if e.Status != nil || e.UsersSent != nil || e.UsersFailed != nil || e.UsersNotReached != nil {
				t.Errorf("error event must have null status and counts, got %+v", e.RunFields)
			}
			continue
		}
		w := wants[e.ID]
		if e.Status == nil || *e.Status != w.status || e.UsersBailed != w.bailed || *e.UsersSent != w.sent ||
			*e.UsersFailed != w.failed || *e.UsersNotReached != w.notReached {
			t.Errorf("event %s: got status=%v bailed=%d sent=%v failed=%v notReached=%v, want %+v",
				e.ID, deref(e.Status), e.UsersBailed, *e.UsersSent, *e.UsersFailed, *e.UsersNotReached, w)
		}
	}

	var raw struct {
		Events []map[string]interface{} `json:"events"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &raw)
	for _, key := range []string{"status", "finished_at", "users_targeted", "users_sent", "users_failed", "users_not_reached"} {
		if _, ok := raw.Events[0][key]; !ok {
			t.Errorf("event JSON lacks %q", key)
		}
	}
}

func TestListBails_LastEventRunProgress(t *testing.T) {
	f := newRunFixture(t)
	run := f.addRun("execution", time.Now().Add(-time.Hour), nil, 4339, 0, intp(4339), "")
	old := time.Now().Add(-time.Hour)
	f.mock.attemptCounts[run.ID] = db.AttemptCounts{Sent: 3589, LastAttemptAt: &old}

	rec := f.get(t, "/users/"+f.userID.String()+"/bails")
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	var resp BailsListResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	last := resp.Bails[0].LastEvent
	if last == nil || last.Status == nil || *last.Status != types.RunInterrupted || last.UsersBailed != 3589 ||
		*last.UsersNotReached != 750 || *last.UsersTargeted != 4339 {
		t.Errorf("unexpected last event %+v", last)
	}
	if len(f.mock.attemptCountsCalls) != 1 {
		t.Errorf("want one aggregate query, got %d", len(f.mock.attemptCountsCalls))
	}
}

func TestGetBail_LastEventRunProgress(t *testing.T) {
	f := newRunFixture(t)
	run := f.addRun("execution", time.Now(), nil, 5, 0, intp(5), "")
	f.addRun("execution", time.Now().Add(-time.Hour), nil, 5, 0, intp(5), "")
	recent := time.Now()
	f.mock.attemptCounts[run.ID] = db.AttemptCounts{Sent: 1, Failed: 1, LastAttemptAt: &recent}

	rec := f.get(t, "/users/"+f.userID.String()+"/bails/"+f.bailID.String())
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	var resp BailResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	last := resp.LastEvent
	if last == nil || last.ID != run.ID || *last.Status != types.RunRunning || *last.UsersFailed != 1 || *last.UsersNotReached != 3 {
		t.Errorf("unexpected last event %+v", last)
	}
	if len(f.mock.attemptCountsCalls) != 1 || len(f.mock.attemptCountsCalls[0]) != 1 || f.mock.attemptCountsCalls[0][0] != run.ID {
		t.Errorf("want counts for the latest run only, got %v", f.mock.attemptCountsCalls)
	}
}

func deref(s *string) string {
	if s == nil {
		return "<nil>"
	}
	return *s
}
