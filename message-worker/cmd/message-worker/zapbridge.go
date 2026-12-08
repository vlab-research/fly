package main

import (
	"context"
	"fmt"
	"log/slog"

	"go.uber.org/zap"
	"go.uber.org/zap/zapcore"
)

// slogZap returns a zap logger whose entries are written through the default
// slog logger, so burrow (which takes a *zap.Logger) logs in the same JSON
// shape and passes the same guard as the rest of the service. zap's `error`
// field becomes `err`.
func slogZap() *zap.Logger {
	return zap.New(slogCore{})
}

type slogCore struct {
	fields []zapcore.Field
}

func (c slogCore) Enabled(l zapcore.Level) bool {
	return slog.Default().Enabled(context.Background(), toSlogLevel(l))
}

func (c slogCore) With(fields []zapcore.Field) zapcore.Core {
	return slogCore{fields: append(append([]zapcore.Field{}, c.fields...), fields...)}
}

func (c slogCore) Check(e zapcore.Entry, ce *zapcore.CheckedEntry) *zapcore.CheckedEntry {
	if c.Enabled(e.Level) {
		return ce.AddCore(e, c)
	}
	return ce
}

func (c slogCore) Write(e zapcore.Entry, fields []zapcore.Field) error {
	enc := zapcore.NewMapObjectEncoder()
	for _, f := range append(append([]zapcore.Field{}, c.fields...), fields...) {
		f.AddTo(enc)
	}
	attrs := make([]any, 0, len(enc.Fields))
	for k, v := range enc.Fields {
		if k == "error" {
			k = "err"
		}
		switch t := v.(type) {
		case string, bool, int, int8, int16, int32, int64, uint, uint8, uint16, uint32, uint64, float32, float64:
			attrs = append(attrs, slog.Any(k, t))
		default:
			attrs = append(attrs, slog.String(k, fmt.Sprint(t)))
		}
	}
	slog.Default().Log(context.Background(), toSlogLevel(e.Level), e.Message, attrs...)
	return nil
}

func (c slogCore) Sync() error { return nil }

func toSlogLevel(l zapcore.Level) slog.Level {
	switch {
	case l <= zapcore.DebugLevel:
		return slog.LevelDebug
	case l == zapcore.InfoLevel:
		return slog.LevelInfo
	case l == zapcore.WarnLevel:
		return slog.LevelWarn
	default:
		return slog.LevelError
	}
}
