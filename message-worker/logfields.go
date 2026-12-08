package messageworker

import (
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"

	"github.com/vlab-research/fly/logging"
	"github.com/vlab-research/fly/message-worker/types"
)

// A log line from this service names a command, never what it says. Every
// field below is an id, a kind, a count or an error code; the message text,
// request bodies and provider response bodies stay out at every level.

// CommandAttrs identifies a raw command for a log line. It reads only the id
// and kind fields, and returns what it can find if the rest is malformed.
// The wire field platform_account_id is logged as account_id.
func CommandAttrs(raw []byte) []any {
	var c struct {
		Type              string `json:"type"`
		CommandID         string `json:"command_id"`
		UserID            string `json:"user_id"`
		Platform          string `json:"platform"`
		PlatformAccountID string `json:"platform_account_id"`
		AccountID         string `json:"account_id"`
		Message           struct {
			Type string `json:"type"`
		} `json:"message"`
	}
	_ = json.Unmarshal(raw, &c)

	kind := c.Type
	if kind == "" {
		kind = c.Message.Type
	}
	account := c.PlatformAccountID
	if account == "" {
		account = c.AccountID
	}
	return compact(
		slog.String("command_id", c.CommandID),
		slog.String("user_id", c.UserID),
		slog.String("account_id", account),
		slog.String("platform", c.Platform),
		slog.String("type", kind),
	)
}

// sendAttrs identifies a send by the ids the worker already holds.
func sendAttrs(cmd types.SendMessageCommand) []any {
	return compact(
		slog.String("command_id", cmd.CommandID),
		slog.String("user_id", cmd.UserID),
		slog.String("account_id", cmd.PlatformAccountID),
		slog.String("platform", string(cmd.Platform)),
	)
}

// compact drops attributes whose value is an empty string, so a line only
// carries the ids that are known.
func compact(attrs ...slog.Attr) []any {
	out := make([]any, 0, len(attrs))
	for _, a := range attrs {
		if a.Value.Kind() == slog.KindString && a.Value.String() == "" {
			continue
		}
		out = append(out, a)
	}
	return out
}

// translationSentinels are the validation errors the translators wrap. Their
// wrapping text quotes survey-authored values (a button label, a URL), so a
// log line carries the sentinel's own text alone.
var translationSentinels = []error{
	types.ErrMissingTextField,
	types.ErrMissingQuestionTextField,
	types.ErrMissingOptions,
	types.ErrMissingMediaType,
	types.ErrMissingMediaURL,
	types.ErrUnsupportedMessageType,
	types.ErrAttachmentIDUnsupported,
	types.ErrTooManyOptions,
	types.ErrUnsupportedMediaType,
	types.ErrInvalidPlatform,
	types.ErrMissingUtilityTemplate,
	types.ErrMissingUtilityLanguage,
	types.ErrMissingWebviewURL,
	types.ErrWebviewButtonTextTooLong,
	types.ErrWebviewURLScheme,
}

// errAttrs is the log form of an error. A provider's answer is reduced to its
// code, because the text of a provider error can echo the recipient or the
// message; a translation error is reduced to its sentinel; anything else
// keeps its text, which the code controls.
func errAttrs(err error) []any {
	var pe *PlatformError
	if errors.As(err, &pe) {
		attrs := []any{slog.Int("error_code", pe.StatusCode)}
		if pe.Transport {
			return append(attrs, logging.Err(errors.New(pe.Message)))
		}
		return append(attrs, logging.Err(fmt.Errorf("platform API error (status %d)", pe.StatusCode)))
	}

	var ae *AccountError
	if errors.As(err, &ae) {
		return []any{
			slog.String("provider", string(ae.Provider)),
			slog.String("reason", ae.Reason),
			logging.Err(fmt.Errorf("%s account cannot send (%s)", ae.Provider, ae.Reason)),
		}
	}

	var me *ProviderMessageError
	if errors.As(err, &me) {
		return []any{
			slog.Int("error_code", me.Status),
			logging.Err(fmt.Errorf("provider answered HTTP %d with an error and no code", me.Status)),
		}
	}

	for _, s := range translationSentinels {
		if errors.Is(err, s) {
			return []any{logging.Err(s)}
		}
	}

	var syn *json.SyntaxError
	if errors.As(err, &syn) {
		return []any{logging.Err(fmt.Errorf("invalid JSON at byte %d", syn.Offset))}
	}
	return []any{logging.Err(err)}
}
