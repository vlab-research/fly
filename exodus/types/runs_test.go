package types

import (
	"testing"
	"time"
)

func TestRunProgress(t *testing.T) {
	start := time.Date(2026, 12, 4, 11, 0, 0, 0, time.UTC)
	at := func(d time.Duration) *time.Time { v := start.Add(d); return &v }
	n := func(v int) *int { return &v }

	type want struct {
		status                   string // "" means null
		sent, failed, notReached int
		failedNull               bool
		countsNull               bool
	}

	tests := []struct {
		name   string
		run    RunRecord
		counts AttemptCounts
		now    time.Time
		want   want
	}{
		{
			name:   "finished run is counted from its own row, not its attempts",
			run:    RunRecord{EventType: "execution", Timestamp: start, FinishedAt: at(time.Minute), UsersMatched: 10, UsersBailed: 7, UsersTargeted: n(8)},
			counts: AttemptCounts{Sent: 99, Failed: 99},
			now:    start.Add(time.Hour),
			want:   want{status: RunFinished, sent: 7, failed: 1, notReached: 0},
		},
		{
			name: "finished at insert with nothing to send",
			run:  RunRecord{EventType: "execution", Timestamp: start, FinishedAt: &start, UsersTargeted: n(0)},
			now:  start.Add(time.Hour),
			want: want{status: RunFinished},
		},
		{
			name:   "unfinished with a recent attempt is running",
			run:    RunRecord{EventType: "execution", Timestamp: start, UsersMatched: 4339, UsersTargeted: n(4339)},
			counts: AttemptCounts{Sent: 3000, Failed: 10, LastAttemptAt: at(time.Hour)},
			now:    start.Add(time.Hour + RunStaleAfter),
			want:   want{status: RunRunning, sent: 3000, failed: 10, notReached: 1329},
		},
		{
			name:   "unfinished with a stale last attempt is interrupted",
			run:    RunRecord{EventType: "execution", Timestamp: start, UsersMatched: 4339, UsersTargeted: n(4339)},
			counts: AttemptCounts{Sent: 3589, LastAttemptAt: at(time.Hour)},
			now:    start.Add(time.Hour + RunStaleAfter + time.Second),
			want:   want{status: RunInterrupted, sent: 3589, notReached: 750},
		},
		{
			name: "just started with no attempts saved yet is running",
			run:  RunRecord{EventType: "execution", Timestamp: start, UsersMatched: 5, UsersTargeted: n(5)},
			now:  start.Add(30 * time.Second),
			want: want{status: RunRunning, notReached: 5},
		},
		{
			name: "no attempts and a stale start is interrupted",
			run:  RunRecord{EventType: "execution", Timestamp: start, UsersMatched: 5, UsersTargeted: n(5)},
			now:  start.Add(RunStaleAfter + time.Second),
			want: want{status: RunInterrupted, notReached: 5},
		},
		{
			name:   "an attempt stamped before the run start does not make it stale",
			run:    RunRecord{EventType: "execution", Timestamp: start, UsersMatched: 5, UsersTargeted: n(5)},
			counts: AttemptCounts{Sent: 1, LastAttemptAt: at(-time.Hour)},
			now:    start.Add(time.Minute),
			want:   want{status: RunRunning, sent: 1, notReached: 4},
		},
		{
			name:   "not reached is counted against targeted, not matched",
			run:    RunRecord{EventType: "execution", Timestamp: start, UsersMatched: 200, UsersTargeted: n(100)},
			counts: AttemptCounts{Sent: 60, LastAttemptAt: at(time.Minute)},
			now:    start.Add(2 * time.Minute),
			want:   want{status: RunRunning, sent: 60, notReached: 40},
		},
		{
			name:   "more attempts than targeted never gives negative not reached",
			run:    RunRecord{EventType: "execution", Timestamp: start, UsersMatched: 2, UsersTargeted: n(2)},
			counts: AttemptCounts{Sent: 3, LastAttemptAt: at(time.Minute)},
			now:    start.Add(2 * time.Minute),
			want:   want{status: RunRunning, sent: 3},
		},
		{
			name: "legacy run is finished and counted from users_bailed",
			run:  RunRecord{EventType: "execution", Timestamp: start, FinishedAt: &start, UsersMatched: 10, UsersBailed: 8},
			now:  start.Add(time.Hour),
			want: want{status: RunFinished, sent: 8, notReached: 2, failedNull: true},
		},
		{
			name: "legacy run without finished_at is still finished",
			run:  RunRecord{EventType: "execution", Timestamp: start, UsersMatched: 3, UsersBailed: 3},
			now:  start.Add(10 * time.Hour),
			want: want{status: RunFinished, sent: 3, failedNull: true},
		},
		{
			name: "error event has no status or counts",
			run:  RunRecord{EventType: "error", Timestamp: start},
			now:  start.Add(time.Hour),
			want: want{countsNull: true},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := RunProgress(tt.run, tt.counts, tt.now)

			if tt.want.countsNull {
				if got.Status != nil || got.UsersSent != nil || got.UsersFailed != nil || got.UsersNotReached != nil {
					t.Fatalf("want every field null, got %+v", got)
				}
				return
			}

			if got.Status == nil || *got.Status != tt.want.status {
				t.Errorf("status = %v, want %q", deref(got.Status), tt.want.status)
			}
			if got.UsersSent == nil || *got.UsersSent != tt.want.sent {
				t.Errorf("sent = %v, want %d", got.UsersSent, tt.want.sent)
			}
			if tt.want.failedNull {
				if got.UsersFailed != nil {
					t.Errorf("failed = %d, want null", *got.UsersFailed)
				}
			} else if got.UsersFailed == nil || *got.UsersFailed != tt.want.failed {
				t.Errorf("failed = %v, want %d", got.UsersFailed, tt.want.failed)
			}
			if got.UsersNotReached == nil || *got.UsersNotReached != tt.want.notReached {
				t.Errorf("not reached = %v, want %d", got.UsersNotReached, tt.want.notReached)
			}
		})
	}
}

func TestNeedsAttemptCounts(t *testing.T) {
	now := time.Now()
	n := 3
	for _, tc := range []struct {
		name string
		run  RunRecord
		want bool
	}{
		{"unfinished new run", RunRecord{EventType: "execution", UsersTargeted: &n}, true},
		{"finished new run", RunRecord{EventType: "execution", UsersTargeted: &n, FinishedAt: &now}, false},
		{"legacy run", RunRecord{EventType: "execution"}, false},
		{"error event", RunRecord{EventType: "error", UsersTargeted: &n}, false},
	} {
		if got := tc.run.NeedsAttemptCounts(); got != tc.want {
			t.Errorf("%s: got %v, want %v", tc.name, got, tc.want)
		}
	}
}

func deref(s *string) string {
	if s == nil {
		return "<nil>"
	}
	return *s
}

func TestBailEventValidation_UsersTargeted(t *testing.T) {
	valid := func(targeted *int) BailEvent {
		return BailEvent{
			UserID:       [16]byte{1},
			BailName:     "b",
			EventType:    "execution",
			UsersMatched: 10,
			RunFields:    RunFields{UsersTargeted: targeted},
			DefinitionSnapshot: BailDefinition{
				Conditions: &Condition{simple: &SimpleCondition{Type: "state", Value: strPtr("WAITING")}},
				Execution:  Execution{Timing: "immediate"},
				Action:     Action{DestinationForm: "exit"},
			},
		}
	}
	n := func(v int) *int { return &v }

	for _, tc := range []struct {
		name     string
		targeted *int
		wantErr  bool
	}{
		{"unset", nil, false},
		{"below matched", n(5), false},
		{"equal to matched", n(10), false},
		{"above matched", n(11), true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := valid(tc.targeted)
			if err := e.Validate(); (err != nil) != tc.wantErr {
				t.Errorf("Validate() = %v, wantErr %v", err, tc.wantErr)
			}
		})
	}
}
