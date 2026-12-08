package main

import (
	"errors"
	"fmt"
	"log/slog"

	"github.com/confluentinc/confluent-kafka-go/v2/kafka"
	"github.com/tidwall/gjson"
	"github.com/vlab-research/fly/logging"
)

// paymentAttrs are the fields that identify a payment in a log line. They are
// ids only: the payout number, operator and amount live in the payment event
// and the respondent's state, never in a log line.
func paymentAttrs(pe *PaymentEvent) []any {
	if pe == nil {
		return nil
	}
	attrs := []any{
		slog.String("user_id", pe.Userid),
		slog.String("account_id", pe.Pageid),
		slog.String("provider", providerOf(pe)),
	}
	if pe.Platform != "" {
		attrs = append(attrs, slog.String("platform", pe.Platform))
	}
	if id := paymentID(pe); id != "" {
		attrs = append(attrs, slog.String("payment_id", id))
	}
	return attrs
}

// paymentID is the survey-authored `id` of the payment block, when it is a
// plain id. Anything else under that key is not an id and is not logged.
func paymentID(pe *PaymentEvent) string {
	if pe.Details == nil {
		return ""
	}
	id := gjson.GetBytes(*pe.Details, "id")
	if id.Type != gjson.String && id.Type != gjson.Number {
		return ""
	}
	return id.String()
}

// unparseableMessage is a Kafka message that is not a payment event. It
// names where the message is, never what it holds: the value is a payment
// event with a payout number in it.
type unparseableMessage struct {
	topic     string
	partition int32
	offset    kafka.Offset
	err       error
}

func newUnparseableMessage(m *kafka.Message, err error) *unparseableMessage {
	u := &unparseableMessage{partition: m.TopicPartition.Partition, offset: m.TopicPartition.Offset, err: err}
	if m.TopicPartition.Topic != nil {
		u.topic = *m.TopicPartition.Topic
	}
	return u
}

func (e *unparseableMessage) Error() string {
	return fmt.Sprintf("Error parsing kakfa message (topic %s, partition %d, offset %d): %v",
		e.topic, e.partition, int64(e.offset), e.err)
}

// Unwrap keeps the concrete decode error reachable: callers tell a malformed
// payload from a system fault with errors.As (see reloadly.go's
// *json.SyntaxError branch).
func (e *unparseableMessage) Unwrap() error { return e.err }

// paymentFault is a payment that ended without a verdict. It carries the
// event so the fault can be logged with the payment's ids; its text is the
// underlying error's, unchanged.
type paymentFault struct {
	pe  *PaymentEvent
	err error
}

func (e *paymentFault) Error() string { return e.err.Error() }
func (e *paymentFault) Unwrap() error { return e.err }

// faultAttrs builds the fields of one fault line.
func faultAttrs(err error) []any {
	var um *unparseableMessage
	if errors.As(err, &um) {
		return []any{
			slog.String("topic", um.topic),
			slog.Int("partition", int(um.partition)),
			slog.Int64("offset", int64(um.offset)),
			logging.Err(um.err),
		}
	}
	var pf *paymentFault
	if errors.As(err, &pf) {
		return append(paymentAttrs(pf.pe), logging.Err(pf.err))
	}
	return []any{logging.Err(err)}
}

// splitErrors undoes errors.Join so each fault gets its own line.
func splitErrors(err error) []error {
	if err == nil {
		return nil
	}
	if j, ok := err.(interface{ Unwrap() []error }); ok {
		return j.Unwrap()
	}
	return []error{err}
}
