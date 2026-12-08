package executor

import (
	"context"
	"fmt"
	"log"
	"sync"
	"time"

	"github.com/vlab-research/exodus/db"
	"github.com/vlab-research/exodus/sender"
)

const (
	// attemptBatchRows and attemptBatchInterval bound how many sent attempts a
	// killed run can lose: buffered attempts are saved at this many rows, and
	// whatever is buffered is saved at least this often.
	attemptBatchRows     = 50
	attemptBatchInterval = 10 * time.Second

	// attemptSaveTimeout limits each save. Saves run on their own context, not
	// the run's, because attempts already sent must still be recorded after the
	// run's context is cancelled.
	attemptSaveTimeout = 10 * time.Second
)

// attemptBatcher buffers a run's attempts and saves them in batches. add is
// called from the sending goroutine and the interval flush from a ticker
// goroutine, so every field below mu is guarded by it; holding mu across a save
// also keeps two saves of the same rows from running at once.
type attemptBatcher struct {
	save    func(ctx context.Context, attempts []db.Attempt) error
	maxRows int

	mu        sync.Mutex
	pending   []db.Attempt
	succeeded int
	// err is set once a batch has failed to save twice. From then on add
	// returns it, which stops sending: a send that cannot be recorded is what
	// this batcher exists to prevent.
	err error

	stopOnce sync.Once
	done     chan struct{}
	stopped  chan struct{}
}

func newAttemptBatcher(save func(ctx context.Context, attempts []db.Attempt) error, maxRows int) *attemptBatcher {
	return &attemptBatcher{save: save, maxRows: maxRows}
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
					log.Printf("Interval save of bail attempts failed: %v", err)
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
	for try := 1; try <= 2; try++ {
		ctx, cancel := context.WithTimeout(context.Background(), attemptSaveTimeout)
		err = b.save(ctx, b.pending)
		cancel()
		if err == nil {
			b.pending = nil
			return nil
		}
		log.Printf("Saving %d bail attempts failed (try %d of 2): %v", len(b.pending), try, err)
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
