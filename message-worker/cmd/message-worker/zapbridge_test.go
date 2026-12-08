package main

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/vlab-research/fly/logging"
	"go.uber.org/zap"
)

func TestSlogZapWritesStandardLines(t *testing.T) {
	prev := slog.Default()
	defer slog.SetDefault(prev)
	var buf bytes.Buffer
	slog.SetDefault(logging.New(&buf, "message-worker", slog.LevelInfo))

	l := slogZap()
	l.Debug("dropped below the level")
	l.With(zap.String("topic", "t")).Warn("kafka read error", zap.Int32("partition", 2), zap.Error(assert.AnError))

	var line map[string]any
	require.NoError(t, json.Unmarshal(buf.Bytes(), &line), buf.String())
	assert.Equal(t, "warn", line["level"])
	assert.Equal(t, "message-worker", line["service"])
	assert.Equal(t, "kafka read error", line["msg"])
	assert.Equal(t, "t", line["topic"])
	assert.EqualValues(t, 2, line["partition"])
	assert.Equal(t, assert.AnError.Error(), line["err"])
	assert.Equal(t, 1, bytes.Count(buf.Bytes(), []byte("\n")))
}
