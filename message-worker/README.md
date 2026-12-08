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
- Retry logic with jittered exponential backoff (100ms → 200ms → 400ms, each drawn between half and all)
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
├── retry.go             # Retry logic with jittered exponential backoff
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
| `nil` | Message sent | commit; one info line |
| `*HandledError` | Send failed, reported to botserver as a `machine_report` | commit; one warn line with `error_code` (error when it is an `AccountError`) |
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
(`"Non 200 response from Botserver: %v"`) because log greps depend on it; it
reaches the logs as the `err` of a `machine_report not delivered` line.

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

## WhatsApp providers (Meta, Turn, 360dialog)

A Turn- or 360dialog-connected number is still platform `whatsapp`; the
provider is a property of the account (`credentials.details.provider`). Feature
docs: `documentation/turn-whatsapp.md`, `documentation/360dialog-whatsapp.md`.

**One table, one send.** `waProviders` (`whatsapp_providers.go`) holds
everything that differs between providers; `WhatsAppClient.SendMessage`
(`whatsapp_client.go`) and `parseSendResponse` (`provider_errors.go`) are
shared. The send looks the account's provider up **after** the token lookup and
type check, builds the body, POSTs, and classifies the answer.

| | Meta (default) | Turn (`turn`) | 360dialog (`360dialog`) |
|---|---|---|---|
| URL | `{WHATSAPP_GRAPH_URL}/{phone_number_id}/messages` | `{TURN_BASE_URL}/v1/messages` (number implied by the token) | `{D360_BASE_URL}/messages` (number implied by the key) |
| Auth | `Bearer <access_token>` | `Bearer <access_token>` (Turn API token) | `D360-API-KEY: <access_token>` |
| Body | Cloud API body (`buildCloudSendBody`) | the same **without** `messaging_product` | the Cloud API body |
| Error body | Graph `{"error":{code,message}}` | Graph, or on-prem `{"errors":[{code,title,details}]}` | `{"error":"<string>"}`, `{"code":"insufficient_balance",...}`, or Graph |
| 429 | classified like any status | own per-number limit, retried after `Retry-After` | same as Turn |

A partner's API root is read generically (`LoadConfigFromEnv` in `config.go`)
from `<PREFIX>_BASE_URL`, the prefix and default coming from its table entry,
into `Config.Providers`; `main.go` passes that to `WithProviders`.
`NewWhatsAppClient` starts every provider at its default, so there is no
"provider not configured" state.

**Messenger has no provider seam.** `MessengerClient.metaToken` reads the
account with `GetAccount` and refuses any provider but Meta with an
`AccountError` (reason `provider_not_supported`) before calling Graph, so a
partner's credential on a `facebook_page` row is never sent to Meta. This is
the worker-side twin of dashboard-server's rule that a provider's key never
goes to Graph.

**Adding a provider** is one `waProviders` entry (its `name` equal to its key), its spelling in
`ParseProvider` (`tokenstore.go`) and `testdata/provider/provider-spellings.json`,
its media modes default (`mediaconfig.go`), and its values-file env vars.

**Errors leave as Meta codes** (`parseSendResponse`), the interim shared error
language (`planning/provider-scaling.md`, "Edge contract: errors"). The body is decoded
leniently (`sendResponse`: `error` as a Graph object or a bare string, an
on-prem `errors[]`, a raw top-level `code`). Then:
- a 2xx body with an error is that error; with no code it is a **plain error**
  (`STATE_ACTIONS` → `ERROR`, dean retries), since a code-less
  `*PlatformError` would leave the conversation `BLOCKED` where no retry
  reaches it;
- the provider's `accountError` (360dialog: `insufficient_balance`) returns an
  `AccountError`: not a `*PlatformError`, so the conversation goes to `ERROR`,
  and `main.go` logs any `AccountError` at error level because every send on
  the number fails until a person acts;
- a partner (any provider but Meta) 401 or 403 with no Meta code is an
  `AccountError` with reason `credential_rejected` (`partnerCredentialError`):
  an expired Turn token or revoked 360dialog key would otherwise be a
  `*PlatformError` carrying the bare status, BLOCKED and outside
  `DEAN_FB_CODES`, stranding every conversation on the number. Meta's auth
  failures carry Graph codes (190) and are unaffected. Locked numbers and
  per-number alerting are VIR-133;
- a 429 from a provider with `ownRateLimit` is `rateLimitError`: always
  retriable, `Retry-After` carried on `PlatformError.RetryAfter`, and reported
  as `130429` (`throughputLimitCode`) when the body has no code, so exhausted
  retries land on a code dean's blocked sweep already retries. Meta's 429s are
  not: its account-wide limits are deliberately left out of in-worker retry
  (`WHATSAPP_RETRY_CODES` in the values files);
- a Meta code in the body becomes a `*PlatformError` with that code, so
  `reportError` (FB → `BLOCKED`), `WHATSAPP_RETRY_CODES` and dean's
  `DEAN_FB_CODES` treat it exactly as the same code from the Cloud API;
- anything else falls back to the HTTP status (`isRetriableHTTPStatus`: 5xx,
  408 and 429 retriable, other 4xx not).

**Jitter and Retry-After.** `RetryWithBackoff` (`retry.go`, every platform and
provider) waits `max(jittered backoff, RetryAfter)`. The ladder delay
(`INITIAL_BACKOFF_MS` doubling to `MAX_BACKOFF_MS`) is drawn uniformly between
half and all of its value ("equal jitter"), so senders that failed together —
many workers hitting one number's limit at once — do not retry in lockstep.
Half is kept rather than drawing from zero ("full jitter") so the ladder still
grows and the attempt count needed to span `MAX_RETRY_ELAPSED` stays
predictable (the values files size `MAX_RETRY_ATTEMPTS` against the all-halves
case). A `Retry-After` is a floor and is not jittered — not capped by
`MAX_BACKOFF_MS`, bounded by `MAX_RETRY_ELAPSED` (a Retry-After that would
overrun the budget ends the retries instead), and capped at 5 minutes when
`MAX_RETRY_ELAPSED` is unset. Meta errors never set `RetryAfter`.

**Provider rate limits** are handled only by the 429 retry above; there is no
client-side pacer. A provider 429 without `Retry-After` gets the same ladder as
any retriable error: with the values files' 15s `MAX_BACKOFF_MS` and 120s
budget, a number limited to about one call a second (Turn's default 60/min)
sees each contending worker back off to 7.5–15s between attempts within a few
retries, and a send still refused when the budget ends is `BLOCKED` with 130429,
which dean's blocked sweep retries. A client-side pacer is deliberately not
used: it holds a burrow worker while it sleeps, its limit holds per replica
rather than per number, and it needs a rate kept in step with each provider by
hand.

**Media.** Turn is handle-only by default (`MEDIA_PROVIDERS` `turn.modes =
["handle"]`): `resolveMedia` looks up the handle Turn issued for this asset and
number (`provider = 'turn'`), and a miss is a plain error (→ `ERROR`, dean
retries) while dashboard-server uploads the asset through Turn's `/v1/media`.
A Meta id is never sent to Turn: the lookup is by provider. 360dialog is
link-only by default. See "Media handle layer" below.

## Media handle layer

Feature doc: `documentation/media.md` (§4 the send path, §6 providers). Design:
`planning/media-abstraction.md`, `planning/provider-media.md`.

- `mediaresolve/` is the pure, clock-injected core. `ParseAssetID(url)` extracts
  the asset UUID from a `/a/<uuid>` path, host-independent, and reports `false`
  for any third-party URL. `Decide(now, url, modes, lookup, margin)` returns by
  id (a handle with an id, not expiring within `margin`; NULL `expires_at` is
  not expiring), else by link when `modes.Link`, else a `*MissError` with a
  `MissReason` (`not_library_url`, `lookup_failed`, `no_handle`, `handle_dead`,
  `handle_expiring`).
- `mediaconfig.go`: `MEDIA_PROVIDERS` → `MediaProviders` (provider → `Modes`).
  Unset or a provider left out → defaults (meta handle+link, turn handle,
  360dialog link). `handle_ttl` is accepted and ignored (dashboard-server reads
  it). Unknown provider, key or mode, or empty modes, stop the worker at
  startup, as does a leftover `MEDIA_HANDLE_USE`. Provider names go through
  `ParseProvider` (`tokenstore.go`), tested against
  `testdata/provider/provider-spellings.json`.
- `mediastore.go` (`MediaStore`, `PostgresMediaStore`) is the sole IO: a
  read-only, uncached lookup of `(asset_id, account_id, provider)` in
  `chatroach.media_handle`. The worker never writes media state.
- `Worker.resolveMedia` (`worker.go`) runs once at the top of
  `processSendMessage`, before the platform switch, and sets
  `SendMessageCommand.ResolvedMedia` (`json:"-"`, a derived translation input):
  1. A legacy `media_attachment_id` (Messenger only) wins outright; resolution
     never runs.
  2. A URL: the default is by link. With `WithMedia(store, accounts, providers,
     margin)` wired, it reads the account through `AccountLookup` (the
     `TokenStore`, cached) — a failure is a plain error — then, when the
     provider has the `handle` mode and the URL is ours, looks the handle up for
     that provider and lets `Decide` choose. A store error is a miss: by link
     where the provider allows it, otherwise an error.
  3. A miss on a provider without `link` returns a plain error (not a
     `PlatformError`), logged as `media miss on a handle-only provider` with
     asset, account, provider and reason; it is reported as `STATE_ACTIONS`, so
     the conversation goes to `ERROR` and dean's errored sweep retries it.
  Without `WithMedia` (no database at startup) everything goes by link, which
  fails on a handle-only provider rather than stopping the worker.
- The three translators (`translateMessengerMedia`, `translateWhatsAppMedia`,
  `translateInstagramMedia`) take `resolved *types.MediaSendable` as an added parameter and
  branch on `resolved.Kind` when no legacy attachment id is present. The exported
  `TranslateToMessenger` / `TranslateToWhatsApp` / `TranslateToInstagram` signatures are
  unchanged — only the unexported inner functions gained the parameter, so the ~40 existing
  translator test call sites did not need touching.
- `types.WhatsAppMedia` (`types/whatsapp.go`) gained an `ID` field alongside `Link`, both
  `omitempty`, so exactly one of `{"link": ...}` / `{"id": ...}` is ever sent.
- **Config**: `MEDIA_PROVIDERS` (JSON, one Helm value `mediaProviders` shared with
  dashboard-server) and `MEDIA_HANDLE_MARGIN` (duration, default `1h`). Wired in
  `cmd/message-worker/main.go` via `worker.WithMedia(mediaStore, tokenStore,
  config.MediaProviders, config.MediaHandleMargin)`; a `PostgresMediaStore`
  construction failure at startup logs an error and leaves the worker on
  link-only sends.
- **Metrics**: message-worker has no `promauto`/`client_golang` metrics infrastructure today
  (checked: no import of either anywhere in this module or its siblings). The by-URL health
  signal from §8.5 ("a by-URL send for dashboard-uploaded media is an anomaly and should sit
  near zero") is therefore emitted as a structured log line
  (`slog.Info("media resolved by_url", ...)`, only for providers that use handles)
  rather than a counter. Wiring this into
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
| `NUM_WORKERS` | `10` | Reduced from production default of 100 |

## Logging

Logs go through the shared `github.com/vlab-research/fly/logging` module
(`logging/README.md`; the standard is `planning/logging-normalization.md`
section 3): one JSON object per line on stdout with `ts` (RFC 3339 UTC, ms),
`level`, `service` (`message-worker`) and `msg`. `LOG_LEVEL` (`debug`, `info`,
`warn`, `error`; unset means `info`) sets the level. There is no sampling.

**Nothing a participant typed or that describes them is logged, at any level,
debug included**: no command `value`, message text, request or response body,
phone number, token or provider error text. Lines carry ids, kinds, counts and
codes. `consume.go` and `logfields.go` build them; `logging_test.go` drives a
command holding a phone number and message text through them at debug and
asserts neither appears.

Common fields: `command_id`, `user_id`, `account_id` (the wire field is still
`platform_account_id`), `platform`, `type`, `topic`, `partition`, `offset`,
`duration_ms`, `error_code`, `err`.

| `msg` | Level | Meaning |
|---|---|---|
| `command processed successfully` | info | the one line per sent command: ids, kind, topic/partition/offset, `duration_ms` |
| `command send failed but handled/reported` | warn (error for an `AccountError`) | the provider rejected the send and it was reported to botserver. `error_code` is the provider's code; `err` is `platform API error (status N)`, never the provider's text. Meta `(#551)` lands here |
| `failed to process command` | error | processing failed, offset not committed. `err` is the error text |
| `failed to unmarshal command — skipping` | error | the value is not JSON; topic, partition and offset only |
| `machine_report not delivered` | error | botserver refused the report; `err` carries `Non 200 response from Botserver: N` |
| `machine_report not built` | error | the report could not be marshalled |
| `whatsapp echo not emitted` | warn | the message was sent but the echo was not |
| `media handle lookup failed`, `media miss on a handle-only provider`, `media resolved by_url` | warn, error, info | media layer, with `asset_id`, `provider`, `reason` |
| `chat event envelope incomplete` | error | `tag=CHAT_EVENTS_ENVELOPE_MISSING`, `topic`, `key`, `missing`, `strict` |
| `event delivered` | debug | `event_id`, `event_type`, `partition`, `offset` |
| `messenger send`, `messenger request`, `messenger response`, `messenger api error`, `messenger send ok`, `messenger pass thread control` | debug | the Messenger client's step trace: ids, endpoint, `status`, `request_bytes`/`response_bytes`, `error_code`. These replace the `[MESSENGER-CLIENT]` printf lines |
| startup and shutdown lines (`configuration loaded`, `subscribed to command topic`, ...) | info | config summary, no secrets |

How errors are reduced for a log line (`errAttrs`): a `*PlatformError` becomes
`error_code` plus a constant `err` (its `Message` can hold the provider's body,
so only `Transport` failures, which are network errors, keep their text); an
`AccountError` becomes `provider` and `reason`; a translation error becomes its
sentinel's text; anything else keeps its text. The full text still goes to
botserver in the `machine_report`, which is the contract the state machine
reads.

burrow takes a `*zap.Logger`, so `cmd/message-worker/zapbridge.go` adapts it to
the default slog logger. That is the only remaining use of zap, and goes when
burrow moves to slog.

## Dependencies

- Go 1.21+
- `github.com/google/uuid` v1.6.0 (UUID generation)
- `github.com/vlab-research/fly/logging` (shared slog logger; tagged `logging/vX.Y.Z`, so the Docker build, which has no `go.work`, resolves it from the proxy)
- Standard library (context, net/http, encoding/json, time, errors)

## License

Copyright (c) vlab-research
