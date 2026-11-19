package messageworker

import (
	"context"
	"sync"
	"time"
)

// Pacer spaces calls per key so that no key exceeds a fixed number of calls per
// minute. It is used to keep each Turn.io number under Turn's per-number API
// limit.
//
// Calls are spaced evenly (one every minute/rate) with no burst allowance. A
// burst of `rate` followed by a steady refill can put up to twice the limit
// into one fixed 60-second window, and Turn does not document whether its
// window is fixed or sliding.
//
// The state is in-process, so the limit holds per replica: N replicas sending
// for one number can reach N times the rate.
type Pacer struct {
	interval time.Duration
	now      func() time.Time
	sleep    func(ctx context.Context, d time.Duration) error

	mu   sync.Mutex
	next map[string]time.Time
}

// NewPacer returns a Pacer allowing ratePerMinute calls per key per minute.
// ratePerMinute must be positive; config validation guarantees it.
func NewPacer(ratePerMinute int) *Pacer {
	return &Pacer{
		interval: time.Minute / time.Duration(ratePerMinute),
		now:      time.Now,
		sleep:    sleepCtx,
		next:     make(map[string]time.Time),
	}
}

// Wait blocks until key may make its next call, or ctx ends. The slot is
// reserved before sleeping, so concurrent callers for one key queue behind
// each other rather than all waking at once.
func (p *Pacer) Wait(ctx context.Context, key string) error {
	p.mu.Lock()
	wait, next := reserveSlot(p.now(), p.next[key], p.interval)
	p.next[key] = next
	p.mu.Unlock()

	if wait <= 0 {
		return nil
	}
	return p.sleep(ctx, wait)
}

// reserveSlot decides when a call arriving at now may run, given the earliest
// time the key's next call is allowed. It returns how long the caller must
// wait and the earliest time the call after it is allowed.
func reserveSlot(now, earliest time.Time, interval time.Duration) (time.Duration, time.Time) {
	slot := now
	if earliest.After(now) {
		slot = earliest
	}
	return slot.Sub(now), slot.Add(interval)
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
