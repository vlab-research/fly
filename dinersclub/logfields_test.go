package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/confluentinc/confluent-kafka-go/v2/kafka"
	"github.com/dgraph-io/ristretto"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/vlab-research/fly/logging"
	dingconnect "github.com/vlab-research/go-dingconnect"
)

// What a payment carries that must never reach a log line.
var payoutSecrets = []string{"+2348031234567", "2348031234567", "1500.75", "MTN Nigeria", "Bearer sk_live"}

type nullPoster struct{}

func (nullPoster) Send(*SyntheticEvent) error { return nil }

// captureLogs installs a debug-level logger writing to a buffer for the
// duration of the test.
func captureLogs(t *testing.T) *bytes.Buffer {
	t.Helper()
	prev := slog.Default()
	t.Cleanup(func() { slog.SetDefault(prev) })
	var buf bytes.Buffer
	slog.SetDefault(logging.New(&buf, "dinersclub", slog.LevelDebug))
	return &buf
}

func logLines(t *testing.T, buf *bytes.Buffer) []map[string]any {
	t.Helper()
	var out []map[string]any
	sc := bufio.NewScanner(bytes.NewReader(buf.Bytes()))
	for sc.Scan() {
		var m map[string]any
		require.NoError(t, json.Unmarshal(sc.Bytes(), &m), "not a JSON line: %s", sc.Text())
		out = append(out, m)
	}
	return out
}

func assertNoPayoutData(t *testing.T, buf *bytes.Buffer) {
	t.Helper()
	for _, s := range payoutSecrets {
		assert.NotContains(t, buf.String(), s)
	}
}

// fakeDC runs the fake provider without a database.
func fakeDC() *DC {
	cache, _ := ristretto.NewCache(&ristretto.Config{NumCounters: 100, MaxCost: 100, BufferItems: 64})
	cfg := &Config{
		CacheTTL:       time.Minute,
		PoolSize:       1,
		Providers:      []string{"fake"},
		RetryProvider:  time.Millisecond,
		RetryBotserver: time.Millisecond,
	}
	return &DC{cfg, nil, nullPoster{}, cache, getProvider}
}

// fakePayment is a payment event whose details hold a payout number, an
// amount, an operator and a secret, as real payment blocks do.
func fakePayment(success bool, code string) string {
	errBlock := ""
	if !success {
		errBlock = fmt.Sprintf(`, "error": {"message": "MTN Nigeria refused +2348031234567", "code": %q}`, code)
	}
	return fmt.Sprintf(`{
		"userid": "user-1",
		"pageid": "acc-1",
		"platform": "whatsapp",
		"timestamp": 1600558963867,
		"provider": "fake",
		"details": {
			"id": "payment-1",
			"number": "+2348031234567",
			"amount": 1500.75,
			"operator": "MTN Nigeria",
			"headers": {"Authorization": "Bearer sk_live"},
			"result": {"type": "payment:fake", "success": %v %s}
		}
	}`, success, errBlock)
}

func TestPaymentLinesCarryIdsOnly(t *testing.T) {
	buf := captureLogs(t)

	err := fakeDC().Process(makeMessages([]string{
		fakePayment(true, ""),
		fakePayment(false, "INSUFFICIENT_BALANCE"),
		fakePayment(false, "INVALID_RECIPIENT_PHONE"),
		fakePayment(false, "A_CODE_NOBODY_HAS_SEEN"),
	}))
	require.NoError(t, err)
	assertNoPayoutData(t, buf)

	byMsg := map[string]map[string]any{}
	for _, l := range logLines(t, buf) {
		assert.Equal(t, "dinersclub", l["service"])
		if _, seen := byMsg[l["msg"].(string)]; !seen {
			byMsg[l["msg"].(string)] = l
		}
	}
	for _, msg := range []string{"payment succeeded", "payment failure withheld", "payment failure sent", "unclassified payment error code", "payout attempt", "payment batch"} {
		require.Contains(t, byMsg, msg)
	}

	withheld := byMsg["payment failure withheld"]
	assert.Equal(t, "warn", withheld["level"])
	assert.Equal(t, "user-1", withheld["user_id"])
	assert.Equal(t, "acc-1", withheld["account_id"])
	assert.Equal(t, "whatsapp", withheld["platform"])
	assert.Equal(t, "fake", withheld["provider"])
	assert.Equal(t, "payment-1", withheld["payment_id"])
	assert.Equal(t, "INSUFFICIENT_BALANCE", withheld["error_code"])
	assert.Equal(t, "precondition", withheld["recovery"])
}

func TestUnparseableMessageLogsPositionNotValue(t *testing.T) {
	buf := captureLogs(t)

	topic := "vlab-prod-payment"
	m := &kafka.Message{
		TopicPartition: kafka.TopicPartition{Topic: &topic, Partition: 2, Offset: 4711},
		Value:          []byte(`{"userid": "+2348031234567", "details": {"amount": 1500.75, "operator": "MTN Nigeria"`),
	}
	err := fakeDC().Process([]*kafka.Message{m})
	require.Error(t, err)
	assert.NotContains(t, err.Error(), "2348031234567")

	checkError(err)
	assertNoPayoutData(t, buf)

	var fault map[string]any
	for _, l := range logLines(t, buf) {
		if l["msg"] == "payment processing fault" {
			fault = l
		}
	}
	require.NotNil(t, fault)
	assert.Equal(t, "error", fault["level"])
	assert.Equal(t, topic, fault["topic"])
	assert.Equal(t, float64(2), fault["partition"])
	assert.Equal(t, float64(4711), fault["offset"])
	assert.NotEmpty(t, fault["err"])
}

func TestCheckErrorLogsOneLinePerFault(t *testing.T) {
	buf := captureLogs(t)
	pe := &PaymentEvent{Userid: "user-1", Pageid: "acc-1", Provider: "reloadly"}

	checkError(errors.Join(
		&paymentFault{pe, errors.New("Non 200 response from Botserver: 502")},
		errors.New("something else"),
	))

	lines := logLines(t, buf)
	require.Len(t, lines, 2)
	assert.Equal(t, "user-1", lines[0]["user_id"])
	assert.Equal(t, "Non 200 response from Botserver: 502", lines[0]["err"])
	assert.Equal(t, "something else", lines[1]["err"])
}

func loggedDingEvent() *PaymentEvent {
	details := json.RawMessage(`{"id": "payment-1", "account_number": "+2348031234567", "amount": 1500.75, "operator": "MTN Nigeria"}`)
	return &PaymentEvent{Userid: "user-1", Pageid: "acc-1", Provider: "dingconnect", Details: &details}
}

func TestPinDriftIsTaggedWithoutProviderText(t *testing.T) {
	buf := captureLogs(t)
	p := &DingConnectProvider{}

	err := &dingconnect.ResolutionError{
		Reason:  dingconnect.ReasonPinOutOfWindow,
		Message: "MTN Nigeria now delivers 1500.75 to +2348031234567",
	}
	res := p.resolutionFailure(&Result{}, loggedDingEvent(), err)
	assert.Equal(t, codePinDrift, res.Error.Code)
	assert.Equal(t, err.Message, res.Error.Message, "the Result keeps the provider text; only the log drops it")
	assertNoPayoutData(t, buf)

	lines := logLines(t, buf)
	require.Len(t, lines, 1)
	assert.Equal(t, "dingconnect pin drift", lines[0]["msg"])
	assert.Equal(t, "PIN_DRIFT", lines[0]["error_tag"])
	assert.Equal(t, "payment-1", lines[0]["payment_id"])
}

func TestDeliveredMismatchLogsSkuAndSizeOnly(t *testing.T) {
	buf := captureLogs(t)
	p := &DingConnectProvider{}

	p.checkDelivered(loggedDingEvent(), dingconnect.PayResult{Resolution: dingconnect.Resolution{
		SkuCode: "NG_MT_TopUp", SendValue: 3.21, Expected: 1500.75, Delivered: 1350.675, Currency: "NGN",
	}})
	warnOnExactMatchWindow(loggedDingEvent(), &DingConnectPaymentDetails{Amount: 1500.75, AmountCurrency: "NGN"})
	assertNoPayoutData(t, buf)
	assert.NotContains(t, buf.String(), "1350.675")
	assert.NotContains(t, buf.String(), "3.21")

	lines := logLines(t, buf)
	require.Len(t, lines, 2)
	assert.Equal(t, "NG_MT_TopUp", lines[0]["sku"])
	assert.Equal(t, -10.0, lines[0]["mismatch_pct"])
	assert.False(t, strings.Contains(fmt.Sprint(lines[1]), "1500"))
}
