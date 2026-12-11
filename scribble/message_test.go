package main

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/confluentinc/confluent-kafka-go/v2/kafka"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/vlab-research/fly/logging"
)

func TestMessageWriterWritesGoodData(t *testing.T) {
	pool := testPool()
	defer pool.Close()
	before(pool)

	msgs := []*kafka.Message{
		{Value: []byte(`{ "foo": "bar "}`), Key: []byte("foo"), Timestamp: time.Now()},
		{Value: []byte(`{ "bar": "baz "}`), Key: []byte("foo"), Timestamp: time.Now()},
	}

	writer := GetWriter(NewMessageScribbler(pool), &Config{})
	err := writer.Write(msgs)
	assert.Nil(t, err)

	res := getCol(pool, "messages", "content")
	assert.Equal(t, len(res), 2)
}

func TestMessageWriterDoesNotThrowOnDuplicateMessage(t *testing.T) {
	pool := testPool()
	defer pool.Close()
	before(pool)

	ts := time.Now()

	msgs := []*kafka.Message{
		{Value: []byte(`{ "foo": "bar "}`), Key: []byte("foo"), Timestamp: ts},
		{Value: []byte(`{ "foo": "bar "}`), Key: []byte("foo"), Timestamp: ts},
	}

	writer := GetWriter(NewMessageScribbler(pool), &Config{})
	err := writer.Write(msgs)
	assert.Nil(t, err)

	res := getCol(pool, "messages", "content")
	assert.Equal(t, len(res), 1)
}

// Archived rows must carry the conversation the event belonged to, read from the
// envelope's normalized top-level fields.
func TestMessageWriterStampsAccountAndPlatform(t *testing.T) {
	pool := testPool()
	defer pool.Close()
	before(pool)

	msgs := []*kafka.Message{
		{
			Value: []byte(`{"sender":{"id":"u1"},"recipient":{"id":"ACCT_A"},"source":"messenger",` +
				`"account_id":"ACCT_A","platform":"messenger","message":{"text":"hi"}}`),
			Key:       []byte("u1"),
			Timestamp: time.Now(),
		},
		{
			Value: []byte(`{"from":"u1","phone_number_id":"ACCT_B","source":"whatsapp",` +
				`"account_id":"ACCT_B","platform":"whatsapp","type":"text"}`),
			Key:       []byte("u1"),
			Timestamp: time.Now(),
		},
	}

	writer := GetWriter(NewMessageScribbler(pool), &Config{})
	assert.Nil(t, writer.Write(msgs))

	assert.Equal(t, []string{"ACCT_A", "ACCT_B"}, colValues(getCol(pool, "messages", "account_id")))
	assert.Equal(t, []string{"messenger", "whatsapp"}, colValues(getCol(pool, "messages", "platform")))
}

// The regression test, stated as the property that matters: one participant's
// events on TWO accounts must both survive archival and be distinguishable
// afterwards.
//
// It also demonstrates why the primary key did not need widening. Both rows share
// a userid and differ only in the account -- which is INSIDE content, so
// fnv64a(content) already differs and ON CONFLICT (hsh, userid) never fires.
func TestMessageWriterKeepsBothConversationsOfOneParticipant(t *testing.T) {
	pool := testPool()
	defer pool.Close()
	before(pool)

	ts := time.Now()
	msgs := []*kafka.Message{
		{
			Value:     []byte(`{"sender":{"id":"u1"},"recipient":{"id":"ACCT_A"},"source":"messenger","account_id":"ACCT_A","platform":"messenger","message":{"text":"same text"}}`),
			Key:       []byte("u1"),
			Timestamp: ts,
		},
		{
			Value:     []byte(`{"sender":{"id":"u1"},"recipient":{"id":"ACCT_B"},"source":"messenger","account_id":"ACCT_B","platform":"messenger","message":{"text":"same text"}}`),
			Key:       []byte("u1"),
			Timestamp: ts,
		},
	}

	writer := GetWriter(NewMessageScribbler(pool), &Config{})
	assert.Nil(t, writer.Write(msgs))

	assert.Equal(t, []string{"ACCT_A", "ACCT_B"}, colValues(getCol(pool, "messages", "account_id")),
		"both conversations must survive: identical message text, different account, "+
			"so the account bytes inside content make fnv64a(content) differ")
}

// TestMessageWriterArchivesEvenWithoutIdentity pins the choice not to reject a
// missing identity. scribble treats a write error as fatal, so a required
// account_id would let a producer that stopped stamping the envelope crash-loop
// the archival consumer. The row is stored either way, with the unknown account
// as the empty-string sentinel: messages.account_id is headed for NOT NULL, where
// a NULL would fail the whole batch.
func TestMessageWriterArchivesEvenWithoutIdentity(t *testing.T) {
	pool := testPool()
	defer pool.Close()
	before(pool)

	msgs := []*kafka.Message{
		{Value: []byte(`{"sender":{"id":"u1"},"recipient":{"id":"ACCT_A"},"source":"messenger"}`), Key: []byte("u1"), Timestamp: time.Now()},
		{Value: []byte(`not json at all`), Key: []byte("u2"), Timestamp: time.Now()},
	}

	writer := GetWriter(NewMessageScribbler(pool), &Config{})
	assert.Nil(t, writer.Write(msgs), "a missing or unreadable identity must not fail the batch")

	assert.Equal(t, 2, len(getCol(pool, "messages", "content")))
	assert.Equal(t, []string{"", ""}, colValues(getCol(pool, "messages", "account_id")),
		"no per-shape fallback on the forward path: recipient.id is present but must be ignored, "+
			"and the unknown account is '' rather than NULL")
	assert.Equal(t, []string{"<nil>", "<nil>"}, colValues(getCol(pool, "messages", "platform")),
		"platform is not headed for NOT NULL and stays NULL when unknown")
}

func captureLog(t *testing.T) *bytes.Buffer {
	t.Helper()
	buf := new(bytes.Buffer)
	prev := slog.Default()
	slog.SetDefault(logging.New(buf, "scribble", slog.LevelInfo))
	t.Cleanup(func() { slog.SetDefault(prev) })
	return buf
}

func TestMessageMarshalLogsTagOnceWhenAccountMissing(t *testing.T) {
	buf := captureLog(t)
	topic := "chat-events"
	msg := &kafka.Message{
		Value:          []byte(`{"source":"synthetic","platform":"whatsapp","page":"ACCT_A"}`),
		Key:            []byte("15551234567"),
		Timestamp:      time.Now(),
		TopicPartition: kafka.TopicPartition{Topic: &topic, Partition: 3, Offset: 42},
	}

	w, err := NewMessageScribbler(nil).Marshal(msg)
	require.NoError(t, err)

	m := w.(*Message)
	assert.Equal(t, "", m.AccountID)
	require.NotNil(t, m.Platform)
	assert.Equal(t, "whatsapp", *m.Platform)

	out := buf.String()
	assert.Equal(t, 1, strings.Count(out, MessagesAccountMissingTag), out)
	var line map[string]any
	require.NoError(t, json.Unmarshal([]byte(out), &line), out)
	assert.Equal(t, "error", line["level"])
	assert.Equal(t, "scribble", line["service"])
	assert.NotEmpty(t, line["ts"])
	assert.NotEmpty(t, line["msg"])
	assert.Equal(t, MessagesAccountMissingTag, line["tag"])
	assert.Equal(t, "chat-events", line["topic"], "the line must locate the event")
	assert.Equal(t, float64(3), line["partition"])
	assert.Equal(t, float64(42), line["offset"])
	assert.Equal(t, "whatsapp", line["platform"])
	assert.NotContains(t, out, "15551234567", "the user id is a phone number on WhatsApp and must not be logged")
}

func TestMessageMarshalIsSilentWhenAccountPresent(t *testing.T) {
	buf := captureLog(t)
	msg := &kafka.Message{
		Value:     []byte(`{"source":"whatsapp","account_id":"ACCT_B","platform":"whatsapp"}`),
		Key:       []byte("u1"),
		Timestamp: time.Now(),
	}

	w, err := NewMessageScribbler(nil).Marshal(msg)
	require.NoError(t, err)

	assert.Equal(t, "ACCT_B", w.(*Message).AccountID)
	assert.Empty(t, buf.String())
}
