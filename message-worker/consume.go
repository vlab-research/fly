package messageworker

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"time"
)

// Record is where a command came from on the command topic, and its bytes.
type Record struct {
	Topic     string
	Partition int32
	Offset    int64
	Value     []byte
}

func (r Record) attrs() []any {
	return append(CommandAttrs(r.Value),
		slog.String("topic", r.Topic),
		slog.Int("partition", int(r.Partition)),
		slog.Int64("offset", r.Offset))
}

// HandleRecord processes one command and logs its outcome: one info line for a
// sent command, one warn for a send reported to botserver, one error for a
// command that could not be processed. The lines carry ids and kinds, never
// the command's value. The returned error is nil when the offset should
// commit.
func (w *Worker) HandleRecord(ctx context.Context, rec Record) error {
	var baseCmd struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(rec.Value, &baseCmd); err != nil {
		slog.Error("failed to unmarshal command — skipping", append(rec.attrs(), errAttrs(err)...)...)
		return nil
	}

	start := time.Now()
	err := w.ProcessCommand(ctx, rec.Value)
	attrs := append(rec.attrs(), slog.Int64("duration_ms", time.Since(start).Milliseconds()))

	// The send failed but was already reported to botserver, so the offset
	// still commits.
	var handledErr *HandledError
	if errors.As(err, &handledErr) {
		attrs = append(attrs, errAttrs(handledErr.Unwrap())...)
		// An account-level failure stops every send on that number until a
		// person acts, so it is raised above a warning.
		var accountErr *AccountError
		if errors.As(err, &accountErr) {
			slog.Error("command send failed but handled/reported", attrs...)
		} else {
			slog.Warn("command send failed but handled/reported", attrs...)
		}
		return nil
	}

	if err != nil {
		slog.Error("failed to process command", append(attrs, errAttrs(err)...)...)
		return err
	}

	slog.Info("command processed successfully", attrs...)
	return nil
}
