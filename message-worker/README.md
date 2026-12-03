# Message Worker Core

Pure Go library for translating platform-agnostic message commands to platform-specific formats (Messenger, WhatsApp, Instagram).

## Overview

This is a production Go service that processes message-sending and thread-control commands from Kafka. It translates platform-agnostic commands to platform-specific API formats, with support for:

1. **Translated messages** (default path): Converts platform-agnostic message types (text, question, media) to platform-specific formats
2. **Native payloads** (`type: "native"`): Pre-formatted Facebook payloads bypassing translation (Phase 1)
3. **Pass thread control** (`type: "pass_thread_control"`): Handoff commands to other apps

**Key Features:**
- Kafka-driven, event-sourced architecture
- Multiple message routing paths by command type
- Retry logic with exponential backoff (100ms → 200ms → 400ms)
- Token caching from PostgreSQL
- Error classification (platform vs non-platform) for proper state transitions
- Comprehensive test coverage with native and handoff tests
- Production-ready for Messenger (stubs for WhatsApp/Instagram)

## Architecture

```
message-worker/
├── cmd/
│   └── message-worker/
│       └── main.go      # Service entry point
├── chart/               # Helm deployment chart
├── types/
│   ├── command.go       # SendMessageCommand (incl. ResolvedMedia), MessageContent (including native & pass_thread_control)
│   ├── errors.go        # Error types
│   ├── events.go        # Event envelope types
│   ├── media.go          # MediaSendable/MediaSendKind/MediaHandle -- data shapes for the media handle layer
│   ├── messenger.go     # Messenger API types
│   ├── whatsapp.go      # WhatsApp API types (WhatsAppMedia: Link or ID)
│   └── instagram.go     # Instagram API types
├── mediaresolve/
│   └── mediaresolve.go  # Pure resolver: Resolve() decides by-id vs by-url; ParseAssetID() parses /a/<uuid>
├── client.go            # MessageSender interface
├── messenger_client.go  # Messenger API client (SendMessage, SendNativeMessage, PassThreadControl)
├── mediastore.go        # MediaStore interface + PostgresMediaStore (read-only handle lookup)
├── worker.go            # Worker orchestration; Worker.resolveMedia runs the media resolution shell
├── translator.go        # Messenger translation
├── translator_whatsapp.go  # WhatsApp translation
├── translator_instagram.go # Instagram translation
├── retry.go             # Retry logic with exponential backoff
├── tokenstore.go        # Token storage/caching
├── kafka.go             # Kafka producer
├── stub_clients.go      # Stub implementations for unimplemented platforms
└── *_test.go            # Comprehensive tests including native, handoff, and media resolution
```

## Usage

### Basic Translation

```go
import (
    messageworker "github.com/vlab-research/fly/message-worker-core"
    "github.com/vlab-research/fly/message-worker-core/types"
)

// Create a command
cmd := types.SendMessageCommand{
    CommandID:      "cmd_123",
    ConversationID: "conv_456",
    UserID:         "user_789",
    Platform:       types.PlatformMessenger,
    Message: types.MessageContent{
        Type: types.MessageTypeText,
        Text: stringPtr("Hello, world!"),
    },
}

// Translate to Messenger format
messengerMsg, err := messageworker.TranslateToMessenger(cmd)
if err != nil {
    log.Fatal(err)
}

// Use messengerMsg to call Bottleneck API
```

### Question with Options

```go
// Messenger (quick replies)
cmd := types.SendMessageCommand{
    Platform: types.PlatformMessenger,
    Message: types.MessageContent{
        Type:         types.MessageTypeQuestion,
        QuestionText: stringPtr("What is your gender?"),
        Options: []types.Option{
            {Value: "male", Label: "Male"},
            {Value: "female", Label: "Female"},
            {Value: "other", Label: "Other"},
        },
    },
}

messengerMsg, _ := messageworker.TranslateToMessenger(cmd)
// Result: text + quick_replies (3 buttons)

// WhatsApp (buttons for ≤3, list for 4-10)
cmd.Platform = types.PlatformWhatsApp
whatsappMsg, _ := messageworker.TranslateToWhatsApp(cmd)
// Result: interactive message with 3 buttons

// Add more options (4+)
cmd.Message.Options = append(cmd.Message.Options, types.Option{Value: "prefer_not", Label: "Prefer not to say"})
whatsappMsg, _ = messageworker.TranslateToWhatsApp(cmd)
// Result: interactive message with list (4 items)
```

### Media Messages

```go
cmd := types.SendMessageCommand{
    Platform: types.PlatformWhatsApp,
    Message: types.MessageContent{
        Type:      types.MessageTypeMedia,
        MediaType: mediaTypePtr(types.MediaTypeImage),
        MediaURL:  stringPtr("https://example.com/image.jpg"),
        Caption:   stringPtr("Check this out!"),
    },
}

whatsappMsg, _ := messageworker.TranslateToWhatsApp(cmd)
// Result: image message with caption
```

### Native Payload (Phase 1 - Messenger only)

```go
// Pre-formatted Facebook API payload - skips translation entirely
cmd := types.SendMessageCommand{
    CommandID:         "cmd_native_123",
    UserID:            "user_456",
    Platform:          types.PlatformMessenger,
    PlatformAccountID: "page_789",
    Message: types.MessageContent{
        Type: types.MessageTypeNative,
        NativePayload: json.RawMessage(`{
            "recipient": {"id": "user_456"},
            "message": {
                "text": "What's your gender?",
                "quick_replies": [
                    {"content_type": "text", "title": "Male", "payload": "male"},
                    {"content_type": "text", "title": "Female", "payload": "female"}
                ]
            }
        }`),
    },
}

// Worker calls SendNativeMessage, which POSTs the payload directly to /me/messages
// No translation occurs - payload is sent as-is
```

### Pass Thread Control (Messenger handoff)

```go
// Hand off conversation to another app
cmd := types.SendMessageCommand{
    CommandID:         "cmd_handoff_123",
    UserID:            "user_456",
    Platform:          types.PlatformMessenger,
    PlatformAccountID: "page_789",
    Message: types.MessageContent{
        Type:            types.MessageTypePassThreadControl,
        TargetAppID:     "263902037430900",  // Target app's ID
        HandoffMetadata: `{"source":"replybot","reason":"live_agent_request"}`,
    },
}

// Worker calls PassThreadControl, which POSTs to /me/pass_thread_control
// Hands off the conversation thread to the target app
```

## Command Routing

The worker routes commands by message type:

### 1. Translated Messages (default path)
Existing message types that go through translation: `text`, `question`, `media`
- Routes to `processTranslatedMessage()`
- Calls appropriate translation function (Messenger/WhatsApp/Instagram)
- Example: Platform-agnostic question with options → platform-specific quick replies/buttons

### 2. Native Passthrough (`type: "native"`)
Pre-formatted platform-specific payloads (Phase 1 - Facebook only)
- Routes to `processNativeMessage()`
- Skips translation entirely
- Forwards `native_payload` (json.RawMessage) directly to Facebook `/me/messages`
- Use case: Replybot sends pre-built Facebook message with exact structure it generated

### 3. Pass Thread Control (`type: "pass_thread_control"`)
Handoff commands for conversation transfer
- Routes to `processPassThreadControl()`
- Calls Facebook `/me/pass_thread_control` endpoint
- Required fields: `target_app_id`, `handoff_metadata`
- Use case: Hand off conversation to live agent or different app

## Translation Logic

### Messenger

The `text` message type is dispatched further by the field type carried in
`metadata.type`, because several Typeform field types are platform-agnostic
"text" but render on Messenger as template attachments.

| Message Type (`metadata.type`) | Translation |
|-------------|-------------|
| Text — short_text/long_text/number/date/**email/phone_number**/upload/wait/stitch | `text` field only (no quick reply) |
| Text — `webview` | `attachment` button template: single `web_url` button (`webview_height_ratio:"full"`, `messenger_extensions` from `metadata.extensions`, default true) |
| Text — `notify` | `attachment` `one_time_notif_req` template (`title` + `payload:{"ref":…}`) |
| Text — `notification_messages` | `attachment` `notification_messages` template (`title`, timezone, cta_text, `payload:{"ref":…}`) |
| Text/Question — `metadata.type == "utility_message"` | `message.template` (Meta message template) — see below. Dispatched ahead of the base-type switch since replybot emits this as base type `question` when the field has choices and `text` when it doesn't. |
| Question (≤13 options) | `text` + `quick_replies`; each payload `{"value":<label>,"ref":<fieldRef>}` |
| Question (>13 options) | Error: `ErrTooManyOptions` |
| Media | `attachment` with type and URL (`is_reusable: true`) |
| Native (phase 1) | Bypass translation, send raw payload |
| Pass Thread Control | Call `/me/pass_thread_control` endpoint |

These shapes mirror `@vlab-research/translate-typeform` (the reference the
facebot integration tests assert against). `Attachment.Payload` is `interface{}`
so it can hold either an `AttachmentPayload` (media) or a `TemplatePayload`
(button / one_time_notif_req / notification_messages).

#### Utility templates (`utility_message`) and message tags (`sendParams`)

Two Facebook Send API fields — `messaging_type` and `tag` — ride at the
**top level** of the outbound request, as siblings of `"message"`, not
nested inside it. `TranslateToMessenger` only builds the message body
(`types.MessengerMessage`), so these two fields are derived separately by
`getMessengerSendParams(cmd)` (`translator.go`) and carried alongside the
message in `types.MessengerSendRequest`, which `worker.go`'s
`processSendMessage` constructs for the Messenger platform and
`MessengerClient.SendMessage` (`messenger_client.go`) unwraps onto
`FacebookSendRequest{MessagingType, Tag, Message}`.

- **`utility_message`** (`metadata.type == "utility_message"`): the
  go-forward re-contact mechanism — a Meta-approved message template rather
  than free-form text/question, required once a conversation falls outside
  Messenger's normal messaging window. `template`/`language`/`params` come
  from the field's metadata (populated from its parsed YAML description in
  replybot); buttons come from the field's own choices — one
  `{type: "POSTBACK", payload: <field ref>}` per choice (same ref value
  repeated for every button, matching the reference translator). `params`
  always produces a `body` component (even if empty); a `buttons` component
  is added only when there are choices. `messaging_type` is hardcoded to
  `"UTILITY"` by `getMessengerSendParams` — replybot's current pipeline
  (`generic-translator.js`) does not set this itself, unlike the older
  `@vlab-research/translate-typeform` reference translator.

  ```json
  { "recipient": {...},
    "messaging_type": "UTILITY",
    "message": { "template": {
      "name": "<template>",
      "language": { "code": "<language>" },
      "components": [
        { "type": "body",    "parameters": [ { "type": "text", "text": "<param>" }, ... ] },
        { "type": "buttons", "parameters": [ { "type": "POSTBACK", "payload": "<field ref>" }, ... ] }
      ] } } }
  ```

- **Message tags** (`message.metadata.sendParams.{messaging_type,tag}`):
  replybot's `transition.js` `buildCommands` nests a field's `sendParams`
  (from its parsed description, e.g. `{"sendParams":{"tag":"CONFIRMED_EVENT_UPDATE","messaging_type":"MESSAGE_TAG"}}`)
  under `command.message.metadata.sendParams`, and never promotes it to the
  top level (see `replybot/lib/typewheels/transition.test.js`). Tags are in
  active production use (recontact outside the standard messaging window
  for non-utility content, e.g. `CONFIRMED_EVENT_UPDATE`). `getMessengerSendParams`
  reads `sendParams.messaging_type`/`sendParams.tag` straight off
  `cmd.Message.Metadata` for any message type — the message body itself is
  translated exactly as it would be without a tag (plain text/question),
  only the top-level `messaging_type`/`tag` change.

  ```json
  { "recipient": {...}, "messaging_type": "MESSAGE_TAG", "tag": "CONFIRMED_EVENT_UPDATE", "message": { "text": "..." } }
  ```

  `utility_message` always wins over `sendParams` for `messaging_type`/`tag`
  (a utility field is never also tagged) — see `getMessengerSendParams`.

### WhatsApp

| Message Type | Translation |
|-------------|-------------|
| Text | `type: "text"` with `body` |
| Question (≤3 options) | `type: "interactive"` with buttons; each button id `{"value":<option value>,"ref":<fieldRef>}` |
| Question (4-10 options) | `type: "interactive"` with list; each row id `{"value":<option value>,"ref":<fieldRef>}` |
| Question (>10 options) | Error: `ErrTooManyOptions` |
| Media | Type-specific field (`image`, `video`, `audio`, `document`) |

A `document` also carries `filename`, the last path segment of the media URL
(`mediaresolve.Filename`). Neither a cached media id nor a link gives WhatsApp a
name, so without it the recipient sees "untitled". Dashboard asset URLs end in
the uploaded file's name, so the name a researcher uploaded is the one shown.
Renaming that URL segment in the survey renames the document; the asset is
unchanged.

### Instagram

Same as Messenger (Instagram uses the same API structure).

## Error Handling

The translation functions return clear errors for invalid inputs:

```go
// Missing required fields
ErrMissingTextField
ErrMissingQuestionTextField
ErrMissingOptions
ErrMissingMediaType
ErrMissingMediaURL

// Platform limitations
ErrTooManyOptions         // Exceeded platform's option limit
ErrUnsupportedMediaType   // Media type not supported by platform
ErrUnsupportedMessageType // Unknown message type
```

### Worker outcomes: `HandledError`

`Worker.ProcessCommand` returns three distinguishable outcomes, because a failed
send still needs its Kafka offset committed (replaying it would re-send a message
the user may already have received) without being logged as a success:

| Return | Meaning | Consumer action |
|--------|---------|-----------------|
| `nil` | Message sent | commit; log success |
| `*HandledError` | Send failed, reported to botserver as a `machine_report` | commit; log a warning with the underlying error |
| any other error | Processing failed (unparseable payload, unknown command type) | do not commit; log an error |

`HandledError` is created inside `reportError`, so every send path that reports a
failure returns it without extra ceremony. It implements `Unwrap()`, so
`errors.Is` / `errors.As` / `IsPlatformError` still see the wrapped
`*PlatformError`.

Not every failure is a `HandledError`. `emitWhatsAppEcho` failures are logged and
swallowed — the message *was* sent, so the send did not fail; only the internal
echo that advances the state machine did. Legacy `native` commands and unknown
command types return plain errors: nothing was sent and nothing was reported, so
they are genuine processing failures.

### The `machine_report` envelope

`reportError` POSTs to hermes' `/synthetic` endpoint. Because it fires on **every** send
failure, message-worker is one of the two highest-volume synthetic producers in the system.

```jsonc
{
  "user":       "<cmd.UserID>",
  "account_id": "<cmd.PlatformAccountID>",
  "platform":   "<cmd.Platform>",          // "messenger" | "whatsapp"
  "event":      { "type": "machine_report", "value": { /* MachineReportValue */ } }
}
```

All three of `user`, `account_id` and `platform` are **required** by the event envelope
contract (`documentation/event-envelope.md`). Hermes rejects an incomplete POST with 400
once `SYNTHETIC_REQUIRE_CONVERSATION` is enabled, so a poster that drops one loses the
report — and the report is what drives the conversation to `FB` / `STATE_ACTIONS` → `ERROR`
where dean's sweep can retry it. The request carries `X-Vlab-Poster: message-worker` so
hermes can name message-worker in a rejection log.

**`MachineReportValue` is a different thing from the envelope.** It has its own `User` and
`Page` fields *inside* `event.value` — that is the payload the state machine reads, and it
is deliberately untouched. Only the envelope gained fields.

**Not botparty.** `message-worker/synthetic.go` declares a local `SyntheticEvent` struct and
a local `SyntheticPoster`, because `botparty.ExternalEvent` lives in a separate repo and has
no `Platform` field. `dean` established this pattern; hermes passes unknown fields through
untouched. The non-200 error text is preserved verbatim from `botparty.Send`
(`"Non 200 response from Botserver: %v"`) because log greps depend on it.

**Residual risk:** `cmd.Platform` is populated on every live path — replybot's
`buildCommands` always sets it, defaulting to `messenger` — but the backward-compat
`parseLegacyPassThreadControl` path builds a `SendMessageCommand` from a legacy wire shape
whose `platform` may be absent, which would post an empty platform. Replybot no longer emits
that shape. It is deliberately **not** defaulted here: silently substituting a platform is
how the cross-account bug happened, so an empty value is left to fail loudly at the gate.

See `documentation/message-worker-deployment.md` ("Error Handling Flow") for how
this interacts with offset commits and consumer lag.

## message-worker is a direct producer to `chat-events`

**This service writes to the event topic itself, bypassing hermes.** That is easy to miss —
message-worker looks like a *poster* (it POSTs `machine_report` to `/synthetic`, above), and
`documentation/event-envelope.md` said for a while that `chat-events` had exactly one
producer. It does not. Two of message-worker's paths lead to the topic:

| Path | Live? | Shape |
|---|---|---|
| `emitWhatsAppEcho` → `PublishRawEvent` | **yes** | replybot-shaped `bot_echo` |
| `emitMessageSent` / `emitMessageFailed` → `PublishEvent` | no — call sites commented out (`worker.go:187`, `:301`); `emitMessageFailed` has no caller at all | `types.UniversalEvent` |

The topic is `KAFKA_EVENT_TOPIC` (`config.go`, default `chat-events`), wired to the
`chatTopic` anchor in every values file — the same topic hermes ingests into and replybot
consumes.

### It must partition exactly as hermes does

Both key by user id, and replybot needs all of a user's events on one partition, so both set
`partitioner: murmur2_random` (librdkafka's default hashes differently).
`kafka_partition_test.go` checks message-worker lands each key on hermes' partition.

### Therefore: anything published here must stamp the envelope itself

Every event body on `chat-events` carries top-level `account_id` and `platform`
(`documentation/event-envelope.md`). Nothing upstream will add them to an event this service
publishes.

`emitWhatsAppEcho` exists because WhatsApp has no native echo webhook (unlike Messenger's
`is_echo`), and the echo is what advances replybot's state machine `RESPONDING → QOUT`. It
stamps both fields from `cmd.PlatformAccountID` and the WhatsApp branch it is already inside —
nothing is derived or inferred — and retains `phone_number_id` alongside them, because the
`messages` backfill reads the account out of historical `content` under the per-shape name.

The body is built by `BuildWhatsAppEcho` (`envelope.go`), which is pure and takes the clock
as a parameter so the wire shape is assertable byte-for-byte.

The echo also carries `text`, the message as the participant saw it (`EchoText`: the text, a
question's text without its options, or a media caption). Nothing in the state machine reads it;
it is the bot's side of the full messages export (`documentation/full-messages-export.md`).

> **Why this is called out so heavily.** Until 2026-08-17 the echo carried six fields and
> neither identity field. Every WhatsApp send archived a `messages` row with a NULL
> `account_id`, and the replay query's temporary `OR account_id IS NULL` clause — there so
> un-backfilled *historical* rows keep replaying — matched those NULL rows for **every**
> account, leaking a participant's echoes across all of their conversations. Production
> exposure was zero (the echo is not deployed), but it reproduced, deterministically, the
> exact bug `planning/conversation-identity.md` exists to fix.

### The envelope guard

`kafka.go` funnels **both** `PublishEvent` and `PublishRawEvent` through one `publish()`,
which calls `guardEnvelope` before anything reaches the topic. One chokepoint, both doors:
a new direct producer in this service is checked whether or not its author knows the guard
is there.

The decision is pure and lives in `envelope.go`:

```go
MissingEnvelopeFields(value []byte) []string   // nil when complete; total, never panics
```

It inspects the **serialized bytes** rather than a typed struct, so it holds for every shape
this service publishes — including ones not yet written. A field counts as present only when
it is a **non-empty JSON string**, the same rule hermes applies when stamping and replybot's
`identityComponent` applies when reading. `types.UniversalEvent` fails it on both counts: its
`platform` marshals as the object `{"type":…,"account_id":…}` and it has no top-level
`account_id`. That is pinned by `TestUniversalEvent_DoesNotSatisfyTheEnvelope`, so whoever
revives those emitters is told before they deploy.

| `STRICT_EVENT_ENVELOPE` | Behaviour |
|---|---|
| absent / false (**default**) | log `CHAT_EVENTS_ENVELOPE_MISSING` at `Error`, publish anyway |
| true | log, then refuse to publish |

**Reporting is the default deliberately.** Refusing cannot break message *delivery* — the
message is sent before the echo is emitted, and the echo's error is already logged and
swallowed at `worker.go:181` — but it does drop the echo, and on WhatsApp the echo is the
only thing that advances the conversation. Refusing stalls every WhatsApp survey; publishing
unstamped degrades replybot to an unscoped replay, which still advances it. Degraded-but-
moving beats stopped for a producer bug a human has to fix anyway. Turn strict on in
staging, and in production once `CHAT_EVENTS_ENVELOPE_MISSING` reads zero — via a committed
values file, like `SYNTHETIC_REQUIRE_CONVERSATION` and `STRICT_EVENT_PLATFORM`.

The guard logs identity only — Kafka key, topic, missing fields. Never the body, which
carries participant message content.

## Testing

The package includes comprehensive table-driven tests:

```bash
go test -v ./...
```

**Test Coverage:**
- ✅ Text messages
- ✅ Questions with various option counts
- ✅ Option limit boundaries (3, 10, 13)
- ✅ All media types (image, video, audio, file)
- ✅ Error cases (missing fields, too many options)
- ✅ All platforms (Messenger, WhatsApp, Instagram)

**Results:**
```
26 tests, 26 passed, 0 failed
```

## Platform Limits

| Platform | Text | Question Options | Media Types |
|----------|------|-----------------|-------------|
| Messenger | ✅ | ≤13 quick replies | image, video, audio, file |
| WhatsApp | ✅ | ≤3 buttons, ≤10 list | image, video, audio, document |
| Instagram | ✅ | ≤13 quick replies | image, video, audio, file |

## Integration with Message-Worker

This library provides the core translation logic. The full Message-Worker will:

1. Consume `SendMessageCommand` from Kafka
2. Call appropriate translation function based on platform
3. Call Bottleneck API with translated message
4. Retry on failure (2-3 attempts, exponential backoff)
5. Emit `MessageSent` or `MessageFailed` events

```go
// Example integration
func (w *MessageWorker) ProcessCommand(ctx context.Context, cmd types.SendMessageCommand) error {
    // Translate based on platform
    var platformMsg interface{}
    var err error

    switch cmd.Platform {
    case types.PlatformMessenger:
        platformMsg, err = messageworker.TranslateToMessenger(cmd)
    case types.PlatformWhatsApp:
        platformMsg, err = messageworker.TranslateToWhatsApp(cmd)
    case types.PlatformInstagram:
        platformMsg, err = messageworker.TranslateToInstagram(cmd)
    default:
        return fmt.Errorf("unsupported platform: %s", cmd.Platform)
    }

    if err != nil {
        w.emitMessageFailed(ctx, cmd, err)
        return err
    }

    // Call Bottleneck API with retry
    messageID, err := w.bottleneck.SendMessage(ctx, platformMsg)
    if err != nil {
        w.emitMessageFailed(ctx, cmd, err)
        return err
    }

    w.emitMessageSent(ctx, cmd, messageID)
    return nil
}
```

## Token Lookup (TokenStore)

`TokenStore.GetToken(ctx, platform, platformAccountID)` resolves the platform API access token
from the `credentials` table, whose natural key is `(entity, key)` — `key` holds the platform
account id (`facebook_page` page_id, `whatsapp_business` phone_number_id).

- **Platform known** (the normal case — clients pass `types.PlatformMessenger` /
  `types.PlatformWhatsApp`): lookup is `WHERE entity = $1 AND key = $2`, mapping
  platform→entity (messenger→facebook_page, whatsapp→whatsapp_business).
- **Platform absent/unmapped**: falls back to
  `WHERE key = $1 AND entity IN ('facebook_page', 'whatsapp_business')`. This is safe because
  the `unique_messaging_account` partial index guarantees account ids are globally unique
  across messaging platforms.

Tokens are cached per `platform + ":" + accountID` with a TTL (`PostgresTokenStore`).
`StaticTokenStore` serves a fixed token for tests/facebot mock. See
`documentation/platform-abstraction.md` ("Account ID Routing").

`TokenStore.GetAccount` returns the token **and** the account's provider
(`credentials.details->>'provider'`) from the same row, query and cache entry;
`GetToken` is a thin wrapper over it. `ParseProvider` maps absent/`"meta"` to
`ProviderMeta`, `"turn"` to `ProviderTurn` and `"360dialog"` to `ProviderD360`;
any other value is an error
(`ErrUnknownProvider`), which — like a missing token — is a plain error, so the
conversation goes to `ERROR` (dean retries) rather than `BLOCKED`.
`StaticTokenStore.WithProvider` sets the provider in tests.

## Turn.io provider (WhatsApp)

A Turn-connected number is still platform `whatsapp`; the provider is a property
of the account. Design and contracts: `planning/turn-integration.md` §2.3.
`WhatsAppClient.SendMessage` branches on the account's provider **after** the
token lookup and type check; the Meta Cloud API path is unchanged.

| | Meta (default) | Turn (`details.provider = "turn"`) |
|---|---|---|
| URL | `POST {WHATSAPP_GRAPH_URL}/{phone_number_id}/messages` | `POST {TURN_BASE_URL}/v1/messages` (number implied by the token) |
| Auth | `Bearer <access_token>` | `Bearer <access_token>` (Turn API token) |
| Body | `messaging_product`, `recipient_type`, `to`, type body | same, **without** `messaging_product` |
| Success | `{"messages":[{"id"}]}` | same |
| Error body | Graph `{"error":{code,message}}` | Graph `{"error":{}}` or on-prem `{"errors":[{code,title,details}]}` |

Pure helpers live in `turn.go` (`turnMessagesURL`, `buildTurnSendBody`,
`classifyTurnError`, `parseTurnSuccess`, `parseRetryAfter`); `sendTurn` in
`whatsapp_client.go` is the IO shell.

**Errors.** A Turn error becomes a `*PlatformError` carrying the **Meta** error
code from the body, so `reportError` (FB → BLOCKED), `WHATSAPP_RETRY_CODES` and
dean's `DEAN_FB_CODES` treat it exactly like the same code from the Cloud API. A
body with no code falls back to the HTTP status, as the Meta path does.

**429.** Turn's own per-number limit. Always retriable. The `Retry-After`
header (seconds, or an HTTP-date) is carried on `PlatformError.RetryAfter`, and
`RetryWithBackoff` waits `max(backoff, RetryAfter)` before the next attempt —
not capped by `MAX_BACKOFF_MS`, but still bounded by `MAX_RETRY_ELAPSED` (a
Retry-After that would overrun the budget ends the retries instead). Meta
errors never set `RetryAfter`, so Meta retry timing is unchanged. A 429 whose
body carries no code is reported as `130429` (Cloud API throughput limit): if
retries are exhausted the conversation lands on a code dean's blocked sweep
already retries, instead of a bare `429` it does not know.

**Pacing.** `pacer.go`: each Turn number is limited to `TURN_RATE_PER_MINUTE`
sends (default 60, Turn's documented default), spaced evenly with no burst — a
burst-then-refill bucket could put twice the limit into one fixed window, and
Turn does not say whether its window is fixed or sliding. In-retry attempts are
paced too. **The limit is per replica**: N replicas can send N × the rate for
one number. A paced send parks its burrow worker; at 60/min a busy number will
back the pool up quickly, which is why the rate must be raised with Turn before
any real study (planning §5).

**Media.** Two cases, decided before any request is made:
- *By media id* — refused with `ErrTurnMediaHandle`, a plain error (→ `ERROR`,
  not `BLOCKED`). Our ids come from `media_handle`, which holds **Meta** Cloud
  API ids; Turn cannot resolve them. With `MEDIA_HANDLE_USE=true` (production)
  a Turn account gets an id whenever the dashboard fan-out has written a handle
  under its account id. Turn media upload (`POST /v1/media`) is not implemented.
- *By link* — passed through. Turn documents `link` only for interactive
  headers and template parameters, not for plain media messages; this is an
  open assumption until tested against a live number.

**Not configured.** A Turn account on a client without `WithTurn` fails with a
plain error naming `TURN_BASE_URL`; `main.go` always wires it.

## 360dialog provider (WhatsApp)

A 360dialog-connected number is platform `whatsapp` with
`credentials.details.provider = "360dialog"`; its `access_token` is the
number's 360dialog API key. Design: `planning/360dialog-integration.md`
("Outbound"). Feature doc: `documentation/360dialog-whatsapp.md`.

| | Meta (default) | 360dialog |
|---|---|---|
| URL | `POST {WHATSAPP_GRAPH_URL}/{phone_number_id}/messages` | `POST {D360_BASE_URL}/messages` (number implied by the key) |
| Auth | `Bearer <access_token>` | `D360-API-KEY: <access_token>`, no `Authorization` |
| Body | Cloud API body (`buildCloudSendBody`) | the same bytes; 360dialog requires `messaging_product`, `recipient_type` and `type` |
| Error body | Graph `{"error":{code,message}}` | `{"error":"<string>"}`, `{"code":"insufficient_balance","error":...}`, or Graph |

Pure helpers live in `d360.go` (`d360MessagesURL`, `classifyD360Error`,
`parseD360Success`); `sendD360` in `whatsapp_client.go` is the IO shell, and it
shares `postProvider` (the POST, body read and `Retry-After` parse) with
`sendTurn`.

**Errors leave Meta-shaped.** `error` is decoded leniently (`providerError` in
`provider_errors.go`: Graph object or bare string). A Meta code in the body
becomes a `*PlatformError` with that code, so 131047/131026/131056 behave as on
the Cloud API. A string error has no code and falls back to the HTTP status
(`isRetriableHTTPStatus`: 5xx retriable, other 4xx not, which is also
360dialog's guidance).

**429.** `rateLimitError` (`provider_errors.go`), shared with Turn: always
retriable after `max(backoff, Retry-After)`; reported as `130429`
(`throughputLimitCode`) when the body has no code.

**`insufficient_balance`.** Returns `ErrD360InsufficientBalance`, a plain
error: the participant did nothing, so `reportError` tags it `STATE_ACTIONS`
and the conversation goes to `ERROR`, which dean retries, not `BLOCKED`.
`main.go` logs it at error level, since every send on the number fails until
the account owner tops up.

**Pacing.** Optional. `D360_RATE_PER_MINUTE` > 0 paces each 360dialog number
with the same `Pacer` Turn uses; the default `0` leaves them unpaced, as the
Cloud API path is, because 360dialog's limit (80 msg/s) is the Cloud API's and
a paced send holds a pool worker.

**Media (interim).** `media_link_only.go`: `Worker.WithAccounts(tokenStore)`
lets `resolveMedia` read the account's provider, and a 360dialog account skips
the `media_handle` lookup, so media goes by `link`. Cached handles are Meta
media ids, assumed unusable through 360dialog. This is replaced by the
provider-aware lookup of `planning/provider-media.md` §9 phase 4. A failed
account lookup is treated as Meta (the send then fails on the same lookup).

**Not configured.** A 360dialog account on a client without `WithD360` fails
with a plain error naming `D360_BASE_URL`; `main.go` always wires it.

## Media handle layer

See `planning/media-abstraction.md` for the full design (§8.3 resolution rules, §13 failure
modes). Summary of how it plugs into this service:

- `mediaresolve/mediaresolve.go` is the pure, clock-injected core: `Resolve(now, url, handle,
  margin) MediaSendable` decides `MediaByID` vs `MediaByURL`; `ParseAssetID(url)` extracts the
  asset UUID from a `/a/<uuid>` path, host-independent, and reports `false` for any
  third-party URL (no lookup is attempted for those).
- `mediastore.go` (`MediaStore` interface, `PostgresMediaStore` impl) is the sole IO: a
  read-only, uncached primary-key lookup of `(asset_id, account_id)` against
  `chatroach.media_handle`. The worker never writes media state.
- `Worker.resolveMedia` (in `worker.go`) is the impure shell that runs once at the top of
  `processSendMessage`, before the platform switch, and sets
  `SendMessageCommand.ResolvedMedia` (`json:"-"`, never serialised — a derived translation
  input, not wire data). It implements the three order-sensitive resolution rules:
  1. A legacy `media_attachment_id` (Messenger only) wins outright — resolver never runs,
     `ResolvedMedia` stays nil, and the translator's existing byte-for-byte-pinned branch
     handles it (`translator_attachment_id_test.go`).
  2. Otherwise, default `ResolvedMedia` to `MediaByURL`. If the handle layer is enabled
     (`WithMediaStore(..., use=true, ...)`) and the URL parses as one of our asset URLs, look
     up the handle and let `mediaresolve.Resolve` decide. **A store lookup error is logged
     and treated as a miss** — degrading to `MediaByURL`, never surfaced as a send failure.
     This is the design's core invariant: the handle layer can fail entirely (CRDB down, no
     handle yet, expired with the margin not yet caught by the reconciler) and messages still
     send.
  3. Neither URL nor attachment id present — existing validation error, unchanged.
- The URL fallback is unconditional: every miss sends by link, on every platform and
  provider. Resolution also runs **before the worker knows the account's provider**: the
  provider comes from `GetAccount` inside `WhatsAppClient.SendMessage`, after
  `ResolvedMedia` is set, and the handle lookup is by `(asset_id, account_id)` only. So a
  Turn account is handed whatever handle exists under its account id (a Meta id), which
  the Turn path then refuses with `ErrTurnMediaHandle`; with no handle it sends by link.
  The agreed per-provider design is `planning/provider-media.md` (not built).
- The three translators (`translateMessengerMedia`, `translateWhatsAppMedia`,
  `translateInstagramMedia`) take `resolved *types.MediaSendable` as an added parameter and
  branch on `resolved.Kind` when no legacy attachment id is present. The exported
  `TranslateToMessenger` / `TranslateToWhatsApp` / `TranslateToInstagram` signatures are
  unchanged — only the unexported inner functions gained the parameter, so the ~40 existing
  translator test call sites did not need touching.
- `types.WhatsAppMedia` (`types/whatsapp.go`) gained an `ID` field alongside `Link`, both
  `omitempty`, so exactly one of `{"link": ...}` / `{"id": ...}` is ever sent.
- **Config**: `MEDIA_HANDLE_USE` (bool, default `false` — ships dark) and
  `MEDIA_HANDLE_MARGIN` (duration, default `1h`, e.g. `MEDIA_HANDLE_MARGIN=90m`). Wired in
  `cmd/message-worker/main.go` via `worker.WithMediaStore(mediaStore, config.MediaHandleUse,
  config.MediaHandleMargin)`; a `PostgresMediaStore` construction failure at startup logs a
  warning and leaves the worker on URL-only sends rather than failing to start — consistent
  with "the handle layer is an optimisation, never a requirement."
- **Metrics**: message-worker has no `promauto`/`client_golang` metrics infrastructure today
  (checked: no import of either anywhere in this module or its siblings). The by-URL health
  signal from §8.5 ("a by-URL send for dashboard-uploaded media is an anomaly and should sit
  near zero") is therefore emitted as a structured log line
  (`w.logger.Info("media resolved by_url", ...)`) rather than a counter. Wiring this into
  real metrics is an open follow-up — see the implementation notes in
  `planning/media-abstraction-build-notes.md`.

## Components

### Core Translation (Complete)
- Platform-agnostic to platform-specific message translation
- Messenger, WhatsApp, and Instagram support
- Comprehensive validation and error handling
- 26 translation tests, 86.4% coverage

### Bottleneck Client (New)
- HTTP client for Bottleneck API
- Automatic retry for transient failures
- Proper error classification (retriable vs non-retriable)
- 6 comprehensive tests

### Retry Logic (New)
- Exponential backoff (100ms → 200ms → 400ms)
- Context-aware cancellation
- Configurable retry parameters
- 9 comprehensive tests

### Worker Orchestration (New)
- End-to-end command processing
- Event emission (message_sent, message_failed)
- Proper error propagation
- 6 comprehensive tests

## Test Results

**Total:** 41 tests passing, 0 failures
**Coverage:** 78.9%
**Execution Time:** ~470ms

```bash
go test -v ./...
# PASS
# ok      github.com/vlab-research/fly/message-worker-core        0.471s  coverage: 78.9% of statements
```

See [IMPLEMENTATION_SUMMARY.md](./IMPLEMENTATION_SUMMARY.md) for detailed implementation documentation.

## Local Development

### Overview

The dev workflow uses a local Kind cluster. `make dev` (from `devops/`) bootstraps
the full cluster including Kafka, CockroachDB, and redis-ha, then deploys all
services via Helm using `devops/values/integrations/fly.yaml`. The Helm-deployed
replybot is the tagged release image; `dev.sh` scripts replace individual services
with locally-built images.

### Prerequisites

- Kind cluster running: `cd devops && make dev`
- Local registry at `localhost:5000` (created by `make dev` via `kind-with-registry.sh`)
- Facebot deployed: `kubectl apply -f devops/testing/facebot.yaml`

### Deploy message-worker locally

```bash
cd message-worker
./dev.sh
```

This builds the image, pushes to the local Kind registry, and applies `kube-dev/dev.yaml`.

### Deploy replybot locally (required — Helm image lacks message-worker changes)

```bash
cd replybot
./dev.sh
```

The Helm-deployed replybot (`v0.0.168`) still calls Facebook directly. The branch
version publishes to `KAFKA_COMMAND_TOPIC=commands` instead, so this step is required
for the end-to-end flow to work.

### Full local dev workflow

```bash
# 1. Bootstrap cluster (first time or after cluster reset)
cd devops && make dev

# 2. Deploy facebot mock
kubectl apply -f devops/testing/facebot.yaml
kubectl wait --for=condition=available deployment/gbv-facebot --timeout=5m

# 3. Replace replybot with local build
cd replybot && ./dev.sh

# 4. Deploy message-worker
cd message-worker && ./dev.sh

# 5. Run integration tests
cd devops && make start-testrunner
kubectl wait --for=condition=complete job/testrunner --timeout=20m
kubectl logs -l app=testrunner --tail=-1
```

### Kafka topics in dev

The `commands` topic is provisioned by `devops/dev/kafka-topics.yaml` (applied
during `make dev`). Message-worker reads from `commands`; replybot publishes to
`commands` (default for `KAFKA_COMMAND_TOPIC` / `KAFKA_COMMANDS_TOPIC`).

### Environment variables (kube-dev)

| Variable | Value | Notes |
|----------|-------|-------|
| `KAFKA_BROKERS` | `kafka:9092` | Dev cluster Kafka service |
| `KAFKA_COMMAND_TOPIC` | `commands` | Input topic from replybot |
| `KAFKA_EVENT_TOPIC` | `chat-events` | Output topic. This service produces to it **directly** — see "message-worker is a direct producer to `chat-events`" |
| `STRICT_EVENT_ENVELOPE` | unset (= false) | `true` makes the producer refuse an event lacking `account_id`/`platform` instead of logging `CHAT_EVENTS_ENVELOPE_MISSING` and publishing |
| `DATABASE_URL` | `postgresql://chatroach@db-cockroachdb-public:26257/chatroach?sslmode=disable` | Token lookup |
| `BOTSERVER_URL` | `http://fly-botserver` | Error reporting via `/synthetic` |
| `FACEBOOK_GRAPH_URL` | `http://gbv-facebot` | Points to facebot mock in dev |
| `TURN_BASE_URL` | unset (= `https://whatsapp.turn.io`) | Turn.io API root for `provider: turn` WhatsApp accounts; point at facebot in tests |
| `TURN_RATE_PER_MINUTE` | unset (= `60`) | Sends per minute per Turn number, **per replica**. Must be > 0 (startup error otherwise) |
| `NUM_WORKERS` | `10` | Reduced from production default of 100 |

## Dependencies

- Go 1.21+
- `github.com/google/uuid` v1.6.0 (UUID generation)
- Standard library (context, net/http, encoding/json, time, errors)

## License

Copyright (c) vlab-research
