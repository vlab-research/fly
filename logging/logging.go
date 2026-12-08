// Package logging is the one way a Fly Go service writes logs: one JSON
// object per line on stdout, with a guard that keeps payloads and personal
// data out of every line. See README.md for the line shape and the rules.
package logging

import (
	"fmt"
	"io"
	"log/slog"
	"os"
	"runtime/debug"
	"strings"
	"time"
)

// TimeFormat is RFC 3339 in UTC with milliseconds, so lines from every
// service sort and compare as strings.
const TimeFormat = "2006-01-02T15:04:05.000Z07:00"

// Init builds the service's logger, writing to stdout, and installs it as the
// slog default. Installing it also routes the stdlib log package through it,
// so an unconverted log.Printf becomes a JSON line at info.
//
// level is the LOG_LEVEL value; empty means info. An unknown level still
// installs the logger at info, so the caller can log the returned error as
// JSON before exiting.
func Init(service, level string) error {
	lvl, err := ParseLevel(level)
	slog.SetDefault(New(os.Stdout, service, lvl))
	return err
}

// New builds a logger writing to w without installing it. Tests use it to
// capture output.
func New(w io.Writer, service string, level slog.Leveler) *slog.Logger {
	h := slog.NewJSONHandler(w, &slog.HandlerOptions{
		Level:       level,
		ReplaceAttr: replaceAttr,
	})
	return slog.New(h).With(slog.String("service", service))
}

// ParseLevel maps a LOG_LEVEL value to a slog level. Empty means info.
func ParseLevel(s string) (slog.Level, error) {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "", "info":
		return slog.LevelInfo, nil
	case "debug":
		return slog.LevelDebug, nil
	case "warn", "warning":
		return slog.LevelWarn, nil
	case "error":
		return slog.LevelError, nil
	}
	return slog.LevelInfo, fmt.Errorf("unknown LOG_LEVEL %q: use debug, info, warn or error", s)
}

// Err is the standard `err` field. A nil error yields an attr the handler
// drops.
func Err(err error) slog.Attr {
	if err == nil {
		return slog.Attr{}
	}
	return slog.String("err", err.Error())
}

// Stack is the standard `stack` field: the calling goroutine's stack as one
// string, for `error` lines only.
func Stack() slog.Attr {
	return slog.String("stack", string(debug.Stack()))
}

// Fatal writes an error line and exits non-zero. It is for faults the
// process cannot run past, such as invalid configuration.
func Fatal(msg string, args ...any) {
	slog.Error(msg, args...)
	os.Exit(1)
}

func replaceAttr(groups []string, a slog.Attr) slog.Attr {
	if len(groups) == 0 {
		switch a.Key {
		case slog.TimeKey:
			if a.Value.Kind() == slog.KindTime {
				return slog.String("ts", a.Value.Time().UTC().Format(TimeFormat))
			}
		case slog.LevelKey:
			if l, ok := a.Value.Any().(slog.Level); ok {
				return slog.String(slog.LevelKey, levelName(l))
			}
		case slog.MessageKey:
			return a
		}
	}
	if forbidden(groups, a.Key) {
		return slog.Attr{}
	}
	return scrubValue(a)
}

// levelName keeps the level vocabulary to four lowercase words, folding any
// custom level into the nearest one below it.
func levelName(l slog.Level) string {
	switch {
	case l < slog.LevelInfo:
		return "debug"
	case l < slog.LevelWarn:
		return "info"
	case l < slog.LevelError:
		return "warn"
	}
	return "error"
}

// scrubValue lets through only values whose JSON the guard can see all of.
// A struct, map or raw JSON is marshalled by the handler without passing its
// keys through ReplaceAttr, so the never-log keys inside it would escape.
func scrubValue(a slog.Attr) slog.Attr {
	if a.Value.Kind() != slog.KindAny {
		return a
	}
	switch v := a.Value.Any().(type) {
	case error:
		return slog.String(a.Key, v.Error())
	case []string, []int, []int64, []bool, []float64:
		return a
	case time.Duration, time.Time:
		return a
	}
	return slog.String(a.Key, fmt.Sprintf("[omitted %T: log ids and counts, not values]", a.Value.Any()))
}
