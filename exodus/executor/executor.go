package executor

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/vlab-research/exodus/db"
	"github.com/vlab-research/exodus/platform"
	"github.com/vlab-research/exodus/query"
	"github.com/vlab-research/exodus/sender"
	"github.com/vlab-research/exodus/types"
	"github.com/vlab-research/fly/logging"
)

// BailStore defines the database operations needed for bail execution
type BailStore interface {
	GetEnabledBails(ctx context.Context) ([]*db.Bail, error)
	GetLastSuccessfulExecution(ctx context.Context, bailID uuid.UUID) (*time.Time, error)
	RecordEvent(ctx context.Context, event *db.BailEvent) error
	StartRun(ctx context.Context, event *db.BailEvent, finished bool) error
	RecordAttempts(ctx context.Context, runID uuid.UUID, attempts []db.Attempt) error
	FinishRun(ctx context.Context, runID uuid.UUID, usersBailed int) error
	GetMessagingCredentials(ctx context.Context, pageids []string) (map[string]platform.Credential, error)
}

// QueryExecutor defines the interface for executing SQL queries
type QueryExecutor interface {
	Query(ctx context.Context, sql string, args ...interface{}) ([]map[string]interface{}, error)
}

// BailSender defines the interface for sending bailouts
type BailSender interface {
	SendBailouts(ctx context.Context, users []sender.UserTarget, metadata map[string]interface{}, onAttempt func(sender.Attempt) error) error
}

// Executor runs bail execution loop
type Executor struct {
	store  BailStore
	query  QueryExecutor
	sender BailSender
	limit  int // Max users per bail

	batchRows     int
	batchInterval time.Duration
	saveTimeout   time.Duration
}

// New creates a new Executor instance
func New(store BailStore, queryExec QueryExecutor, snd BailSender, limit int) *Executor {
	return &Executor{
		store:  store,
		query:  queryExec,
		sender: snd,
		limit:  limit,

		batchRows:     attemptBatchRows,
		batchInterval: attemptBatchInterval,
		saveTimeout:   attemptSaveTimeout,
	}
}

// Run executes all enabled bails once (for CronJob mode)
// Returns an error only for critical system failures that should stop execution.
// Individual bail errors are logged and recorded but don't stop processing other bails.
func (e *Executor) Run(ctx context.Context) error {
	now := time.Now()
	slog.Debug("bail execution run started", slog.Time("now", now))

	// Load enabled bails
	bails, err := e.store.GetEnabledBails(ctx)
	if err != nil {
		return fmt.Errorf("failed to load enabled bails: %w", err)
	}

	tick := tickSummary{BailsSeen: len(bails)}
	defer func() { tick.log(time.Since(now)) }()

	// Process each bail with error isolation
	for _, bail := range bails {
		// Check for context cancellation
		select {
		case <-ctx.Done():
			return fmt.Errorf("execution cancelled: %w", ctx.Err())
		default:
		}

		// Process bail with panic recovery
		outcome, err := e.processBail(ctx, bail, now)
		tick.add(outcome, err)
		if err != nil {
			// A failed execution stays at error: the reason may exist nowhere else.
			slog.Error("bail execution failed", append(bailAttrs(bail), logging.Err(err))...)
			// Continue processing other bails
		}
	}

	return nil
}

// processBail handles a single bail with error recovery
func (e *Executor) processBail(ctx context.Context, dbBail *db.Bail, now time.Time) (outcome bailOutcome, err error) {
	var batch *attemptBatcher

	// Panic recovery to ensure one bad bail doesn't crash the entire executor
	defer func() {
		if r := recover(); r != nil {
			panicErr := fmt.Errorf("panic during bail execution: %v", r)
			slog.Error("bail panicked", append(bailAttrs(dbBail), slog.Any("panic", fmt.Sprint(r)), logging.Stack())...)

			// The run stays unfinished, but what was sent is still recorded.
			if batch != nil {
				batch.stop()
				if flushErr := batch.flush(); flushErr != nil {
					slog.Error("saving attempts after panic failed", append(bailAttrs(dbBail), logging.Err(flushErr))...)
				}
			}

			if recordErr := e.recordError(dbBail, panicErr); recordErr != nil {
				err = fmt.Errorf("%w (also failed to record panic: %v)", panicErr, recordErr)
			} else {
				err = panicErr
			}
		}
	}()

	slog.Debug("processing bail", bailAttrs(dbBail)...)

	// Parse the bail definition from JSON
	var bailDef types.BailDefinition
	if err := json.Unmarshal(dbBail.Definition, &bailDef); err != nil {
		err := fmt.Errorf("failed to parse bail definition: %w", err)
		e.recordError(dbBail, err)
		return outcome, err
	}

	// Validate the definition
	if err := bailDef.Validate(); err != nil {
		err := fmt.Errorf("invalid bail definition: %w", err)
		e.recordError(dbBail, err)
		return outcome, err
	}

	// Get last execution time
	lastExecution, err := e.store.GetLastSuccessfulExecution(ctx, dbBail.ID)
	if err != nil {
		err := fmt.Errorf("failed to get last execution time: %w", err)
		e.recordError(dbBail, err)
		return outcome, err
	}

	// Check if should execute based on timing
	ready, err := shouldExecute(&bailDef.Execution, now, lastExecution)
	if err != nil {
		err := fmt.Errorf("timing check failed: %w", err)
		e.recordError(dbBail, err)
		return outcome, err
	}
	if !ready {
		slog.Debug("bail not ready", bailAttrs(dbBail)...)
		return outcome, nil
	}

	outcome.ready = true
	slog.Debug("bail ready", bailAttrs(dbBail)...)

	// Branch on bail type: conditions-based or user_list-based
	bailType := bailDef.Type
	if bailType == "" {
		bailType = "conditions" // backward compatibility
	}

	// Query users matching bail conditions
	users, skipped, err := e.queryUsers(ctx, dbBail, &bailDef, bailType)
	if err != nil {
		err := fmt.Errorf("failed to query users: %w", err)
		e.recordError(dbBail, err)
		return outcome, err
	}

	users = dedupeTargets(users)
	usersMatched := len(users)
	slog.Debug("users matched", append(bailAttrs(dbBail), slog.Int("users_matched", usersMatched), slog.Int("skipped", len(skipped)))...)

	// A run that matched and skipped no one leaves no record; otherwise every
	// immediate bail would write a row every minute.
	if usersMatched == 0 && len(skipped) == 0 {
		slog.Debug("bail matched no users", bailAttrs(dbBail)...)
		return outcome, nil
	}

	usersToProcess := capTargets(users, e.limit)
	if len(usersToProcess) < usersMatched {
		slog.Info("bail capped", append(bailAttrs(dbBail), slog.Int("users_matched", usersMatched), slog.Int("users_targeted", len(usersToProcess)))...)
	}

	run, err := newRun(dbBail, &bailDef, usersMatched, len(usersToProcess), skipped)
	if err != nil {
		return outcome, err
	}

	// The run row is written before the first send, so a run killed partway
	// still counts as this bail's run and still shows what it sent.
	allSkipped := len(usersToProcess) == 0
	if err := e.store.StartRun(ctx, run, allSkipped); err != nil {
		err := fmt.Errorf("failed to start run: %w", err)
		e.recordError(dbBail, err)
		return outcome, err
	}
	if allSkipped {
		slog.Info("bail reached no one", append(bailAttrs(dbBail), slog.Int("skipped", len(skipped)))...)
		return outcome, nil
	}

	batch = newAttemptBatcher(ctx, func(ctx context.Context, attempts []db.Attempt) error {
		return e.store.RecordAttempts(ctx, run.ID, attempts)
	}, e.batchRows, e.saveTimeout)
	batch.start(e.batchInterval)
	sendErr := e.sender.SendBailouts(ctx, usersToProcess, bailDef.Action.Metadata, batch.add)
	batch.stop()
	if flushErr := batch.flush(); flushErr != nil {
		slog.Error("final save of attempts failed", append(bailAttrs(dbBail), logging.Err(flushErr))...)
	}
	succeeded, unsaved := batch.counts()
	outcome.bailed = succeeded

	// A run finishes when every target was attempted and every attempt is
	// saved, even if a save failed on the way or ctx was cancelled after the
	// last send. Anything else is left unfinished, so it reads as interrupted.
	complete := sendErr == nil && unsaved == 0
	if !complete {
		if saveErr := batch.saveFailed(); saveErr != nil {
			err := fmt.Errorf("stopped sending after attempts could not be saved (%d unsaved): %w", unsaved, saveErr)
			e.recordError(dbBail, err)
			return outcome, err
		}
		return outcome, fmt.Errorf("run %s interrupted with %d of %d bailed: %w", run.ID, succeeded, len(usersToProcess), sendErr)
	}

	finishCtx, cancel := context.WithTimeout(context.Background(), e.saveTimeout)
	defer cancel()
	if err := e.store.FinishRun(finishCtx, run.ID, succeeded); err != nil {
		return outcome, fmt.Errorf("failed to finish run %s: %w", run.ID, err)
	}

	slog.Info("bail run finished", append(bailAttrs(dbBail),
		slog.Int("users_matched", usersMatched),
		slog.Int("users_targeted", len(usersToProcess)),
		slog.Int("users_bailed", succeeded),
		slog.Int("users_failed", len(usersToProcess)-succeeded))...)
	return outcome, nil
}

// dedupeTargets drops repeated (userid, pageid) pairs, keeping the first, so
// a conversation listed twice is sent to once.
func dedupeTargets(users []sender.UserTarget) []sender.UserTarget {
	type conversation struct{ userid, pageid string }
	seen := make(map[conversation]struct{}, len(users))
	kept := make([]sender.UserTarget, 0, len(users))
	for _, u := range users {
		key := conversation{u.UserID, u.PageID}
		if _, ok := seen[key]; ok {
			continue
		}
		seen[key] = struct{}{}
		kept = append(kept, u)
	}
	return kept
}

// capTargets keeps the first limit targets; a limit of 0 or less keeps all.
func capTargets(users []sender.UserTarget, limit int) []sender.UserTarget {
	if limit > 0 && len(users) > limit {
		return users[:limit]
	}
	return users
}

// newRun builds the run record written before the first send. usersMatched
// counts resolved targets before the cap and usersTargeted after it; skipped
// targets are kept in execution_results, which is null when there are none.
func newRun(dbBail *db.Bail, bailDef *types.BailDefinition, usersMatched, usersTargeted int, skipped []platform.Skipped) (*db.BailEvent, error) {
	defJSON, err := json.Marshal(bailDef)
	if err != nil {
		return nil, fmt.Errorf("failed to marshal bail definition for run: %w", err)
	}

	var executionResults *json.RawMessage
	if len(skipped) > 0 {
		raw, err := json.Marshal(map[string]interface{}{"skipped": skipped})
		if err != nil {
			return nil, fmt.Errorf("failed to marshal skipped targets for run: %w", err)
		}
		msg := json.RawMessage(raw)
		executionResults = &msg
	}

	return &db.BailEvent{
		BailID:             &dbBail.ID,
		UserID:             dbBail.UserID,
		BailName:           dbBail.Name,
		EventType:          "execution",
		UsersMatched:       usersMatched,
		UsersTargeted:      &usersTargeted,
		DefinitionSnapshot: defJSON,
		ExecutionResults:   executionResults,
	}, nil
}

// queryUsers returns the conversations this bail should reach, plus the targets
// it could not resolve to a transport.
// For "conditions" type bails, it builds and executes a SQL query
// For "user_list" type bails, it resolves the listed accounts against the owner's credentials,
// first narrowing the list to the entries matching the conditions when it has any
func (e *Executor) queryUsers(ctx context.Context, dbBail *db.Bail, bailDef *types.BailDefinition, bailType string) (users []sender.UserTarget, skipped []platform.Skipped, err error) {
	if bailType == "user_list" {
		if bailDef.UserList == nil {
			return nil, nil, fmt.Errorf("user_list is nil for user_list-type bail")
		}
		list := bailDef.UserList
		if bailDef.Conditions != nil {
			list, err = e.matchingEntries(ctx, dbBail, bailDef)
			if err != nil {
				return nil, nil, err
			}
			if len(list.Users) == 0 {
				return nil, nil, nil
			}
		}
		slog.Debug("resolving user_list targets", bailAttrs(dbBail)...)
		return e.resolveUserList(ctx, dbBail, list)
	}

	// Handle conditions-based bails: execute SQL query
	// Build SQL query from bail definition
	sql, params, err := query.BuildQuery(bailDef, dbBail.UserID)
	if err != nil {
		return nil, nil, fmt.Errorf("failed to build query: %w", err)
	}

	slog.Debug("executing bail query", bailAttrs(dbBail)...)

	// Execute query
	rows, err := e.query.Query(ctx, sql, params...)
	if err != nil {
		return nil, nil, fmt.Errorf("failed to execute query: %w", err)
	}

	// Convert results to UserTarget structs with resolved destination form
	for _, row := range rows {
		userID, ok := row["userid"].(string)
		if !ok {
			slog.Warn("query row skipped: userid is not a string", append(bailAttrs(dbBail), slog.String("type", fmt.Sprintf("%T", row["userid"])))...)
			continue
		}

		pageID, ok := row["pageid"].(string)
		if !ok {
			slog.Warn("query row skipped: pageid is not a string", append(bailAttrs(dbBail), slog.String("type", fmt.Sprintf("%T", row["pageid"])))...)
			continue
		}

		// The query's INNER JOIN already guarantees a messaging credential per row,
		// so an unresolvable platform means the query changed underneath the
		// executor. That is a defect in this binary, not a property of one target,
		// and it fails the whole bail rather than quietly reaching fewer people.
		transport, ok := row["platform"].(string)
		if !ok || !platform.Valid(transport) {
			return nil, nil, fmt.Errorf("query returned an unusable platform %v (%T) for user=%s account_id=%s",
				row["platform"], row["platform"], userID, pageID)
		}

		users = append(users, sender.UserTarget{
			UserID:          userID,
			PageID:          pageID,
			Platform:        transport,
			DestinationForm: bailDef.Action.DestinationForm,
		})
	}

	return users, nil, nil
}

// matchingEntries narrows a user_list bail's list to the entries whose
// conversation matches its conditions right now. Each kept entry carries its own
// destination, so the result goes through resolveUserList like an unfiltered list.
func (e *Executor) matchingEntries(ctx context.Context, dbBail *db.Bail, bailDef *types.BailDefinition) (*types.UserList, error) {
	sql, params, err := query.BuildQueryForUsers(bailDef, dbBail.UserID, bailDef.UserList.Users)
	if err != nil {
		return nil, fmt.Errorf("failed to build query: %w", err)
	}

	slog.Debug("executing user_list condition query", bailAttrs(dbBail)...)
	rows, err := e.query.Query(ctx, sql, params...)
	if err != nil {
		return nil, fmt.Errorf("failed to execute query: %w", err)
	}

	return &types.UserList{Users: filterUserList(bailDef.UserList.Users, rows)}, nil
}

// filterUserList keeps the entries whose (userid, pageid) appears in rows, in
// list order.
func filterUserList(entries []types.UserListEntry, rows []map[string]interface{}) []types.UserListEntry {
	type conversation struct{ userid, pageid string }
	matched := make(map[conversation]struct{}, len(rows))
	for _, row := range rows {
		userID, _ := row["userid"].(string)
		pageID, _ := row["pageid"].(string)
		matched[conversation{userID, pageID}] = struct{}{}
	}

	kept := make([]types.UserListEntry, 0, len(matched))
	for _, entry := range entries {
		if _, ok := matched[conversation{entry.UserID, entry.PageID}]; ok {
			kept = append(kept, entry)
		}
	}
	return kept
}

// resolveUserList turns a bail's listed users into targets, resolving each
// account's transport from the owner's credentials. Each entry's shortcode
// becomes the destination form for that user.
func (e *Executor) resolveUserList(ctx context.Context, dbBail *db.Bail, ul *types.UserList) ([]sender.UserTarget, []platform.Skipped, error) {
	targets := make([]platform.Target, len(ul.Users))
	pageids := make([]string, 0, len(ul.Users))
	seen := make(map[string]struct{}, len(ul.Users))

	for i, entry := range ul.Users {
		targets[i] = platform.Target{
			UserID:          entry.UserID,
			PageID:          entry.PageID,
			DestinationForm: entry.Shortcode,
		}
		if _, ok := seen[entry.PageID]; !ok {
			seen[entry.PageID] = struct{}{}
			pageids = append(pageids, entry.PageID)
		}
	}

	creds, err := e.store.GetMessagingCredentials(ctx, pageids)
	if err != nil {
		return nil, nil, fmt.Errorf("failed to load messaging credentials: %w", err)
	}

	resolved, skipped := platform.Resolve(targets, creds, dbBail.UserID)

	users := make([]sender.UserTarget, len(resolved))
	for i, r := range resolved {
		users[i] = sender.UserTarget{
			UserID:          r.UserID,
			PageID:          r.PageID,
			Platform:        r.Platform,
			DestinationForm: r.DestinationForm,
		}
	}

	return users, skipped, nil
}

// recordError records a failed bail execution event.
// Returns an error if the DB write fails (so callers can include it in their own error).
// It writes on its own context: the errors worth recording include those that
// happen while the run's context is being cancelled.
func (e *Executor) recordError(dbBail *db.Bail, execErr error) error {
	ctx, cancel := context.WithTimeout(context.Background(), e.saveTimeout)
	defer cancel()

	errorJSON, err := json.Marshal(map[string]string{"message": execErr.Error()})
	if err != nil {
		return fmt.Errorf("failed to encode error event: %w", err)
	}
	errorRaw := json.RawMessage(errorJSON)

	defJSON := json.RawMessage("{}")
	if dbBail.Definition != nil {
		defJSON = dbBail.Definition
	}

	event := &db.BailEvent{
		BailID:             &dbBail.ID,
		UserID:             dbBail.UserID,
		BailName:           dbBail.Name,
		EventType:          "error",
		UsersMatched:       0,
		UsersBailed:        0,
		DefinitionSnapshot: defJSON,
		Error:              &errorRaw,
	}

	if err := e.store.RecordEvent(ctx, event); err != nil {
		slog.Warn("recording error event failed", append(bailAttrs(dbBail), logging.Err(err))...)
		return fmt.Errorf("failed to record error event: %w", err)
	}
	return nil
}

// bailOutcome is what one bail contributed to a tick.
type bailOutcome struct {
	ready  bool
	bailed int
}

// tickSummary is the one info line of a run: what the tick saw and did.
type tickSummary struct {
	BailsSeen   int
	Ready       int
	UsersBailed int
	Errors      int
}

func (t *tickSummary) add(o bailOutcome, err error) {
	if o.ready {
		t.Ready++
	}
	t.UsersBailed += o.bailed
	if err != nil {
		t.Errors++
	}
}

func (t tickSummary) attrs(d time.Duration) []any {
	return []any{
		slog.Int("bails_seen", t.BailsSeen),
		slog.Int("ready", t.Ready),
		slog.Int("users_bailed", t.UsersBailed),
		slog.Int("errors", t.Errors),
		slog.Int64("duration_ms", d.Milliseconds()),
	}
}

func (t tickSummary) log(d time.Duration) {
	slog.Info("bail tick", t.attrs(d)...)
}

// bailAttrs identifies a bail in a log line by id and name, never by its
// definition.
func bailAttrs(b *db.Bail) []any {
	return []any{slog.String("bail_id", b.ID.String()), slog.String("bail_name", b.Name)}
}
