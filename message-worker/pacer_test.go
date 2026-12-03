package messageworker

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestReserveSlot(t *testing.T) {
	t0 := time.Date(2026, 11, 19, 12, 0, 0, 0, time.UTC)
	cases := []struct {
		name     string
		now      time.Time
		earliest time.Time
		wantWait time.Duration
		wantNext time.Time
	}{
		{"first call", t0, time.Time{}, 0, t0.Add(time.Second)},
		{"idle key", t0, t0.Add(-time.Minute), 0, t0.Add(time.Second)},
		{"too soon", t0, t0.Add(400 * time.Millisecond), 400 * time.Millisecond, t0.Add(1400 * time.Millisecond)},
		{"exactly on time", t0, t0, 0, t0.Add(time.Second)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			wait, next := reserveSlot(tc.now, tc.earliest, time.Second)
			assert.Equal(t, tc.wantWait, wait)
			assert.Equal(t, tc.wantNext, next)
		})
	}
}

// fakePacer returns a Pacer on a frozen clock that records requested sleeps
// instead of sleeping.
func fakePacer(rate int) (*Pacer, *[]time.Duration) {
	p := NewPacer(rate)
	t0 := time.Date(2026, 11, 19, 12, 0, 0, 0, time.UTC)
	p.now = func() time.Time { return t0 }
	var mu sync.Mutex
	slept := []time.Duration{}
	p.sleep = func(ctx context.Context, d time.Duration) error {
		mu.Lock()
		defer mu.Unlock()
		slept = append(slept, d)
		return nil
	}
	return p, &slept
}

func TestPacer_SpacesCallsPerKey(t *testing.T) {
	p, slept := fakePacer(60)
	ctx := context.Background()

	for i := 0; i < 3; i++ {
		require.NoError(t, p.Wait(ctx, "acct-A"))
	}
	require.NoError(t, p.Wait(ctx, "acct-B"))

	// acct-A: immediate, then 1s, then 2s. acct-B is independent: immediate,
	// so no sleep is recorded for it.
	assert.Equal(t, []time.Duration{time.Second, 2 * time.Second}, *slept)
}

func TestPacer_RateSetsInterval(t *testing.T) {
	p, slept := fakePacer(120)
	ctx := context.Background()
	require.NoError(t, p.Wait(ctx, "k"))
	require.NoError(t, p.Wait(ctx, "k"))
	assert.Equal(t, []time.Duration{500 * time.Millisecond}, *slept)
}

func TestPacer_RespectsContext(t *testing.T) {
	p := NewPacer(1) // one call a minute
	ctx, cancel := context.WithCancel(context.Background())
	require.NoError(t, p.Wait(ctx, "k"))
	cancel()
	assert.ErrorIs(t, p.Wait(ctx, "k"), context.Canceled)
}
