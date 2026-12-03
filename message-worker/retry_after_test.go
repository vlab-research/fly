package messageworker

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// ---- Retry-After ------------------------------------------------------------

// recordSleeps makes cfg record its waits instead of sleeping.
func recordSleeps(cfg *RetryConfig) *[]time.Duration {
	slept := []time.Duration{}
	cfg.sleep = func(ctx context.Context, d time.Duration) error {
		slept = append(slept, d)
		return nil
	}
	return &slept
}

func TestNextWait(t *testing.T) {
	assert.Equal(t, 200*time.Millisecond, nextWait(200*time.Millisecond, 0))
	assert.Equal(t, 2*time.Second, nextWait(200*time.Millisecond, 2*time.Second))
	assert.Equal(t, time.Second, nextWait(time.Second, 500*time.Millisecond))
}

func TestRetryWithBackoff_HonoursRetryAfter(t *testing.T) {
	cfg := RetryConfig{MaxAttempts: 2, InitialBackoff: time.Millisecond, MaxBackoff: time.Millisecond}
	slept := recordSleeps(&cfg)
	calls := 0
	attempts, err := RetryWithBackoff(context.Background(), cfg, func() error {
		calls++
		if calls == 1 {
			return &PlatformError{StatusCode: 130429, Retriable: true, RetryAfter: 60 * time.Millisecond}
		}
		return nil
	})
	require.NoError(t, err)
	assert.Equal(t, 2, attempts)
	assert.Equal(t, []time.Duration{60 * time.Millisecond}, *slept)
}

func TestRetryWithBackoff_RetryAfterBeyondBudgetStops(t *testing.T) {
	cfg := RetryConfig{MaxAttempts: 5, InitialBackoff: time.Millisecond, MaxBackoff: time.Millisecond, MaxElapsed: 50 * time.Millisecond}
	slept := recordSleeps(&cfg)
	calls := 0
	_, err := RetryWithBackoff(context.Background(), cfg, func() error {
		calls++
		return &PlatformError{StatusCode: 130429, Retriable: true, RetryAfter: time.Hour}
	})
	require.Error(t, err)
	assert.Equal(t, 1, calls, "a Retry-After past the budget must not be slept on")
	assert.Empty(t, *slept)
}

func TestRetryWithBackoff_RetryAfterWithoutBudgetIsBounded(t *testing.T) {
	cfg := RetryConfig{MaxAttempts: 2, InitialBackoff: time.Millisecond, MaxBackoff: time.Millisecond}
	slept := recordSleeps(&cfg)
	_, _ = RetryWithBackoff(context.Background(), cfg, func() error {
		return &PlatformError{StatusCode: 130429, Retriable: true, RetryAfter: 24 * time.Hour}
	})
	assert.Equal(t, []time.Duration{maxUnbudgetedRetryAfter}, *slept)
}
