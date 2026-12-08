package main

import (
	"context"
	"log/slog"
	"time"

	"github.com/confluentinc/confluent-kafka-go/v2/kafka"
	"github.com/jackc/pgx/v4/pgxpool"
)

type Message struct {
	Userid    string    `validate:"required"`
	Timestamp time.Time `validate:"required"`
	Content   []byte    `validate:"required"`

	// The conversation this archived event belongs to, read from the event
	// envelope's normalized top-level fields.
	//
	// Deliberately NOT `validate:"required"`. Either component may be absent --
	// synthetic events historically carried no platform, and a producer that
	// stops stamping the fields must not be able to stop the archive. scribble
	// treats a write error as fatal (scribble.go, log.Fatalf), so rejecting a
	// missing identity would turn a missing envelope field into a crash-looping
	// consumer that archives nothing. The row is stored either way.
	//
	// AccountID is a string because messages.account_id is headed for NOT NULL:
	// an absent account is the '' sentinel, logged as MessagesAccountMissingTag.
	AccountID string
	Platform  *string
}

func (message *Message) GetRow() []interface{} {
	return []interface{}{
		message.Userid,
		message.Timestamp,
		string(message.Content),
		message.AccountID,
		message.Platform,
	}
}

type MessageScribbler struct {
	pool *pgxpool.Pool
}

func NewMessageScribbler(pool *pgxpool.Pool) Scribbler {
	return &MessageScribbler{pool}
}

func (s *MessageScribbler) SendBatch(data []Writeable) error {
	values := BatchValues(data)
	fields := []string{"userid", "timestamp", "content", "account_id", "platform"}
	query := SertQuery("INSERT", "messages", fields, len(data))

	// The conflict target stays (hsh, userid) and is deliberately NOT widened to
	// include account_id: hsh is fnv64a(content) and the account is inside content
	// in every shape, so (hsh, userid) is already transitively account-scoped.
	// Widening it would mean ALTER PRIMARY KEY on a 384 GiB table. See the header
	// of devops/migrations/26-messages-account.sql.
	//
	// Because the target is unchanged there is no schema/code deploy ordering
	// hazard here -- unlike chatlog.go and response.go, whose new targets raise
	// 42P10 against the old schema.
	query += ` ON CONFLICT(hsh, userid) DO NOTHING`
	_, err := s.pool.Exec(context.Background(), query, values...)
	return err
}

// Marshal builds the archival row. The Kafka key is the user id; the body is the
// event envelope, archived verbatim into `content` and additionally read for the
// conversation's identity.
//
// This is the only place scribble parses the messages body. It reads the
// normalized top-level `account_id` and `platform` and nothing else -- no
// per-shape extraction, no fallback (documentation/event-envelope.md). The
// historical per-shape rule lives in ConversationFromHistoricalContent and is
// used only by the backfill.
//
// A parse failure is not an error here: ConversationFromEnvelope is total and
// yields "not derivable". The body is still archived byte-for-byte, which is what
// makes a bad payload recoverable later instead of lost.
func (s *MessageScribbler) Marshal(msg *kafka.Message) (Writeable, error) {
	conv := ConversationFromEnvelope(msg.Value)
	account, missing := conv.MessagesAccountID()
	if missing {
		slog.Error("event has no account_id, archived with account_id=''", accountMissingAttrs(msg.TopicPartition, conv.Platform)...)
	}
	return &Message{
		Userid:    string(msg.Key),
		Timestamp: msg.Timestamp,
		Content:   msg.Value,
		AccountID: account,
		Platform:  conv.PlatformOrNil(),
	}, nil
}

// accountMissingAttrs names the event by its Kafka coordinates rather than its
// user id: a WhatsApp user id is a phone number, and the coordinates are enough
// to fetch the event while the topic retains it.
func accountMissingAttrs(tp kafka.TopicPartition, platform string) []any {
	attrs := []any{
		slog.String("tag", MessagesAccountMissingTag),
		slog.Int("partition", int(tp.Partition)),
		slog.Int64("offset", int64(tp.Offset)),
		slog.String("platform", platform),
	}
	if tp.Topic != nil {
		attrs = append(attrs, slog.String("topic", *tp.Topic))
	}
	return attrs
}
