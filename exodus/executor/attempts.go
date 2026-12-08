package executor

import (
	"context"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/vlab-research/exodus/db"
	"github.com/vlab-research/exodus/sender"
	"github.com/vlab-research/fly/logging"
)

const (
	// attemptBatchRows and attemptBatchInterval bound how many sent attempts a
	// killed run can lose: buffered attempts are saved at this many rows, and
	// whatever is buffered is saved at least this often.
	attemptBatchRows     = 50
	attemptBatchInterval = 10 * time.Second

	// attemptSaveTimeout limits each database write made on the way out of a
	// run. Saves run on their own context, not the run's, because attempts
	// already sent must still be recorded after the run's context is cancelled.
	// Once it is cancelled (SIGTERM, with a 30 s grace before SIGKILL) a save is
	// tried only once, so shutdown is bounded by a save in progress, one final
	// save and the error event: 3 x 5 s.
	attemptSaveTimeout = 5 * time.Second
)

// attemptBatcher buffers a run's attempts and saves them in batches. add is
// called from the sending goroutine and the interval flush from a ticker
// goroutine, so every field below mu is guarded by it; holding mu across a save
// also keeps two saves of the same rows from running at once.
type attemptBatcher struct {
	runCtx      context.Context
	save        func(ctx context.Context, attempts []db.Attempt) error
	maxRows     int
	saveTimeout time.Duration

	mu        sync.Mutex
	pending   []db.Attempt
	succeeded int
	// err is set once a batch has failed to save. From then on add returns
	// it, which stops sending: a send that cannot be recorded is what this
	// batcher exists to prevent. A later successful save does not clear it.
	err error

	stopOnce sync.Once
	done     chan struct{}
	stopped  chan struct{}
}

// newAttemptBatcher returns a batcher for the run whose context is runCtx;
// runCtx is only consulted to decide whether a failed save is worth retrying.
func newAttemptBatcher(runCtx context.Context, save func(ctx context.Context, attempts []db.Attempt) error, maxRows int, saveTimeout time.Duration) *attemptBatcher {
	return &attemptBatcher{runCtx: runCtx, save: save, maxRows: maxRows, saveTimeout: saveTimeout}
}

// start saves whatever is buffered every interval until stop is called.
func (b *attemptBatcher) start(interval time.Duration) {
	b.done = make(chan struct{})
	b.stopped = make(chan struct{})
	go func() {
		defer close(b.stopped)
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-b.done:
				return
			case <-ticker.C:
				if err := b.flush(); err != nil {
					slog.Warn("interval save of bail attempts failed", logging.Err(err))
				}
			}
		}
	}()
}

// stop ends the interval saves and waits for one in progress to finish. It is
// safe to call more than once, and before start.
func (b *attemptBatcher) stop() {
	b.stopOnce.Do(func() {
		if b.done == nil {
			return
		}
		close(b.done)
		<-b.stopped
	})
}

// add buffers one attempt, saving the buffer once it reaches maxRows. It has
// the signature sender.SendBailouts expects of onAttempt.
func (b *attemptBatcher) add(a sender.Attempt) error {
	b.mu.Lock()
	defer b.mu.Unlock()

	b.pending = append(b.pending, toDBAttempt(a))
	if a.Err == nil {
		b.succeeded++
	}
	if b.err != nil {
		return b.err
	}
	if len(b.pending) >= b.maxRows {
		return b.flushLocked()
	}
	return nil
}

// flush saves everything buffered.
func (b *attemptBatcher) flush() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.flushLocked()
}

func (b *attemptBatcher) flushLocked() error {
	if len(b.pending) == 0 {
		return nil
	}

	var err error
	for try := 1; ; try++ {
		ctx, cancel := context.WithTimeout(context.Background(), b.saveTimeout)
		err = b.save(ctx, b.pending)
		cancel()
		if err == nil {
			b.pending = nil
			return nil
		}
		slog.Warn("saving bail attempts failed", slog.Int("attempts", len(b.pending)), slog.Int("try", try), logging.Err(err))
		// No retry once the run is cancelled: the time left before SIGKILL is
		// better spent on the final save.
		if try == 2 || b.runCtx.Err() != nil {
			break
		}
	}

	b.err = fmt.Errorf("failed to save %d attempts: %w", len(b.pending), err)
	return b.err
}

// saveFailed returns the error that stopped this batcher, or nil.
func (b *attemptBatcher) saveFailed() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.err
}

// counts returns how many attempts succeeded and how many are still unsaved.
func (b *attemptBatcher) counts() (succeeded, unsaved int) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.succeeded, len(b.pending)
}

func toDBAttempt(a sender.Attempt) db.Attempt {
	attempt := db.Attempt{UserID: a.UserID, PageID: a.PageID, AttemptedAt: a.AttemptedAt}
	if a.Err != nil {
		msg := a.Err.Error()
		attempt.Error = &msg
	}
	return attempt
}
