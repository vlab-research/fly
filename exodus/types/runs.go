package types

import "time"

// Run statuses. Nothing stores them: they are worked out on read by RunProgress.
const (
	RunFinished    = "finished"
	RunRunning     = "running"
	RunInterrupted = "interrupted"
)

// RunStaleAfter is how long an unfinished run can go without a saved attempt
// before it reads as interrupted. The executor saves attempts at least every
// 10 seconds (executor.attemptBatchInterval) and each send times out after 10
// seconds, so a live run is never this far behind; executor tests keep the
// save interval in step with it.
const RunStaleAfter = 2 * time.Minute

// RunRecord is the part of a bail_events row that run status and counts are
// worked out from.
type RunRecord struct {
	EventType    string
	Timestamp    time.Time
	FinishedAt   *time.Time
	UsersMatched int
	UsersBailed  int
	// UsersTargeted is set on every run written since attempts were recorded in
	// bail_attempts, and on no run before; null marks a run whose results are
	// the users_bailed column and execution_results.user_ids.
	UsersTargeted *int
}

// IsLegacy reports whether the run predates bail_attempts.
func (r RunRecord) IsLegacy() bool {
	return r.UsersTargeted == nil
}

// NeedsAttemptCounts reports whether RunProgress needs the run's attempt
// aggregate. A finished run's counts follow from its own row: the executor
// finishes a run only once every target was attempted and every attempt saved,
// with users_bailed set to the successes.
func (r RunRecord) NeedsAttemptCounts() bool {
	return r.EventType == "execution" && !r.IsLegacy() && r.FinishedAt == nil
}

// AttemptCounts aggregates a run's bail_attempts rows.
type AttemptCounts struct {
	Sent          int
	Failed        int
	LastAttemptAt *time.Time
}

// RunOutcome is a run's status and counts. Every field is nil for an error
// event, which is not a run, and UsersFailed is nil for a legacy run, whose
// failures were never recorded.
type RunOutcome struct {
	Status          *string
	UsersSent       *int
	UsersFailed     *int
	UsersNotReached *int
}

// RunProgress works out a run's status and counts at time now. counts is only
// read when run.NeedsAttemptCounts().
func RunProgress(run RunRecord, counts AttemptCounts, now time.Time) RunOutcome {
	switch {
	case run.EventType != "execution":
		return RunOutcome{}

	case run.IsLegacy():
		return RunOutcome{
			Status:          runStatusPtr(RunFinished),
			UsersSent:       countPtr(run.UsersBailed),
			UsersNotReached: countPtr(nonNegative(run.UsersMatched - run.UsersBailed)),
		}

	case !run.NeedsAttemptCounts():
		return RunOutcome{
			Status:          runStatusPtr(RunFinished),
			UsersSent:       countPtr(run.UsersBailed),
			UsersFailed:     countPtr(nonNegative(*run.UsersTargeted - run.UsersBailed)),
			UsersNotReached: countPtr(0),
		}
	}

	return RunOutcome{
		Status:          runStatusPtr(runStatus(run, counts, now)),
		UsersSent:       countPtr(counts.Sent),
		UsersFailed:     countPtr(counts.Failed),
		UsersNotReached: countPtr(nonNegative(*run.UsersTargeted - counts.Sent - counts.Failed)),
	}
}

func runStatus(run RunRecord, counts AttemptCounts, now time.Time) string {
	lastActivity := run.Timestamp
	if counts.LastAttemptAt != nil && counts.LastAttemptAt.After(lastActivity) {
		lastActivity = *counts.LastAttemptAt
	}
	if now.Sub(lastActivity) <= RunStaleAfter {
		return RunRunning
	}
	return RunInterrupted
}

func nonNegative(n int) int {
	if n < 0 {
		return 0
	}
	return n
}

func runStatusPtr(s string) *string { return &s }
func countPtr(n int) *int           { return &n }
