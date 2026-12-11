package sender

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"github.com/vlab-research/exodus/platform"
	"github.com/vlab-research/fly/logging"
)

// BailoutEvent is sent to botserver to trigger a form bailout
type BailoutEvent struct {
	User      string       `json:"user"`
	AccountID string       `json:"account_id"`
	Page      string       `json:"page"` // Deprecated alias for account_id, kept for backward compatibility
	Platform  string       `json:"platform"`
	Event     *EventDetail `json:"event"`
}

// EventDetail contains the event type and value
type EventDetail struct {
	Type  string     `json:"type"`
	Value *BailValue `json:"value"`
}

// BailValue contains the destination form and optional metadata
type BailValue struct {
	Form     string                 `json:"form"`
	Metadata map[string]interface{} `json:"metadata,omitempty"`
}

// Sender handles posting bailout events to botserver
type Sender struct {
	botserverURL string
	client       *http.Client
	rateLimit    time.Duration // Delay between sends (e.g., 1 second)
	dryRun       bool
}

// UserTarget represents a user to be bailed
type UserTarget struct {
	UserID          string
	PageID          string
	Platform        string // messaging platform ('messenger' | 'whatsapp'), from the account's credential
	DestinationForm string // always set by caller; resolved before passing to sender
}

// sendTimeout bounds one POST. hermes answers /synthetic as soon as the event
// is queued for Kafka, in milliseconds. A send that hangs blocks the whole run,
// and readers call a run interrupted after 2 minutes without a saved attempt,
// so this must stay well under that.
const sendTimeout = 10 * time.Second

// New creates a new Sender instance
func New(botserverURL string, rateLimit time.Duration, dryRun bool) *Sender {
	return &Sender{
		botserverURL: botserverURL,
		client:       &http.Client{Timeout: sendTimeout},
		rateLimit:    rateLimit,
		dryRun:       dryRun,
	}
}

// buildBailoutEvent builds a BailoutEvent from a UserTarget and metadata
// This is a pure function for testability, with no side effects
func buildBailoutEvent(target UserTarget, destinationForm string, metadata map[string]interface{}) *BailoutEvent {
	return &BailoutEvent{
		User:      target.UserID,
		AccountID: target.PageID,
		Page:      target.PageID, // Deprecated alias, kept for backward compatibility
		Platform:  target.Platform,
		Event: &EventDetail{
			Type: "bailout",
			Value: &BailValue{
				Form:     destinationForm,
				Metadata: metadata,
			},
		},
	}
}

// SendBailout sends a single bailout event for the given UserTarget
func (s *Sender) SendBailout(ctx context.Context, target UserTarget, destinationForm string, metadata map[string]interface{}) error {
	// An event with no usable platform is worse than no event: the receiver falls
	// back to Messenger and a WhatsApp participant silently loses the form switch.
	if !platform.Valid(target.Platform) {
		return fmt.Errorf("refusing to bail user=%s on account_id=%s: platform %q is not a transport exodus can send on",
			target.UserID, target.PageID, target.Platform)
	}

	event := buildBailoutEvent(target, destinationForm, metadata)

	if s.dryRun {
		slog.Info("bailout dry run", append(targetAttrs(target), slog.String("form", destinationForm), slog.Int("metadata_keys", len(metadata)))...)
		return nil
	}

	// Marshal event to JSON
	body, err := json.Marshal(event)
	if err != nil {
		return fmt.Errorf("failed to marshal bailout event: %w", err)
	}

	// Create request with context
	req, err := http.NewRequestWithContext(ctx, "POST", s.botserverURL, bytes.NewBuffer(body))
	if err != nil {
		return fmt.Errorf("failed to create request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")

	// Send request
	resp, err := s.client.Do(req)
	if err != nil {
		return fmt.Errorf("failed to send bailout to botserver: %w", err)
	}
	defer resp.Body.Close()

	// Check response status
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("botserver returned non-200 status: %d", resp.StatusCode)
	}

	slog.Info("bailout sent", append(targetAttrs(target), slog.String("form", destinationForm))...)
	return nil
}

// Attempt is the outcome of one SendBailout. Err is nil when the send succeeded.
type Attempt struct {
	UserID      string
	PageID      string
	AttemptedAt time.Time
	Err         error
}

// SendBailouts sends to each user in turn, waiting rateLimit between sends, and
// reports every send, successful or not, to onAttempt as soon as it returns.
// It stops early when ctx is cancelled or when onAttempt returns an error, and
// returns that error; a failed send on its own does not stop it. It returns nil
// once every user has been attempted.
func (s *Sender) SendBailouts(ctx context.Context, users []UserTarget, metadata map[string]interface{}, onAttempt func(Attempt) error) error {
	for i, user := range users {
		select {
		case <-ctx.Done():
			return fmt.Errorf("context cancelled after %d of %d sends: %w", i, len(users), ctx.Err())
		default:
		}

		attemptedAt := time.Now()
		err := s.SendBailout(ctx, user, user.DestinationForm, metadata)
		if err != nil {
			slog.Warn("bailout failed", append(targetAttrs(user), logging.Err(err))...)
		}

		if err := onAttempt(Attempt{UserID: user.UserID, PageID: user.PageID, AttemptedAt: attemptedAt, Err: err}); err != nil {
			return fmt.Errorf("stopped after %d of %d sends: %w", i+1, len(users), err)
		}

		if i < len(users)-1 && s.rateLimit > 0 {
			select {
			case <-ctx.Done():
				return fmt.Errorf("context cancelled after %d of %d sends: %w", i+1, len(users), ctx.Err())
			case <-time.After(s.rateLimit):
			}
		}
	}

	return nil
}

// targetAttrs identifies a bail target by the conversation's ids.
func targetAttrs(t UserTarget) []any {
	return []any{
		slog.String("user_id", t.UserID),
		slog.String("account_id", t.PageID),
		slog.String("platform", t.Platform),
	}
}
