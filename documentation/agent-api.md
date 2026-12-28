# Survey API for agents

A reference for a program — an AI agent, a script, a notebook — that holds a Fly
API token and wants to create and version surveys. It documents the wire
behaviour of the three survey endpoints, the MCP server that fronts the same
operations (§9), and the things that must already exist around them for a
created survey to actually run.

Everything below was read out of the code; the file that establishes each claim
is named next to it. Where a shape could not be determined from code, it is
marked **undetermined** rather than guessed — see "Known gaps" at the end.

## Authentication

Every request carries `Authorization: Bearer <token>` against
`https://<dashboard-server>/api/v1`. The token is an **API key**: an opaque
`fly_…` string minted by the researcher, tied to their account, and usable on
every endpoint in this document and on the MCP endpoint in §9. The mechanism
lives in `dashboard-server/api/auth/auth.core.js`; the implementation detail
is in `dashboard-server/README.md` and only what an API consumer has to act
on is repeated here.

### Getting a key

Keys are created in the dashboard's **Access** page
([fly.vlab.digital](https://fly.vlab.digital)) — there is no API-only path a
fresh agent can bootstrap from, by design: minting needs a human (or a
deliberate Full-access key). Each key gets a **name** (unique among your
active keys) and a **role**:

| Role | What it grants |
|---|---|
| **Full study management** | read+write on everything a study touches — surveys, responses, exports, media, templates, bails, accounts, platform notices. The default for agents. |
| **Read-only** | every read above, no writes |
| **Custom…** | exactly the scopes you pick |
| **Full access** | everything, including creating and revoking keys |

**The token is shown once and never stored**, so there is no endpoint that
reads it back — losing it means minting another. Every key lives **365 days**
from mint; rotating it re-arms the same key for another year. A key minted by
a key (only a Full-access one can) is attributed to that key in the audit log.

### Scopes

`<resource>:<action>`, where the action is `read`, `write` or `*`, plus the bare
scope `*` for everything. `write` implies `read` on the same resource. The
action a request needs comes from its method: `GET`/`HEAD`/`OPTIONS` are `read`,
everything else is `write`.

The resource is the first path segment: `surveys`, `responses`, `exports`,
`media`, `credentials` (which also covers `/facebook` and `/whatsapp`),
`templates` (`/message-templates`), `tickets`, `users`, `platform`, `auth`.
`responses` is deliberately separate from `surveys`, so a key can read study
structure without reading respondents' answers.

Three things will surprise you:

- **`auth` scopes are never granted by a role preset or Custom.** Only the
  badged Full access role includes key management, so an ordinary agent key
  cannot mint or revoke keys — including its own replacement.
- **`/typeform` counts as `surveys`, not as `credentials`.** A `surveys:read`
  key can `GET /api/v1/typeform/form` — the check the runbook in §8 tells you to
  make — because Typeform is where survey content is authored. It spends only
  your own stored `typeform_token`, which stays unreadable through
  `/credentials`.
- **`mcp` is not a scope.** `/mcp` enforces scopes per tool instead, and
  accepts nothing but an API key; see §9.

A refusal is `403` with `{"error": {"message", "required", "scopes"}}` — it names
the scope the request needed and the ones the key holds, so it is worth reading
rather than retrying.

### Revocation

Revoke in the Access page, or:

```
DELETE /api/v1/auth/api-keys/<public_id>
```

The public id is the `fly_…` handle the Access page shows. Scoped to the
owner, so a key can only ever be revoked by its owner. `404` if there is no
such key; revoking an already-revoked key is a `200`, not an error.

Validity is positive — a key is live only while its row is — and there is a
**30-second in-process cache per replica**, so a revoked key can keep working
for up to 30 seconds on replicas other than the one that served the revoke.
Treat revocation as "dead within a minute", not "dead instantly". Rotating a
key (new secret, same name and scopes) kills the old secret on the same
schedule.

---

## 1. The mental model

Three identifiers, and none of them mean what their names suggest.

| Field | What it is | Chosen by |
|---|---|---|
| `survey_name` | A **study**. A folder. The unit a researcher thinks in and the unit the dashboard groups by. Many shortcodes, many versions. | You, free text |
| `shortcode` | A **form within the study**, and the thing a participant types or clicks to enter it. Stable across versions. | You, free text |
| `id` | A **single immutable version** of that form: one UUID per `POST /surveys`. | The database |

A `survey_name` contains many `shortcode`s (`documentation/questions.md`'s
"stitch" moves a conversation from one to another). A `shortcode` accumulates
many `id`s over time. The dashboard's "v1, v2, v3" labels are not stored — the
client sorts a shortcode's rows by `created` and numbers them
(`dashboard-client/src/containers/Surveys/Surveys.js` `sortForms`).

### There is no update endpoint. `POST` is the update.

`dashboard-server/api/surveys/survey.routes.js` exposes exactly three routes —
`POST /`, `GET /`, `PUT /:surveyid/settings`. No `PUT /surveys/:id`, no
`PATCH`, no `DELETE`. The insert is
`INSERT INTO surveys(...) ON CONFLICT(id) DO NOTHING`
(`dashboard-server/queries/surveys/survey.queries.js` `create`), and `id`
defaults to `gen_random_uuid()`, so the conflict clause can never fire. The
table is append-only.

**"Updating a survey" means POSTing the same `survey_name` and `shortcode`
again.** You get a new row, a new `id`, a later `created`, and the previous row
stays exactly where it is. The dashboard does the same thing — its "new version"
link is just the create form pre-filled from an existing row
(`SurveyScreen.js`: `` `/surveys/create?from=${record.id}` ``).

### Version resolution is by timestamp, not by pointer

Nothing marks a row "current". When a participant sends a message, formcentral
resolves which version they are on:

```sql
-- formcentral/db.go, getSurveyByParams
WHERE s.userid = (SELECT userid FROM credentials
                  WHERE key = $1
                    AND entity IN ('facebook_page','whatsapp_business') LIMIT 1)
  AND s.shortcode = $2
  AND created <= $3          -- $3 = the event timestamp
ORDER BY created DESC LIMIT 1
```

Consequences that bite:

- **A new version only applies to conversations that start after it.** A
  participant already mid-form stays on the version whose `created` precedes
  their `form_start_time`. This is deliberate; the same rule is mirrored in
  `dashboard-server/queries/states/states.queries.js` (see its header comment)
  so that monitoring attributes a participant to the version they actually saw.
- **Resolution keys on `(userid, shortcode, created)` — `survey_name` is not in
  it.** If you reuse a shortcode under a second `survey_name` for the same
  owner, you have not created a separate form; you have created a newer version
  of the first one, and every live participant moves to it. The states query
  header calls this out as the reason it has to disambiguate by
  `survey_name` after the fact.
- **`created` is server-assigned** (`new Date()` in the controller) and cannot
  be back- or post-dated through the API.

### Deletion

There is no delete endpoint for surveys. The nearest thing is the kill switch,
`off_time` — see §5.

---

## 2. Content is authored in Typeform, not here

`POST /surveys` does not accept questions. It accepts a **`formid`**, and the
server fetches the content itself
(`dashboard-server/api/surveys/survey.controller.js` `postOne`):

```js
const cred  = await Credential.getOne({ email, entity: 'typeform_token',
                                        key: TypeformUtil.makeKey(email) });
const token = cred.details.access_token;
const form     = await TypeformUtil.TypeformForm(token, formid);      // GET /forms/:id
const messages = await TypeformUtil.TypeformMessages(token, formid);  // GET /forms/:id/messages
```

Both responses are stored **verbatim as strings** in `surveys.form` and
`surveys.messages` (`devops/migrations/01-init.sql`; `form_json` and
`messages_json` are `STORED` computed columns that just cast them to JSON).

So the loop for changing a question is: edit in Typeform → `POST /surveys`
again. The API cannot edit content, and — see §3 — it cannot read it back
either.

**Question semantics ride in the Typeform field *Description*, as YAML.**
Fly parses `properties.description`, and if the parsed object has a `type` key
it *replaces* the Typeform field type with it and merges the rest in as field
metadata (`addCustomType` in `replybot/lib/typewheels/form.js`). That is how
`webview`, `link_tracking`, `moviehouse`, `stitch`, `wait`, `notify` and the
payment types exist at all — none of them are Typeform types.

**Do not restate that vocabulary from this document.** The full catalogue of
field types, their YAML, the interpolation syntax, the seeds convention and the
silent-failure rules (invalid YAML is ignored with no error; quote anything
containing a URL) is `documentation/questions.md`. For creating the Typeform
form itself from a script, `scripts/typeform-create.py` is the stdlib-only CLI —
see `documentation/typeform-create.md`.

---

## 3. `POST /api/v1/surveys`

Creates one new survey version.

### Request

```json
{
  "survey_name": "HPV Nigeria Study",
  "shortcode": "hpvintro",
  "formid": "AbC12345",
  "title": "HPV Intro (Hausa)",
  "metadata": { "wave": "1", "arm": "treatment" },
  "translation_conf": {}
}
```

| Field | Type | Required | Notes |
|---|---|---|---|
| `survey_name` | string | **yes** | Checked in the controller's early guard |
| `shortcode` | string | **yes** | Early guard, then `joi.string().required()` |
| `formid` | string | **yes** | Early guard, then `joi.string().alphanum().required()` — the Typeform form id |
| `title` | string | **effectively yes** | *Not* in the early guard, but `joi.string().required()` in `dashboard-server/utils/surveys/survey.util.js`. Omitting it is a `400` |
| `metadata` | object | **effectively yes** | joi treats it as optional, but the column is `JSONB NOT NULL`; see the note below |
| `translation_conf` | object | **effectively yes** | Dereferenced before it is validated; see the note below |

> **`title`, `metadata` and `translation_conf` are documented as optional
> nowhere and behave as required.** Only `survey_name`, `formid` and `shortcode`
> reach the explicit 400. The other three fail later and less legibly:
> `title` in the joi schema; `translation_conf` because `validateTranslation`
> reads `translation_conf.destination` before checking it exists, so `undefined`
> raises a `TypeError`; `metadata` because an omitted value is bound as SQL
> `NULL` into `metadata JSONB NOT NULL DEFAULT '{}'` and the default does not
> apply to an explicit `NULL`. **Send `{}` for both objects.** (The `metadata`
> case is inferred from `devops/migrations/01-init.sql` plus the parameter
> binding in `survey.queries.js`, not observed at runtime — see "Known gaps".)

### Response — `201`

`RETURNING *` on the `surveys` row, so you get back the whole record: `id`,
`created`, `formid`, `form`, `messages`, `shortcode`, `title`, `form_json`,
`messages_json`, `userid`, `has_followup`, `metadata`, `survey_name`,
`translation_conf`. **`form` and `form_json` are the entire Typeform document**,
so this response is large — often hundreds of kilobytes. Read `id` and discard
the rest.

### Failure modes

| Condition | Status | Body |
|---|---|---|
| `survey_name`, `formid` or `shortcode` missing | `400` | text, literally: `Missing shit!: formid: <formid>, shortcode: <shortcode>` |
| No `users` row for the token's email | `404` | `{"error": "User <email> does not exist!"}` |
| No `typeform_token` credential | `400` | text: `No Typeform account is connected to this Fly account. ...` |
| **Typeform has no such form**, or the token cannot read it | `400` | text: `Typeform has no form with id "<formid>" ...`, quoting Typeform's response |
| Typeform returns something unparseable | `400` | text: `Typeform returned an unreadable form for "<formid>": ...` |
| Typeform request throws (network, auth) | `400` | text: `Could not read Typeform form "<formid>": <message>` |
| formcentral rejects the translation mapping | `400` | text: `translation_conf is not valid: <formcentral's body>` |
| `title` missing, or a joi type violation (`formid` not alphanumeric, `shortcode` not a string) | `400` | text: `Config validation error: ...` |
| `translation_conf` sets **both** `self` and `destination` | `500` | thrown from `SurveyUtil.validateTranslation`, which is not a caller-safe failure and so is not echoed |

`translation_conf` and `metadata` may both be omitted; each defaults to `{}`.

> **A `400` from this endpoint carries a real message.** The create path
> distinguishes failures that are the caller's own — those are returned
> verbatim — from internal ones, which are logged and answered with an empty
> `500` body (`res.status(500).send(err)` serialises an `Error` to `{}`). So a
> `400` tells you what to fix; a `500` means read the server log.

> **Historical note.** Before VIR-37 this endpoint answered a missing
> `typeform_token`, an omitted `translation_conf`, an omitted `metadata` and any
> joi violation with an empty `500`, and — worse — answered a *wrong `formid`*
> with `201`, storing Typeform's 404 error body verbatim as the survey's form so
> that the survey only failed later, at conversation time. Both paths now run
> through one shared implementation, so an id Typeform does not know is a `400`
> at create time. Verifying with `GET /api/v1/typeform/form` first is still the
> cheapest way to be sure you have the form you meant.

---

## 4. `GET /api/v1/surveys`

Every survey version the caller owns — all `survey_name`s, all shortcodes, all
versions, flat, `ORDER BY created DESC`. There is no filtering, no pagination
and no single-survey `GET`.

```json
[
  {
    "created": "2026-08-14T10:22:31.184Z",
    "shortcode": "hpvintro",
    "id": "9a1f0c2e-....",
    "title": "HPV Intro (Hausa)",
    "survey_name": "HPV Nigeria Study",
    "metadata": { "wave": "1" },
    "translation_conf": {},
    "formid": "AbC12345",
    "off_time": null,
    "timeouts": null
  }
]
```

The projection is fixed in `survey.queries.js` `retrieve`: those ten columns,
with `off_time` and `timeouts` LEFT JOINed from `survey_settings`.

**`form` and `messages` are not returned.** There is no endpoint that gives you
back the stored survey content — to see the questions, read the form from
Typeform with `formid`. Group by `shortcode` and sort by `created` to reconstruct
version numbers.

---

## 5. `PUT /api/v1/surveys/:surveyid/settings`

Writes the `survey_settings` row for one **version** (`surveyid` is the `id`
from `POST`, not the shortcode).

### Request

```json
{
  "timeouts": [
    { "name": "reminder", "type": "relative", "value": "2 days" },
    { "name": "wave_2",   "type": "absolute", "value": "2026-09-01 12:00" }
  ],
  "off_time": "2026-09-30T00:00:00.000Z"
}
```

### Response — `200`

The `survey_settings` row: `{ timeouts, off_time, surveyid }`
(`devops/migrations/03-survey-settings.sql` and `05-off-time-in-survey.sql`;
the original `userid`/`shortcode` columns were dropped by 05).

### It is a replace, never a patch

```sql
INSERT INTO survey_settings(surveyid, timeouts, off_time) VALUES($1,$2,$3)
ON CONFLICT(surveyid) DO UPDATE SET timeouts = $2, off_time = $3
```

Both columns are always written. **A PUT carrying only `timeouts` sets
`off_time` to `NULL`, and a PUT carrying only `off_time` wipes the timeouts**
(pinned by `dashboard-server/queries/surveys/survey.test.js`, which asserts
`update.timeouts` is null after an `off_time`-only update). Always send both
fields, reading the current values from `GET /surveys` first.

Settings are **per version**. A new `POST` produces a new `id` with no
settings row at all — its timeouts and kill switch are empty until you PUT
them again. This is the single most common thing to forget when versioning.

### `timeouts`

An array of named durations. Verified against the consumer,
`dean/queries.go` (`Timeouts`), which unrolls it with
`json_array_elements(timeouts)->>'name' | 'type' | 'value'`:

| Key | Values |
|---|---|
| `name` | Free text. The join key — see below |
| `type` | `"relative"` or `"absolute"` |
| `value` | For `relative`, a Postgres interval string: `"20 minutes"`, `"5 hours"`, `"2 days"`. For `absolute`, a timestamp parsed by CockroachDB's `parse_timestamp`, e.g. `"2026-09-01 12:00"` |

`name` is what a Typeform field points at. A field whose Description contains

```yaml
type: wait
wait:
  type: timeout
  value:
    type: relative
    variable: reminder
```

fires when the setting named `reminder` elapses — dean joins
`settings.name = state_json->'wait'->'value'->>'variable'`
(`dean/queries.go`; fixtures in `dean/queries_test.go`). **A `variable` with no
matching setting on that version yields no timeout date and the conversation
waits forever**, because dean's `CASE` returns NULL and the row never satisfies
the window. This is the trap behind "settings do not carry to a new version".

A field can also inline its timeout instead of naming one — see the `wait`
examples in `documentation/questions.md`; then no settings entry is needed.

### `off_time` — the kill switch

A timestamp. `TIMESTAMPTZ` since migration 05; an ISO-8601 string is what the
dashboard sends (`new Date()` serialised by `JSON.stringify`).

Once set, formcentral returns it with the survey, replybot converts it to
`form.offTime` (`replybot/lib/typewheels/ourform.js`), and every inbound message
after that instant is answered with the Typeform custom message
`label.error.mustAccept` instead of the next question
(`replybot/lib/typewheels/machine.js` `_response` → `offResponse` /
`offMessage`). The conversation is not advanced and the participant is not
progressed.

Two honest caveats:

- **It kills a version, not a shortcode.** Killing v3 while v2 exists means
  formcentral still resolves conversations starting before v3's `created` to v2,
  which is alive. To stop a form entirely, kill every live version of that
  shortcode.
- **The dashboard presents this as irreversible** ("once you flip this switch,
  you can never go back") and disables the toggle, but that is UI-only. The API
  will happily write `off_time: null` back. Killed versions are also
  deliberately *kept* in monitoring queries so historical attribution stays
  correct (`states.queries.js` header).

### Ownership

The write is scoped to the caller in SQL: `Survey.update` is an
`INSERT … SELECT` gated on `surveys JOIN users WHERE users.email = $4`, so a
`surveyid` belonging to someone else selects no row, writes nothing, and comes
back **`404 {"error": "No such survey."}`**. A `surveyid` that is not a UUID gets
the same `404`.

It is `404` rather than `403` on purpose — "not yours" and "does not exist" are
deliberately the same answer, so the response never confirms someone else's
survey id. Do not read a `404` here as "the survey was deleted".

> Until VIR-37 this endpoint had **no** ownership check at all: any
> authenticated caller who knew a survey's UUID could overwrite its timeouts and
> `off_time`. Earlier revisions of this document and of
> `dashboard-server/README.md` described a `validateSurveyAccess` middleware
> that does not exist.

---

## 6. Credentials

`GET /api/v1/credentials` returns the caller's credentials, deduped to the
newest row per `(entity, key)`, as `{entity, key, created}` plus whatever
`details` the entity's registry entry declares public
(`dashboard-server/api/credentials/credentials.core.js`). **The name is public;
everything not declared public never leaves the server.** `secrets`,
`typeform_token`, `api_token` and any unregistered entity return no `details`
at all.

`POST /api/v1/credentials` takes `{entity, key, details}` and always inserts —
it never updates. `PUT` updates in place and returns `404` if no `(entity,
key)` row matches. `DELETE` takes `{entity, key}` in the body, removes that one
credential for good and answers `204`, `404` if there is no such row, or `409
in_use` if an ad campaign still references it. It does not check whether
surveys use the credential. All three verbs **reject `api_token` and
`whatsapp_registration_pin`** (`400 forbidden_entity`) — `api_token` rows no
longer exist (v2 keys live in their own `api_keys` table, and the guard stays
so nothing can ever write one again), and the PIN is written only by
`/whatsapp/register`. On `PUT`, a secret field that is absent or empty keeps the stored
value; anything sent overwrites it. Secret material crosses the API exactly
once, on the write that stores it: create and update responses are redacted
like the list. Errors are one shape — `{error: {message, code}}` — and never
echo the request body or a driver error.

Credentials are **append-mostly**: readers everywhere take the newest row per
`(entity, key)`, so re-POSTing an entity is how rotation works.

| `entity` | `key` | `details` | Verified in |
|---|---|---|---|
| `typeform_token` | `<email>:typeform` (`TypeformUtil.makeKey`) | The raw Typeform OAuth token response. Only `details.access_token` is ever read | `api/typeform/typeform.controller.js`, `api/surveys/survey.controller.js` |
| `facebook_page` | the Facebook **page id** | `{ id, name, access_token }` | `dashboard-client/.../FacebookPages.js` |
| `whatsapp_business` | the **phone_number_id** | `{ id, waba_id, access_token }`. `details.display_phone_number` is read by the dashboard if present, so it is written by some path | `dashboard-client/.../WhatsAppEmbedded.js`, `Accounts.js` |
| `reloadly` | your own label, referenced as `payment.key` in a field | `{ id, secret }` | `dashboard-client/.../Reloadly.js`, `dinersclub/reloadly.go` |
| `secrets` | the variable name used in `<< ... >>` templating | `{ value: "<string>" }` | `dashboard-client/.../Secrets.js`, `dinersclub/http_provider.go` |
| `whatsapp_registration_pin` | the **phone_number_id** | `{ pin }`: the six-digit two-step verification PIN `POST /whatsapp/register` created for that number. Never returned: `GET /credentials` leaves this entity out | `api/whatsapp/whatsapp.deps.js` |

`api_token` is gone from this table because it is gone from the database:
every legacy key row was deleted at the v2 cutover and keys now live in
`api_keys`, managed through `/auth/api-keys` and the Access page.

`dingconnect` appears as a payment *provider* but deliberately has **no
credential entity of its own** — it reads `secrets` rows instead
(`dinersclub/dingconnect.go`). Do not invent one.

### The one invariant worth memorising

For `facebook_page` and `whatsapp_business`, **`key` is the platform account
id**, and that equality is load-bearing in at least four places:
`message-worker/tokenstore.go` resolves send tokens by it, `formcentral/db.go`
resolves a survey's owner by it, `dean/queries.go` joins on it, and media
handles are written against it. Writing anything else into `key` breaks survey
resolution — a participant messaging that account will not find any survey.

Messaging credentials also dual-write an account registry; see the "Credentials
and the messaging account registry" section of `dashboard-server/README.md`
before creating one programmatically.

### WhatsApp number health: `GET /api/v1/whatsapp/health`

The live sending health of your WhatsApp numbers, read with each number's
stored `whatsapp_business` credential from the API its provider offers: Meta's
Graph API for Meta-direct numbers, 360dialog's `GET /health_status` for numbers
whose `details.provider` is `360dialog`. Turn has no health API, so a Turn
number comes back with `error` saying so and nothing is called. Needs
`credentials:read` (the `/whatsapp` segment). The credential is used
server-side and never returned.

    GET /api/v1/whatsapp/health                          all your WhatsApp numbers
    GET /api/v1/whatsapp/health?phone_number_id=123,456  only these (repeating the parameter also works)

`200`:

```json
{"numbers": [{
  "phone_number_id": "1203867182815254",
  "provider": "meta",
  "display_phone_number": "+1 541-920-2635",
  "verified_name": "Virtual Lab",
  "quality_rating": "RED",
  "health_status": {"can_send_message": "LIMITED", "entities": [
    {"entity_type": "PHONE_NUMBER", "id": "1203867182815254", "can_send_message": "LIMITED",
     "additional_info": ["Your messaging limit will decrease if your quality rating doesn't improve"]},
    {"entity_type": "WABA", "id": "...", "can_send_message": "AVAILABLE"}]},
  "messaging_limit_tier": null,
  "throughput": {"level": "STANDARD"},
  "name_status": "APPROVED",
  "status": "CONNECTED",
  "unreported_fields": [],
  "hint": null,
  "error": null
}]}
```

- The fields are Meta's phone-number fields of the same names, each `null` when
  Meta leaves it out (`messaging_limit_tier` often is). `health_status` is passed
  through as Meta sends it: per-entity `errors` (`error_code`,
  `error_description`, `possible_solution`) and `additional_info` are the notes
  WhatsApp Manager shows, verbatim. Some entity errors are about unrelated
  features (SIP calling, 138024/138025) and say nothing about messaging.
- A number whose Graph read fails (expired token, permissions) comes back with
  `error: {code, message}` and its other fields `null`; the other numbers are
  still read. A network failure reaching Meta is a `500`.
- A `phone_number_id` that is not one of yours is a `404`
  `{error, known}`, `known` listing your WhatsApp `phone_number_id`s.
- Every call is a live Graph read. `quality_rating` reflects days of blocks and
  reports and a single read can flicker (`UNKNOWN` for a moment): confirm a
  change with a second read before acting on it.
- `hint` is `null` unless an entity carries error `141000`, the number passed OTP
  verification but was never registered with the Cloud API. It then points to
  `POST /whatsapp/register` (for a 360dialog number, to the 360dialog Hub).
- `provider` is `meta`, `360dialog`, `turn` or whatever unknown value the row
  holds. `unreported_fields` names fields that provider does not report, which
  are `null` for that reason: `throughput` for 360dialog, every field for Turn.
  A 360dialog error without a Meta code (`{"error": "<string>"}`) carries the
  HTTP status as its `code`.

The MCP tool is `get_whatsapp_health` (§9, "Account tools").

### Registering a WhatsApp number: `POST /api/v1/whatsapp/register`

Embedded Signup verifies a number (OTP) but does not register it with the Cloud
API. Until it is registered the number stays `status: PENDING`, health shows
`can_send_message: BLOCKED` with error `141000`, and every send and media upload
fails with `(#133010) Account not registered`. This calls Meta's
`POST /{phone_number_id}/register` with the number's stored token. Needs
`credentials:write`.

    POST /api/v1/whatsapp/register   {"phone_number_id": "1368266703029944"}

It reads health first and registers only a number that is not `CONNECTED` or
shows `141000`, so repeating it is safe and spends none of Meta's per-number
registration limit. Registration needs a six-digit two-step verification PIN:
Fly generates one with `crypto.randomInt` the first time, stores it as the
number's `whatsapp_registration_pin` credential, and reuses it after that. The
PIN is never returned or logged. The credential is stored as the number's access
token is, in plain `credentials.details`: Fly has no application-level
encryption for credentials.

The answer is `{registration, registration_error, number}`, `number` being the
health read *after* the attempt, in the `GET /whatsapp/health` shape:

| `registration` | Status | Meaning |
|---|---|---|
| `registered` | `200` | Meta accepted the registration |
| `already_registered` | `200` | `CONNECTED` and no `141000`; nothing was sent to Meta |
| `failed` | `502` | Meta refused; its `{code, message}` is in `registration_error` |
| `health_unreadable` | `502` | the first health read failed (usually the token), so nothing was attempted |

A number that already has a two-step PIN set outside Fly fails with Meta's PIN
mismatch error: turn two-step verification off in WhatsApp Manager and call
this again, and Fly's PIN becomes the number's PIN. A `phone_number_id` that is
not yours is a `404` `{error, known}`, as for health.

A number connected through a provider (360dialog, Turn, or an unknown
`details.provider`) is a `409` `{error}` and nothing is called: the provider
registers its numbers itself, and Fly never sends a provider's key to Meta.

### Connecting a 360dialog number: `POST /api/v1/whatsapp/360dialog/connect`

Browser-only in practice (the dashboard's "WhatsApp through 360dialog" form);
there is no MCP tool, because nothing in MCP writes a credential. Needs
`credentials:write`.

    POST /api/v1/whatsapp/360dialog/connect   {"api_key": "<key from the 360dialog Hub>"}

It reads `GET /health_status?fields=id,platform_type,display_phone_number,verified_name`
with the key, refuses a number not on `CLOUD_API`, writes the caller's
`whatsapp_business` row (`key` = the returned `id`, `details.provider =
"360dialog"`, `details.access_token` = the key), then sets the number's webhook
to hermes with its derived `X-Vlab-Webhook-Token`
(`documentation/360dialog-dashboard.md`). The key is never returned.

| Status | Meaning |
|---|---|
| `201` / `200` | connected (new row / key rotated on your existing 360dialog row); body `{phone_number_id, display_phone_number, verified_name, provider, webhook_url}` |
| `400` | no key, a key 360dialog rejects, or a number not on `CLOUD_API`; nothing written |
| `409` | the number is yours but on Meta or Turn (a provider move is a runbook, not this form), or belongs to another Fly account; nothing written |
| `502` | the row is written but 360dialog refused the webhook (`{error, account}`); submit the key again |
| `503` | the server has no `PROVIDER_WEBHOOK_BASE_URL` / `PROVIDER_WEBHOOK_TOKEN_KEY`; nothing called |

The MCP tool is `register_whatsapp_number` (§9, "Account tools").

---

## 7. `metadata` and `translation_conf`

Both are `JSONB NOT NULL DEFAULT '{}'` on `surveys`
(`devops/migrations/01-init.sql`), and neither has a schema beyond
`joi.object()`.

### `metadata` — open, but conventionally a flat string map

Nothing in the backend reads it. It is returned by `GET /surveys` and that is
its entire consumption path in this repo. Its one real use is in the dashboard,
which **spreads every metadata key onto the survey row and renders each distinct
key as a table column** (`Surveys.js`: `...f.metadata`; `SurveyScreen.js` builds
`metadataFields` from the union of keys). The create UI only lets a researcher
enter flat `key`/`value` string pairs and converts them with
`Object.fromEntries` (`CreateForm.js` `formatData`).

So: **a flat object of string keys to string values.** Nested objects and
arrays will store fine and will render as `[object Object]` in the dashboard.
Typical keys are study dimensions the researcher wants to sort versions by —
wave, arm, language, creative. There is no reserved key and no validation.

`surveys.metadata` is unrelated to `responses.metadata` and `states.md`, which
are different columns on different tables with their own consumers.

### `translation_conf` — two known keys, and only two

Machine-translation of one form's content into another form's structure.
The keys are read by `dashboard-server/utils/surveys/survey.util.js` and by
`formcentral/db.go` `getTranslationForms` / `server.go` `CreateTranslator`:

| Shape | Meaning |
|---|---|
| `{}` | No translation. The normal case |
| `{"self": true}` | The form translates against itself |
| `{"destination": "<survey id UUID>"}` | Translate into the structure of that survey **version id** (not a shortcode, not a survey_name) |

Setting both is a hard error (a 500, per §3 — it is thrown rather than reported). On create, the dashboard validates
the pair by POSTing `{form, ...translation_conf}` to formcentral's
`/translators`, which builds a by-`ref` field mapping between the two forms and
returns `404` if the destination id does not exist or `400` if the mapping
cannot be built; either becomes the dashboard's `400`.

Note the coupling that follows from `destination` being a version id: a
destination survey that later gets a new version does **not** update this
pointer. It keeps pointing at the row you named.

Beyond these keys the column is open, but nothing reads anything else.

---

## 8. End-to-end runbook

Everything that must exist before a survey actually answers a participant, in
order. Steps 1–3 are one-time per researcher; 4–6 are per survey.

1. **Connect Typeform.** A `typeform_token` credential must exist for your
   email under the key `<email>:typeform`. It is created by the OAuth callback
   `POST /api/v1/typeform/auth` with `{code}` in the body, which is a browser
   flow. Check it exists with `GET /api/v1/typeform/form` — a `401` (`No
   Typeform token for this account`) means it does not, and **no agent-only
   path creates it**; a human has to complete the OAuth flow in the dashboard
   once.

2. **Connect a messaging account.** A `facebook_page` or `whatsapp_business`
   credential whose `key` is the page id / phone_number_id. Without one,
   formcentral cannot resolve *any* survey for that account (§6) — the survey
   will exist and be unreachable. These are also browser flows
   (`documentation/whatsapp-onboarding.md`).

3. **Connect payment or secret credentials** only if your form uses them —
   `reloadly` for top-ups, `secrets` for `<< TOKEN >>` templating in generic
   HTTP payments. See the payment sections of `documentation/questions.md`.

4. **Build the Typeform form.** Question types and the YAML that goes in each
   field's Description: `documentation/questions.md`. Scripted creation:
   `scripts/typeform-create.py` (`documentation/typeform-create.md`). Keep the
   form id it returns. Confirm it is visible to your token with
   `GET /api/v1/typeform/form` — this is what protects you from the silent
   bad-`formid` 201 in §3.

5. **`POST /api/v1/surveys`** with `survey_name`, `shortcode`, `formid`,
   `title`, `metadata: {}`, `translation_conf: {}`. Keep the returned `id`.
   Multi-form studies: repeat with the same `survey_name` and a different
   `shortcode` per form, and link them with `stitch` fields
   (`documentation/questions.md`).

6. **`PUT /api/v1/surveys/<id>/settings`** if any field waits on a named
   timeout. Send both `timeouts` and `off_time` (§5). Re-do this after every
   new version — settings do not carry forward.

7. **Launch.** Participants enter by shortcode:
   `m.me/<page>?ref=form.<SHORTCODE>.<key>.<value>...` on Messenger, or the
   prefilled text `form.<SHORTCODE>` — typically
   `wa.me/<number>?text=form.<SHORTCODE>` — on WhatsApp. The trailing
   dot-separated pairs land in the participant's state metadata. Full rules,
   including WhatsApp's encoding hazards, are in
   `documentation/referral-form-resolution.md` and
   `documentation/whatsapp-onboarding.md`.

8. **Iterate.** To change a question: edit in Typeform, then repeat step 5 with
   the same `survey_name` and `shortcode`, then step 6. In-flight participants
   stay on the old version by design (§1).

---

## 9. MCP

`POST /api/v1/mcp` is a Model Context Protocol server over the same operations,
for an agent that speaks MCP rather than HTTP. It is not a different permission
system or a different account: same bearer token, same `req.user.email`, same
rows.

### Connecting

- **Transport**: MCP Streamable HTTP, **stateless**. One `POST` per JSON-RPC
  message, answered as a single `application/json` body — no SSE stream, no
  session id. `GET` and `DELETE` return `405`; a client that insists on opening
  a notification stream will not work.
- **Auth**: `Authorization: Bearer <api key>` on the POST, exactly as in "Authentication".
  There is no MCP-specific handshake, no OAuth flow and no separate credential.
  **Only a `fly_` API key is accepted.** The REST routes also accept the
  dashboard's own login token, but `/mcp` refuses it, and any other credential
  without a scope list, with `403` and a JSON-RPC error:

  ```json
  {"jsonrpc": "2.0", "id": null,
   "error": {"code": -32001,
             "message": "The Fly MCP endpoint accepts API keys only. Create a key on the Access page ...",
             "data": {"reason": "api_key_required"}}}
  ```

  `403`, not `401`, because the token is valid but the wrong kind: MCP clients
  answer a `401` by starting a sign-in flow, and no sign-in produces an API
  key. A `401` from `/mcp` still means what it means everywhere else, a
  missing, unknown, revoked or expired token.
- **Server identity**: `vlab-fly-surveys`, and its `instructions` carry the
  versioning and identifier model from §1 — worth reading, because an agent that
  has not internalised "POST is the update" will create duplicate studies trying
  to edit one.
- **Clients**: Claude custom connectors (claude.ai and Claude Desktop) connect
  with the server URL and the API key sent as a static `Authorization: Bearer`
  header; no local process is needed. Researcher-facing steps for every client
  are at https://vlab.digital/docs/agents/.

Statelessness is why a session id is never issued: the server runs on several
replicas behind a load balancer, and a session would pin a client to one pod.

### Scopes

`/mcp` is exempt from the path-based scope check, because one POST reaches every
tool and the tool name is in the JSON-RPC body where a path-based rule cannot
see it. **The scope is enforced per tool instead** (`TOOL_SCOPES` in
`dashboard-server/api/mcp/mcp.tools.js`):

| Tool | Scope required |
|---|---|
| `list_surveys` | `surveys:read` |
| `get_survey_form` | `surveys:read` |
| `create_typeform_form` | `surveys:write` |
| `create_survey` | `surveys:write` |
| `create_survey_version` | `surveys:write` |
| `update_survey_settings` | `surveys:write` |
| `get_states_summary` | `surveys:read` |
| `list_states` | `surveys:read` |
| `get_participant_state` | `surveys:read` |
| `get_survey_health` | `surveys:read` |
| `get_platform_notices` | `platform:read` |
| `start_export` | `exports:write` |
| `list_exports` | `exports:read` |
| `get_responses` | `responses:read` |
| `list_message_templates` | `templates:read` |
| `get_message_template` | `templates:read` |
| `create_message_template` | `templates:write` |
| `delete_message_template` | `templates:write` |
| `list_media` | `media:read` |
| `upload_media` | `media:write` |
| `list_bails` | `users:read` |
| `get_bail` | `users:read` |
| `create_bail` | `users:write` |
| `update_bail` | `users:write` |
| `delete_bail` | `users:write` |
| `preview_bail` | `users:write` |
| `list_bail_events` | `users:read` |
| `list_messaging_accounts` | `credentials:read` |
| `get_whatsapp_health` | `credentials:read` |
| `register_whatsapp_number` | `credentials:write` |
| `list_typeform_forms` | `surveys:read` |

The rule behind the table: a tool needs exactly the scope the REST route it
wraps would derive (first path segment, `GET` → `read`, else `write`). States
and health live under `/surveys/:name` over REST, so `surveys:read` reaches
participant state there and the tools match; platform notices are `/platform`.
Bails live under `/users/:userId/bails`, so they are `users:*`; `preview_bail`
changes nothing but REST derives it from a `POST`, and parity is what keeps the
table auditable against the router. `list_typeform_forms` is `surveys:read`
because `/typeform` maps to `surveys` (see "Credentials").

**No tool writes a credential or an API key.** There is no `set_secret`, no
`set_reloadly_credential`, no `mint_api_key` and no `revoke_api_key`: key and
credential lifecycle stays in the dashboard, where a human does it. That is a
deliberate exclusion, not a gap — see `planning/mcp-full-coverage-plan.md` §8.

**Support tickets are not tools either.** `/tickets` is a thin proxy over
Linear whose audience is a person asking the Fly team for help; an agent that
hits something it cannot fix should say so to whoever is reading it. §6 of the
plan has the four tools written out if that changes.

So a `surveys:read` key connects fine and can list, and every write tool refuses.
A refusal arrives as an MCP **tool error** — a normal result with `isError: true`
naming the missing scope — not as an HTTP `403`, so read the result rather than
retrying. `create_typeform_form` is `surveys:write` because authoring the
questions is authoring the survey.

Every caller `/mcp` serves holds a scope list, because it serves API keys
only (see "Connecting"). The dispatcher also treats a missing list as deny, so
no path reaches a tool without one.

### Survey tools

Full argument schemas are advertised by `tools/list` and defined in
`dashboard-server/api/mcp/mcp.core.js` (one array per area); what follows is
what they do and where they differ from the REST endpoints above.

**`list_surveys(survey_name?)`** — the same rows as `GET /surveys` (§4) but
nested **study → form → versions** instead of flat, with a computed `version`
number per row and the current version broken out as `current`. `off_time` and
`timeouts` come along, so this is also how you read settings before merging them.
Call it first: `create_survey_version` needs an exact `survey_name`, and
`update_survey_settings` needs a version `id`.

**`get_survey_form({survey_name, shortcode?} | {id})`** — the stored content of
one survey version: the `form` and `messages` columns, parsed from JSON, plus
`version`, `version_count`, `is_latest` and `off_time`. There is **no REST
equivalent**: `GET /surveys` (§4) deliberately leaves both columns out. Given a
`survey_name` it reads the newest version of that form (pass `shortcode` when the
study has more than one); given an `id` from `list_surveys` it reads exactly that
version, which is the one to look at for a participant who started before the
latest version was published. Passing both is refused. It returns Fly's snapshot,
not the live Typeform form, so Typeform edits not yet published with
`create_survey_version` are not in it. The form is the whole Typeform document,
so the result can run to hundreds of kilobytes.

**`create_typeform_form({title, fields, hidden?, thankyou_screens?, workspace_id?})`**
— authors a form in the researcher's own Typeform account and returns a
`formid`. This has **no REST equivalent**; it is the one Typeform write in the
codebase. It registers nothing with Fly — follow it with `create_survey`.

Each field is `{type, ref, title, description?, choices?, properties?,
validations?}`. Two conveniences that are project convention rather than
Typeform behaviour:

- `choices: ["Yes","No"]` appends lettered options to the title and makes the
  actual Typeform choices `A`/`B`, because a participant in a chat window types
  a letter, not a sentence. Maximum 13. Pass `properties.choices` yourself to
  opt out.
- `description` is the Typeform Description box, which is where every rich Fly
  type is authored as YAML (§2). It is the most important argument and the tool's
  own schema describes the vocabulary; `documentation/questions.md` is the full
  catalogue.

A hidden field named `seed_N` is how surveys randomise participants into arms.

**`create_survey({formid, survey_name, shortcode, title, metadata?, translation_conf?})`**
— `POST /surveys` (§3) with the sharp edges filed off: `metadata` and
`translation_conf` genuinely default to `{}` here, and a Typeform id that does
not resolve is refused with a message instead of being stored as the survey's
content (the REST endpoint's silent `201`, §3). It **refuses if `survey_name`
already exists** for you, because a second row under an existing name is a new
version, not a new study.

**`create_survey_version({survey_name, shortcode?, formid?, title?, metadata?, translation_conf?})`**
— the closest thing to an update. Everything but `survey_name` is inherited from
the current version, so "I edited the form in Typeform, publish it" is a
one-argument call. `shortcode` is required only when the study holds more than
one form, and passing a shortcode that does not already exist is **refused** —
a new shortcode is a new form that no participant link points at, not a new
version. The result names the row it replaces and reminds you that settings did
not carry over.

**`update_survey_settings({surveyid, timeouts?, off_time?})`** — `PUT
/surveys/:surveyid/settings` (§5) with one deliberate difference: it **reads
before it writes and merges**, so passing only `timeouts` does not wipe
`off_time`. Pass an explicit `null` to clear a field; `timeouts` still replaces
the whole list rather than appending. `surveyid` is a version `id` from
`list_surveys` and must be yours — otherwise the tool says so by name rather
than returning a bare 404.

### Monitoring tools

The participant-state and health endpoints (`/surveys/:surveyName/states`,
`/surveys/:surveyName/health`, `/platform/notices` — see
`documentation/states-debugging.md` and `documentation/dashboard-study-health.md`)
as tools. All four survey-scoped ones take an exact `survey_name` and go through
the same ownership lookup as the REST middleware (`validateSurveyNameAccess`,
now `api/states/states.service.js#resolveSurvey`); a name that is not yours is
answered with the names that are, exactly as `list_surveys` does. The server
`instructions` say the intended order: summary first, then list, then one
participant.

**`get_states_summary({survey_name})`** — `GET .../states/summary` verbatim:
`{summary: [{current_state, current_form, count}]}`. One row per (state, form);
every participant who has started a form is in exactly one row.

**`list_states({survey_name, state?, error_tag?, form?, search?, limit?, offset?})`**
— `GET .../states` with two differences. `limit` is **clamped to 200** (default
50) where the REST endpoint has no maximum, and the result is the paging shape
`{total, limit, offset, items}` rather than `{states, total}`. `items` are the
REST rows unchanged (`userid`, `pageid`, `current_state`, `current_form`,
`updated`, `error_tag`, `stuck_on_question`, `timeout_date`, `form_start_time`),
newest activity first. `state` is validated against the state machine's values,
`error_tag` is a case-insensitive substring, `search` a `userid` substring.

**`get_participant_state({survey_name, userid})`** — `GET .../states/:userid`
verbatim, including `state_json` (the whole conversation context). A userid
that is not in the survey is a tool error naming it, not an empty result.

**`get_survey_health({survey_name})`** — `GET .../health` verbatim:
`{window_hours: 24, findings, aggregates}`. Findings arrive as resolved
sentences with a `level` of `action` or `note`. An agent calls this once; the
dashboard polls it because a human is watching.

**`get_platform_notices()`** — `GET /platform/notices` verbatim. Not survey
scoped. Never fails: when AlertManager is unreachable or unconfigured the list
is empty, so an empty list is "nothing known", not "all clear".

### Data tools

Exports (`POST /exports`, `GET /exports/status[/survey]` — see
`documentation/exports-storage.md` "Request and status contract") and the paged
response read (§10) as tools. Exports stay **asynchronous**: no tool waits on
the exporter or returns file contents; the server `instructions` say so.

**`start_export({survey_name, export_type, options?})`** — `POST /exports?survey=`
with the type made explicit (`responses` \| `chat_log` \| `full_messages`;
REST infers `responses` when `export_type` is absent) and the `options` keys
**validated per type** against the exporter's own option models, so a
`chat_log` option on a `responses` export is refused rather than silently
dropped. The survey is resolved before the row is inserted, so a name that is
not yours is a message and never a job. Returns `{export_id, survey_name,
export_type, status: "Requested", note}`.

**`list_exports({survey_name?})`** — the status rows, newest first, projected to
`{id, survey_name, export_type, status, export_link, updated, retry_count,
options}`. `status` is one of `Requested`, `Processing`, `Finished`, `Failed`
(the exporter's real values; older docs said `Completed`). `export_link` is
`null` until `Finished`, then the presigned URL, valid for 24 hours. Without
`survey_name` it is every export the caller has requested.

**`get_responses({survey_name, after?, page_size?})`** — `GET /responses` (§10)
with `page_size` **clamped to 500** (default 25) and the page shaped as
`{page_size, next_cursor, items}`: `next_cursor` is the last row's `token`, or
`null` on a short page, so the loop is "call, pass `next_cursor` as `after`,
stop on null". Rows are §10's rows. Needs `responses:read`, which `surveys:*`
does not imply — that separation is deliberate.

### Messaging asset tools

Utility message templates (`/message-templates`, `documentation/utility-messages.md`)
and the media library (`/media`, dashboard-server README "Media") as tools. Both
go through the same service the REST handlers use
(`api/message-templates/message-templates.service.js`,
`api/media/media.service.js`), built on the same injected clients and storage
(`*.deps.js`).

**`list_message_templates({account_id?})`** — `GET /message-templates` verbatim,
as `{count, items}`. PENDING rows are refreshed from Meta during the call, which
is how an agent watches an approval land.

**`get_message_template({id})`** — `GET /message-templates/:id` verbatim; a
PENDING row is refreshed first.

**`create_message_template({account_id, name, language, body, buttons?, examples?})`**
— `POST /message-templates`. Validation is the same `validateCreateInput`; a
Meta refusal (REST `502`) or a duplicate (REST `409`) is a tool error carrying
the same message. The result is the created record plus a `note` saying whether
Meta approved immediately or the status is PENDING.

**`delete_message_template({id})`** — `DELETE /message-templates/:id`. The
description opens with the warning: it deletes **at Meta as well as in Fly** and
cannot be undone. Meta's "template not found" is swallowed, as over REST, so an
orphaned row can be cleaned up.

**`list_media()`** — `GET /media` verbatim, as `{count, items}`; each item's
`url` is the permanent public URL a question references.

**`upload_media({filename, source_url | content_base64, mime_type?})`** —
`POST /media/upload` without multipart. Exactly one source: `source_url`
(preferred; the server fetches it) or `content_base64`. The bytes then take the
REST path unchanged — `validateUpload` sniffs the real type and enforces the
per-type limits, identical bytes return the existing asset with
`deduplicated: true`, and platform pre-uploads run best-effort in the background.
The result is the asset plus a `note`.

Inline uploads ride inside the JSON-RPC body, so the MCP path has its own JSON
parser sized to the media cap plus base64 overhead (`MCP_BODY_LIMIT_BYTES`,
mounted in `server.js` ahead of the global 100 KB parser); the dashboard-api
ingress allows 200 MB. A `content_base64` upload is therefore bounded by the
per-type limits, same as multipart.

The fetch is the one new surface. It is bounded by the largest per-type limit
(100 MB), follows at most three redirects **by hand**, and refuses at every hop
anything that is not public http(s): loopback, `*.svc`, `*.cluster.local`,
`*.internal`, `*.local`, private IP literals, and any hostname that **resolves**
to a private address (`media.core.js#checkSourceUrl`,
`media.service.js#fetchSource`). This server runs inside the cluster, so
without that check a caller could make it fetch AlertManager or the Kubernetes
API. DNS rebinding between the check and the connection is not defended
against.

### Bail tools

Bail systems (`/users/:userId/bails`, `documentation/bail-systems.md`) as tools.
They are the only tools that act on **people rather than configuration**: a bail
pulls live participants out of the conversation they are in and starts them on
another form.

Over REST the dashboard addresses bails by user id, which it gets by calling
`POST /users` on mount. An agent has no such step and never sees an id: every
tool resolves the caller's email through `bails.service.js#resolveVlabUser`
(the same get-or-create) and passes the resolved user down. There is no
`survey_name` argument anywhere in this area — a bail belongs to the researcher
and its conditions name forms by shortcode, so one bail can span several
studies.

**`list_bails()`** — `GET .../bails` as `{count, items}`, with the condition
tree omitted and `type`, `timing` and `destination_form` lifted out of it. Each
item carries the `last_event` summary the dashboard's "Last Execution" column
shows.

**`get_bail({bail_id})`** — the same row with the full `definition`. Read it
before `update_bail`: an update replaces the whole definition.

**`create_bail({name, definition, description?, destination_form?, enabled?})`**
— `POST .../bails`. Created **disabled** unless `enabled: true`, which is what
makes preview-then-enable the normal path. The `definition` schema is written
out in `mcp.core.js` (`BAIL_DEFINITION_SCHEMA`) with the condition grammar in the
property description; the tree itself is recursive and is validated one level
deep here and in full by Exodus, whose rejections are relayed verbatim.

`destination_form` exists twice — a column on the bail row and
`definition.action.destination_form` — and `buildBailRequest` makes them agree,
with whichever was given winning, so an agent that sets only one does not get a
bail that fails validation or displays blank.

**`update_bail({bail_id, ...})`** — `PUT .../bails/:id`, partial except that
`definition` is replaced whole. `enabled` alone is the on/off switch. An update
with no changed field is refused before any IO.

**`delete_bail({bail_id})`** — `DELETE .../bails/:id`. Permanent, and the
description says what it does not undo: participants an enabled bail already
moved stay where it put them.

**`preview_bail({definition})`** — `POST .../bails/preview`. The match `count`,
a sample of up to 25 matched participants, and the generated SQL, which is the
fastest way to see that a condition means something other than intended. The
definition goes through the same `buildBailRequest` as `create_bail`, so
anything that previews cleanly can be created unchanged.

**`list_bail_events({bail_id?, limit?})`** — the audit trail, `bail-events` for
all bails or `.../bails/:id/events` for one. Each event keeps
`users_matched`/`users_bailed` and a sample of 50 moved participant ids with the
true count; the `definition_snapshot` is dropped, because `get_bail` answers
"what does this bail say" better than a copy inside every event. The per-bail
endpoint takes no limit and returns the whole history, so that page is cut
client-side and flagged `truncated`.

One validation is **not** a relay of Exodus. `time_of_day`, `timezone` and
`datetime` are checked for format here (`validateBailDefinition`) because
Exodus validates their presence but not their shape: `"09:00:00"` or
`"US/Eastern"` is stored happily and the bail then silently never runs, with no
error event anywhere (`documentation/bail-systems.md`, "Common Issues"). That
failure is invisible from the outside, so it is refused before the write.

### Account tools

Two lists of identifiers other tools take, and the WhatsApp numbers' health
and registration.

**`list_messaging_accounts()`** — the connected Messenger pages and WhatsApp
business numbers, as `{entity, account_id, name, created}`. `account_id` is what
the message-template tools take. The row's `details` blob holds the access
token and is never returned: `mcp.core.js#redactCredential` copies four fields
by name rather than filtering a copy, and a recursive no-secret test walks the
result at every depth. Connecting an account is a Meta browser flow and cannot
be done from here.

**`get_whatsapp_health({phone_number_ids?})`** — `GET /whatsapp/health` (§6)
as `{count, items}`, one item per number in the REST shape. Omit
`phone_number_ids` for all your WhatsApp numbers; one that is not yours is a
tool error naming the ones that are. The pure shaping is
`api/whatsapp/whatsapp.core.js#shapeNumberHealth`, which names every field it
returns.

**`register_whatsapp_number({phone_number_id})`** — `POST /whatsapp/register`
(§6) as `{registration, number}`. `failed` and `health_unreadable` are tool
errors carrying Meta's reason and the number's health. It stores a PIN, never a
token, which is why it is the one account tool that writes.

**`list_typeform_forms()`** — `GET /typeform/form` shaped down to
`{formid, title, last_updated_at}` per form, which is what `create_survey`
needs. No stored Typeform credential is a tool error telling the agent to
connect one in the dashboard, matching the REST `401`.

### Failure

Every failure is a tool error (`isError: true`) with a sentence a model can act
on, never a thrown exception or a transport error, because a dead turn teaches
an agent nothing. Argument validation runs against the same JSON Schema that was
advertised in `tools/list`, so a schema violation is reported per field. The one
opaque case is an unexpected internal error, which is logged server-side and
reported generically.

---

## 10. Reading response data: `GET /api/v1/responses`

For agents that need to inspect individual responses (as opposed to bulk export), this endpoint provides cursor-paginated access to answers from a specific survey.

### Request

```
GET /api/v1/responses?survey=<name>&after=<token>&pageSize=<n>
```

| Parameter | Required | Default | Notes |
|-----------|----------|---------|-------|
| `survey` | **yes** | — | Survey name; must be one the caller owns |
| `after` | no | null | Opaque cursor token from the previous response's `responses[n].token` field. Omit to start from the beginning. |
| `pageSize` | no | 25 | Number of responses per page. Has no maximum in the API, but agents should clamp to a reasonable value (e.g. 500). |

### Response — `200`

```json
{
  "responses": [
    {
      "parent_surveyid": "550e8400-...",
      "parent_shortcode": "hpvintro",
      "surveyid": "550e8401-...",
      "flowid": "flow-123",
      "userid": "participant-abc",
      "question_ref": "consent_q1",
      "response": "Yes",
      "timestamp": "2026-08-14T12:30:45.123Z",
      "token": "eyJ0eXAiOi..."
    },
    ...
  ]
}
```

Each response object includes a **`token`** field — an opaque string that encodes the position in the stream.
Pass this token as the `after` parameter in the next request to fetch the next page. The token is valid
indefinitely, so a consumer can store it and resume paging later.

**Ordering:** Results are ordered by `(timestamp, userid, question_ref)` and pagination is keyed off these
three fields. Responses are therefore sorted by submission time, with ties broken by participant id and question.

**Scoping:** All responses are scoped to the caller's email; the caller can only read responses from surveys they own.

**Empty surveys:** a survey with no responses yet answers `200 {"responses": []}`.
(Before the MCP data tools this was a `500`, from a `RequestError` the query
raised for the CSV download; `api/responses/response.service.js#getResponses`
now maps it to an empty page for both REST and MCP.)

The MCP tool `get_responses` (§9 "Data tools") is this endpoint with a 500-row
cap and an explicit `next_cursor`.

---

## 11. Known gaps

Marked here rather than guessed at.

- **Internal service JWTs share one signing secret**
  (`AUTH0_DASHBOARD_SECRET`, also deployed to replybot and hermes). This is why
  the verifier cannot require `exp` of HS256 tokens and why an absent scopes
  claim has to mean unrestricted. Researcher keys left that space in the v2
  cutover; splitting the secret for the internal services remains — see
  `dashboard-server/README.md`.
- **`whatsapp_business.details.display_phone_number`** is read by
  `Accounts.js` but is not written by the embedded-signup path in
  `WhatsAppEmbedded.js`. Some other path writes it; that path was not
  identified. Treat the field as optional.
- **`metadata` beyond "flat string map"** — there is no schema, no validator and
  no backend reader, so any claim stronger than "the dashboard renders keys as
  columns" would be invention. Nested values are permitted by the column and
  unsupported by the only consumer.
- **`translation_conf` beyond `self` / `destination`** — no other key is read
  anywhere in this repo. Whether unknown keys are used operationally is
  undetermined.
- **`timeouts[].value` for `absolute`** is passed to CockroachDB's
  `parse_timestamp`; the exact set of accepted formats is that function's, not
  ours. `"2026-09-01 12:00"` is verified by `dean/queries_test.go`; other
  formats are undetermined.
- **The 500-with-empty-body behaviour** means an agent cannot distinguish the
  no-Typeform-token case from the missing-`title` case from the response alone.
  There is no error-code vocabulary on these endpoints; the controller carries a
  `TODO: create unified error handler` to that effect.
