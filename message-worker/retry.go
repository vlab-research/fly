package messageworker

import (
	"context"
	"errors"
	"math/rand/v2"
	"syscall"
	"time"
)

// RetryConfig defines retry behavior
type RetryConfig struct {
	MaxAttempts    int
	InitialBackoff time.Duration
	MaxBackoff     time.Duration

	// MaxElapsed caps the total time spent retrying, across all attempts.
	// Zero means only MaxAttempts bounds it.
	//
	// It exists because attempts and duration are not interchangeable under
	// exponential backoff: with a doubling delay, one extra attempt can add
	// more wall-clock time than every previous attempt combined. Sizing a
	// retry against a downstream cooldown means bounding the time, and letting
	// the attempt count fall out.
	MaxElapsed time.Duration

	// sleep waits between attempts; nil is a real sleep. Tests replace it.
	sleep func(ctx context.Context, d time.Duration) error
	// random returns a number in [0, 1) for jitter; nil is math/rand/v2.
	random func() float64
}

// maxUnbudgetedRetryAfter bounds a Retry-After when MaxElapsed is unset, so a
// provider answering "come back tomorrow" cannot park a worker for a day.
const maxUnbudgetedRetryAfter = 5 * time.Minute

// DefaultRetryConfig returns the default retry configuration for message sending
func DefaultRetryConfig() RetryConfig {
	return RetryConfig{
		MaxAttempts:    3,
		InitialBackoff: 100 * time.Millisecond,
		MaxBackoff:     1 * time.Second,
	}
}

// IsRetriable determines if an error should trigger a retry
func IsRetriable(err error) bool {
	if err == nil {
		return false
	}

	// Check for context errors (not retriable)
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return false
	}

	// Check for network errors (retriable)
	if errors.Is(err, syscall.ECONNREFUSED) || errors.Is(err, syscall.ECONNRESET) {
		return true
	}

	// Check for platform-specific errors
	var platformErr *PlatformError
	if errors.As(err, &platformErr) {
		return platformErr.Retriable
	}

	// Default to non-retriable for unknown errors
	return false
}

// GetErrorCode extracts an error code from an error
func GetErrorCode(err error) string {
	if err == nil {
		return ""
	}

	var platformErr *PlatformError
	if errors.As(err, &platformErr) {
		return platformErr.Message
	}

	return "UNKNOWN"
}

// RetryWithBackoff executes a function with exponential backoff retry logic
func RetryWithBackoff(ctx context.Context, config RetryConfig, fn func() error) (int, error) {
	var lastErr error
	backoff := config.InitialBackoff
	sleep := config.sleep
	if sleep == nil {
		sleep = sleepCtx
	}
	random := config.random
	if random == nil {
		random = rand.Float64
	}
	started := time.Now()

	// Counted rather than derived from the loop variable: every break below
	// exits early, and the caller is told how many attempts actually happened.
	attempts := 0

	for attempt := 1; attempt <= config.MaxAttempts; attempt++ {
		attempts = attempt
		err := fn()
		if err == nil {
			return attempt, nil
		}

		lastErr = err

		// Don't retry if error is not retriable or if this was the last attempt
		if !IsRetriable(err) || attempt == config.MaxAttempts {
			break
		}

		retryAfter := retryAfterOf(err)
		if config.MaxElapsed == 0 && retryAfter > maxUnbudgetedRetryAfter {
			retryAfter = maxUnbudgetedRetryAfter
		}
		wait := nextWait(backoff, retryAfter, random())

		// Stop if the next sleep would exceed the time budget. Checked before
		// sleeping rather than after, so the budget is a ceiling on total time
		// rather than something we discover we have overshot.
		if config.MaxElapsed > 0 && time.Since(started)+wait > config.MaxElapsed {
			break
		}

		if err := sleep(ctx, wait); err != nil {
			return attempt, err
		}
		// Double the backoff for next attempt, but cap at MaxBackoff
		backoff *= 2
		if backoff > config.MaxBackoff {
			backoff = config.MaxBackoff
		}
	}

	return attempts, lastErr
}

// nextWait is how long to sleep before the next attempt: the backoff ladder's
// delay with equal jitter (somewhere between half and all of it), so senders
// that failed together do not retry together; or the platform's Retry-After
// when that is longer, since retrying before it is spent only earns another
// rejection. Retry-After does not move the ladder, is not jittered and is not
// capped by MaxBackoff; MaxElapsed, or maxUnbudgetedRetryAfter without one,
// bounds it. r is in [0, 1).
func nextWait(backoff, retryAfter time.Duration, r float64) time.Duration {
	half := backoff / 2
	return max(half+time.Duration(r*float64(backoff-half)), retryAfter)
}

func sleepCtx(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}
