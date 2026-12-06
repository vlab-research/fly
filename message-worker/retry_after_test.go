package messageworker

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// ---- Retry-After ------------------------------------------------------------

// recordSleeps makes cfg record its waits instead of sleeping, with jitter at
// its maximum so the waits are the ladder's own delays.
func recordSleeps(cfg *RetryConfig) *[]time.Duration {
	slept := []time.Duration{}
	cfg.random = func() float64 { return 1 }
	cfg.sleep = func(ctx context.Context, d time.Duration) error {
		slept = append(slept, d)
		return nil
	}
	return &slept
}

func TestNextWait(t *testing.T) {
	ms := time.Millisecond
	assert.Equal(t, 100*ms, nextWait(200*ms, 0, 0), "jitter takes off at most half")
	assert.Equal(t, 150*ms, nextWait(200*ms, 0, 0.5))
	assert.Equal(t, 2*time.Second, nextWait(200*ms, 2*time.Second, 0.5), "Retry-After is a floor")
	assert.Equal(t, 500*ms, nextWait(time.Second, 500*ms, 0), "jitter is never cut below Retry-After")
	assert.Equal(t, 750*ms, nextWait(time.Second, 500*ms, 0.5))
}

func TestRetryWithBackoff_JittersTheLadder(t *testing.T) {
	cfg := RetryConfig{MaxAttempts: 5, InitialBackoff: 100 * time.Millisecond, MaxBackoff: 400 * time.Millisecond}
	slept := recordSleeps(&cfg)
	cfg.random = func() float64 { return 0.5 }
	_, err := RetryWithBackoff(context.Background(), cfg, func() error {
		return &PlatformError{StatusCode: 503, Retriable: true}
	})
	require.Error(t, err)
	ms := time.Millisecond
	assert.Equal(t, []time.Duration{75 * ms, 150 * ms, 300 * ms, 300 * ms}, *slept)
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
