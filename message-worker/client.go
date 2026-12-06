package messageworker

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

type MessageSender interface {
	SendMessage(ctx context.Context, platformAccountID, userID string, message interface{}, platformContext json.RawMessage) (*SendMessageResponse, error)
	PassThreadControl(ctx context.Context, userID, platformAccountID, targetAppID, metadata string) error
}

type SendMessageResponse struct {
	MessageID string `json:"message_id"`
	Success   bool   `json:"success"`
	Error     string `json:"error,omitempty"`
}

type PlatformError struct {
	StatusCode int
	Message    string
	Retriable  bool

	// RetryAfter is the platform's own instruction for how long to wait before
	// retrying (an HTTP Retry-After header). Zero means it gave none.
	RetryAfter time.Duration
}

// retryAfterOf returns the RetryAfter carried by a *PlatformError in err's
// chain, or zero.
func retryAfterOf(err error) time.Duration {
	var platformErr *PlatformError
	if errors.As(err, &platformErr) {
		return platformErr.RetryAfter
	}
	return 0
}

func (e *PlatformError) Error() string {
	return fmt.Sprintf("platform API error (status %d): %s", e.StatusCode, e.Message)
}
