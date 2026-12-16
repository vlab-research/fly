# Dashboard Server
Backend service to serve data to dashboard client.

## API Architecture

### Server Overview
- **Framework**: Express.js
- **Port**: 3000
- **API version prefix**: `/api/v1`

### Authentication

Everything under `/api/v1` goes through `middleware/auth.js`, which accepts
three token shapes and stops at the first that accepts the bearer token:

1. **`fly_` opaque API keys** — the researcher API-key path. A
   `fly_<public_id>_<secret>` token is verified against the `api_keys` row its
   public id names: constant-time SHA-256 compare of the secret, then expiry
   and revocation checked against the clock on every request. Scopes come from
   the row and nowhere else.
2. **Auth0 RS256** (`config.JWT`) — the dashboard SPA's token, verified against
   Auth0's JWKS. Unscoped: always full access for the account it names.
3. **HS256 against `AUTH0_DASHBOARD_SECRET`** (`config.SERVER_JWT`) — internal
   service JWTs only (replybot signs `{}`, hermes `{iat, exp}`). No lookup,
   unrestricted. A JWT carrying a `jti`, the token-name claim or the scopes
   claim is a retired researcher key — every `api_token` row is gone
   (migration 46) — and is refused with a message pointing at the Access page
   rather than falling through to the internal branch.

The functional core of the API-key half is `api/auth/auth.core.js` — pure,
clock-injected, no IO. `middleware/auth.js` is the verification shell and
`api/auth/auth.routes.js` the management shell. Schema:
`devops/migrations/46-api-keys.sql`.

#### The API-key model

A key is an opaque token plus an `api_keys` row; the token itself is never
stored. Validity is POSITIVE — a key is live iff its row exists, is unrevoked
and unexpired — so revocation is a row update, not a denylist.

- **Format**: `fly_` + an 8-char base62 public id + `_` + a 43-char base62
  secret (~256 bits). The prefix makes leaked keys greppable; the public id is
  the handle the UI shows and every management route addresses, and it is not
  secret.
- **Storage**: `SHA-256(secret)`. The secret is 256-bit random, so there is
  no offline brute-force to slow down and no slow hash is needed.
- **Lifetime**: 365 days, fixed, at mint and re-armed on rotate. No "never",
  no menu.
- **Scopes**: required at mint — "full access" is the explicit `["*"]`, never
  the absence of a list. They narrow in place via PATCH and never widen;
  there is no generic writer that can touch key rows, which is what closes
  the C1 escalation class.
- **Soft revoke** (`revoked_at`): history survives, and the partial unique
  index frees the name for reuse the moment a key is revoked.
- **Rotate**: a new secret on the same row — public id, name and scopes
  unchanged. No grace period on the old secret.
- **`last_used_at`**: written by the verifier at most once per key per hour,
  fire-and-forget, bounded entirely in SQL.
- **Audit**: every management mutation inserts a `credential_events` row
  (actor: `dashboard` when a browser did it, `api:<public_id>` when a key did).

**Management** — all under `/auth/api-keys`, scoped to the caller's email in
SQL:

| Route | Purpose |
|---|---|
| `GET /auth/api-keys` | list own keys (revoked ones included; the UI filters) |
| `POST /auth/api-keys` `{name, scopes}` | mint; the secret appears once, in the 201 body |
| `PATCH /auth/api-keys/:public_id` `{name?, scopes?}` | rename and/or **narrow only** |
| `POST /auth/api-keys/:public_id/rotate` | new secret, fresh 365 days; the secret appears once |
| `DELETE /auth/api-keys/:public_id` | soft revoke; idempotent |

**Attenuation** — a key may only mint a key no more powerful than itself
(`canGrantScopes`), and minting at all needs `auth:write`, which no preset or
Custom selection in the Access page offers: only a human in the browser or a
deliberate Full-access key can mint.

> **The HS256 signing secret is still shared with replybot and hermes.**
> `AUTH0_DASHBOARD_SECRET` is deployed to all three, so anything holding it can
> mint a token this server treats as an unscoped internal service call.
> Researcher keys left that space with v2; splitting the secret itself is
> Phase 3 of `planning/credentials-and-api-keys.md` — a cross-service
> deploy-coordination problem, not a code change.

#### The 30-second key cache

`middleware/auth.js` holds a process-local TTL cache (`API_KEY_CACHE_TTL_MS`,
30s) of public id → row snapshot, caching **misses as well as hits** so that
replaying random public ids is not one database read per request.

The cache saves the database round trip, never the compare: the secret's hash
is checked on every request, so a rotated or wrong secret is refused the
moment the route that changed it evicts the entry — and within the TTL on
other replicas. Revocation and narrowing evict the same way. Consequences:

- A revoked, rotated or narrowed key takes effect **immediately on the replica
  that served the change** and **within 30 seconds everywhere else**.
- A database error during lookup **fails closed** with `503`, not `401`.

#### Scopes

A scope is `<resource>:<action>`. Actions are `read`, `write` and `*`; `write`
implies `read` on the same resource. The bare scope `*` means everything. The
action a request needs is derived from its method — `GET`/`HEAD`/`OPTIONS` are
`read`, everything else is `write`.

The resource is derived from the **first path segment under `/api/v1`**
(`ROUTE_RESOURCES` in `auth.core.js`):

| Path segment | Resource | Covers |
|---|---|---|
| `/surveys` | `surveys` | survey CRUD/settings, plus `/surveys/:surveyName/states` and `/surveys/:surveyName/health` |
| `/responses` | `responses` | respondent answers — deliberately **not** folded into `surveys`, so a key can read study structure without reading people's answers |
| `/exports` | `exports` | |
| `/media` | `media` | |
| `/credentials`, `/facebook`, `/whatsapp` | `credentials` | all three write the same table |
| `/message-templates` | `templates` | |
| `/tickets` | `tickets` | |
| `/users` | `users` | including `/users/:userId/bails` and `/bail-events` |
| `/platform` | `platform` | |
| `/auth` | `auth` | key management. Never implicitly granted by any other scope |

`/typeform` maps to `surveys` rather than to `credentials`: Typeform is where
survey content is authored, so a survey key must be able to `GET /typeform/form`
to check a `formid` before registering it — the step that catches a bad id before
it becomes a silently broken survey. It reads and spends only the caller's own
`typeform_token`, which stays unreadable through `/credentials`.

### The Typeform token

The dashboard connects Typeform by OAuth with the scopes `accounts:read
forms:read forms:write` (`dashboard-client/src/services/typeform/Oauth-variables.js`).
`forms:write` is what `create_typeform_form` spends.

Fly's Typeform app issues **long-lived tokens** (`expires_in` 315360000, ten
years). Typeform refuses the code exchange with "this kind of access tokens
cannot have refresh tokens" if such an app asks for `offline`, so the scope is
not requested and stored tokens carry no refresh token. The refresh path below
only runs for a token that has one, which happens only if the app is switched to
short-lived tokens and `offline` is added back.

- **Stored as** the `typeform_token` credential: Typeform's token response plus
  `obtained_at`, written by `POST /typeform/auth`.
- **Read through one function**, `survey.service#typeformToken`. When the token
  is within ten minutes of expiry and has a refresh token, it refreshes first and
  stores the new pair (`api/typeform/typeform.core.js` holds the pure expiry
  decisions). Typeform invalidates a refresh token on use, so concurrent refreshes
  are joined per process, and a replica whose refresh is refused re-reads the row
  for the token the winner stored.
- **A 401 or 403 from Typeform** (expired with no refresh token, revoked, or a
  token connected before `forms:write` was asked for) becomes an `expected` error
  telling the researcher to reconnect: MCP tools return it as the tool error,
  `GET /typeform/form` answers `401 typeform_reauthorize`, which sends the
  dashboard back through Typeform's consent screen.
- **Reconnecting** is the Typeform row's Reconnect button on the Access page. It
  always goes through Typeform's consent screen and replaces the stored token.
  Tokens connected before `forms:write` was requested lack it, so those
  researchers must reconnect once.

A segment absent from `ROUTE_RESOURCES` fails closed, so a *scoped* key gets
`403` on it. Unscoped keys, legacy keys, internal JWTs and Auth0 tokens are
unaffected. **Any new top-level route must be added to `ROUTE_RESOURCES` to be
reachable by a scoped key.** The one exception is `/mcp`, which is delegated —
see below.

Unknown scopes are rejected at mint time rather than ignored (`validateScopes`),
because a typo like `surveys:reed` that silently denied everything would be
indistinguishable from a broken key. A `403` response names the required scope
and the scopes the key actually holds.

Scopes live on the `api_keys` row and nowhere else, so narrowing a key
(`PATCH /auth/api-keys/:public_id`) takes effect without reissuing it —
immediately on the serving replica, within the cache TTL elsewhere. The PATCH
refuses any widening, so a key can never grow its own power.

#### `/mcp` and delegated authorization

`/mcp` is a JSON-RPC tunnel: one `POST` reaches every tool and the tool name is
in the **body**, invisible to a path-based map. Giving it an `mcp:*` resource
would have been worse than useless — a `surveys:read` key could not call
`list_surveys` while an `mcp:write` key could call every tool there is.

So `/mcp` is listed in `DELEGATED_RESOURCES` instead. The middleware lets any
authenticated caller through, leaves the caller's scopes on **`req.apiScopes`**, and
`TOOL_SCOPES` in `api/mcp/mcp.tools.js` enforces the real scope per tool. That
table is the only scope check an MCP call gets, and a tool with no entry in it is
denied rather than allowed.

**`/mcp` serves `fly_` API keys only.** `req.apiScopes` is an array only for an
API key; the Auth0 login leaves it unset and an internal service JWT sets it to
`null`. On REST both of those mean unrestricted, and the dashboard and the
internal services depend on that. On `/mcp` they would mean every tool, so
`mcp.routes.js` refuses any request whose `req.apiScopes` is not an array, and
`toolAllowed` treats a missing list as deny as well. No legitimate caller sends
anything but an API key here: the dashboard client never calls `/mcp`, and
neither does any internal service.

The refusal is `403` with a JSON-RPC error, `data: {reason: "api_key_required"}`,
and a message that points at the Access page. It is `403` rather than `401`
because the credential is valid but the wrong kind: MCP clients read a `401` as
"sign in again", and no sign-in yields an API key.

Consequences worth knowing:

- A `surveys:read` key can call `list_surveys` and `get_survey_form` but none
  of the four survey write tools, which need `surveys:write`.
- **`mcp:write` is not a mintable scope** — `mcp` is not a resource, so
  `validateScopes` rejects it.
- A scope refusal comes back as an MCP *tool error* (a normal result with
  `isError`), not a transport `403`, so the model can read why and stop retrying.

### User Scoping and Authorization

All queries filter by `req.user.email` so that users only see their own surveys
and data. This is the primary access-control mechanism, and for survey writes it
is now the *only* one — ownership is enforced inside the SQL statement rather
than by a middleware, so there is no window between the check and the write.

`PUT /surveys/:surveyid/settings` is the worked example. `Survey.update`
(`queries/surveys/survey.queries.js`) turns the settings upsert into an
`INSERT … SELECT` gated on `surveys JOIN users WHERE users.email = $4`: when the
survey is not the caller's, the SELECT yields no row, nothing is written, no
`ON CONFLICT` fires and `undefined` comes back. The controller answers **`404`,
not `403`** — a survey that is not yours and a survey that does not exist give
the same answer, so the response never confirms someone else's survey id. A
`surveyid` that is not a UUID is answered `404` too, ahead of the `::UUID` cast
that would otherwise 500.

> Before VIR-37 this endpoint had no ownership check at all: any authenticated
> caller who knew a survey's UUID could overwrite its timeouts and `off_time`.

Two request-scoped guards remain, both for **path-parameter** routes where the
handler needs the resolved object:

**`validateSurveyNameAccess`** (`api/states/states.controller.js`, exported and
mounted by `api/states/states.routes.js` and `api/health/health.routes.js`) —
loads the caller's surveys, keeps those matching `req.params.surveyName`, and
`403`s if none do. It sets `req.surveyEmail`, `req.surveyName` and
`req.surveyShortcodes` (deduped), which the states and health queries take as a
pre-filter so the lateral version-resolution join does not scan the whole
`states` table.

**`validateUserAccess`** (`api/bails/bails.controller.js`) — the same shape for
`/users/:userId/bails` and `/users/:userId/bail-events`.

> There is no `validateSurveyAccess`. Earlier revisions of this README described
> one; it does not exist anywhere in the code and never did under that name.

### Route Structure

| Route | Purpose |
|-------|---------|
| `/responses` | Survey response data |
| `/surveys` | Survey CRUD and settings |
| `/users` | Account operations |
| `/exports` | Async data export: inserts an `export_status` row the exporter polls (no Kafka) |
| `/typeform` | Typeform integration |
| `/credentials` | Credential management. **Messaging entities dual-write the account registry — see "Credentials and the messaging account registry"** |
| `/facebook` | Facebook integration |
| `/auth` | API key management (`GET/POST /auth/api-keys`, `PATCH /auth/api-keys/:public_id`, `POST .../rotate`, `DELETE .../:public_id`); see "Authentication" |
| `/mcp` | MCP server — `POST` only, Streamable HTTP, thirty-one tools (six survey, five monitoring, three data, four template, two media, seven bail, four account). API keys only; authorization is **delegated** to `TOOL_SCOPES`; see "MCP server" below |
| `/users/:userId/bails` | User-scoped bail-out system management (list, create, get, update, delete, preview); access controlled via `validateUserAccess` middleware. Bail definitions are JSON objects with `type` (default `"conditions"`), a condition tree or user list, execution timing, action, and optional destination form. See `documentation/bail-systems.md` §4–5 for the complete grammar: condition types (form, state, error_code, current_question, elapsed_time, question_response, surveyid), logical operators (and, or, not), and user list structure. |
| `/users/:userId/bail-events` | All bail events for a user. Both bail routes are also the seven bail MCP tools, which resolve the user id from the caller's email instead of taking it in the path. See "Bail systems" below for what this server does and does not decide about a bail |
| `/surveys/:surveyName/states` | Participant state monitoring (summary, list, detail) |
| `/surveys/:surveyName/health` | Survey health findings for the Monitor tab (24h aggregates + declarative ruleset); see `documentation/dashboard-study-health.md` |
| `/platform/notices` | Platform-wide notices proxied from AlertManager (whitelisted alertnames, fail-soft) |
| `/media` | Researcher media library — upload bytes, get back a permanent public URL. Platform-independent: no page selector, no connected-page requirement. See "Media endpoints" below |
| `/message-templates` | Facebook Utility Message templates (CRUD per `(page, name, language)`); see `documentation/utility-messages.md`. Also the four `*_message_template` MCP tools |
| `/tickets` | Support tickets — thin UI proxy over Linear (no local storage); see `documentation/tickets.md` |

### Credentials

`POST /api/v1/credentials` is the **single** credential-create path. Both messaging
connect flows go through it — `dashboard-client` `FacebookPages.js` and
`WhatsAppEmbedded.js` each POST `entity` themselves — so there is no separate
"connect" endpoint distinct from a generic one, which is worth knowing before adding
entity-specific behaviour here. The generic `POST`/`PUT` reject `api_token` and
`whatsapp_registration_pin` (`400 forbidden_entity`): both are written by their
own dedicated routes (`/auth/api-keys`, `/whatsapp/register`), and a generic
writer that could write key-shaped rows would let a key unscope itself.

**Secret redaction is an allowlist** (`CREDENTIAL_REGISTRY` in
`api/credentials/credentials.core.js`): the name — entity and key — is public,
and a `details` field is returned only when the entity's registry entry declares
it public. `secrets` rows, `typeform_token` rows, `api_token` rows and any
entity not registered return no `details` at all, so a new entity type is
invisible to the API surface until it is registered. This holds for every
response, create and update included: secret material crosses the API exactly
once, on the write that stores it. The Reloadly and Secrets edit forms are
replace-style as a consequence — a secret input left blank on `PUT` keeps the
stored value (`mergeSecrets`). Errors are one shape, `{error: {message, code}}`,
and never echo the request body or a driver error. Internal callers (MCP tools,
media reconcile, message-templates service) read the rows directly through the
queries layer, which is not redacted.

Embedded Signup verifies a WhatsApp number but does not register it with the Cloud
API; `POST /whatsapp/register` (MCP `register_whatsapp_number`) does, storing the
number's two-step PIN as a `whatsapp_registration_pin` credential that `GET
/credentials` never returns. See `documentation/agent-api.md` §6.

A `whatsapp_business` row may be reached through a provider instead of Meta
(`details.provider`: `360dialog`, `turn`). `utils/providers` reads that field
and holds `CAPABILITIES`, one entry per provider: which health reader and which
template API it has (or none), whether Fly registers its numbers, and the
operator advice shown when it cannot. Health, registration and template CRUD
look the provider up there instead of branching on its name, so a new provider
is one entry plus its API client; an unknown provider gets no capabilities and
is refused with a clear error, so its key is never sent to Graph. `utils/d360`
is 360dialog's Messaging API client (pure core plus a thin `node-fetch` shell,
base URL from `D360_BASE_URL`); `utils/provider-webhook` is the webhook token
hermes checks on every partner route; `utils/db` holds database error
predicates (`isUniqueViolation`). Media
pre-upload is provider-aware too (`TURN_BASE_URL`, `D360_BASE_URL`,
`MEDIA_PROVIDERS`; see the media section).
`POST /whatsapp/360dialog/connect` connects a number from its 360dialog API key
and sets its webhook to hermes, using `PROVIDER_WEBHOOK_BASE_URL` and
`PROVIDER_WEBHOOK_TOKEN_KEY` (unset → `503`). Behaviour per surface:
`documentation/360dialog-dashboard.md`.

A messaging credential's `key` **is** the platform account id (`facebook_page` →
page id, `whatsapp_business` → phone_number_id), and those ids are globally unique
across messaging entities, so a token can be resolved from an account id alone
without knowing the platform. See `message-worker/tokenstore.go`.

### Bail systems (`/users/:userId/bails`)

**This server is a proxy, not a second opinion.** `utils/bails/bails.util.js`
forwards the body to Exodus and relays what comes back; no bail definition is
validated, rewritten or enriched here. The MCP path adds exactly two checks
(`mcp.core#validateBailDefinition`) and only because they catch values Exodus
stores happily and then silently never runs — a `time_of_day` that is not
`HH:MM`, a timezone IANA does not know. Everything else is Exodus's to judge.

**`enabled` is forwarded on create as well as update.** The create handler used
to destructure it away, and `CreateBailRequest.Enabled` on the Exodus side is a
plain Go `bool`, so an absent field means `false`: a bail asked for enabled
arrived dormant and nothing in either service said so. An *omitted* `enabled` is
still omitted from the JSON rather than sent as `false` — the default belongs to
Exodus, and a client that never mentions the field should not be able to tell
which of the two services chose it.

**A `user_list` entry is `{userid, pageid, shortcode}` and nothing else.** The
messaging platform is resolved by Exodus from the `credentials.entity` behind
the account the `pageid` names, so there is no `platform` field to set anywhere:
the MCP entry schema is `additionalProperties: false` over those three, and
dashboard-client's CSV upload takes three columns. A platform carried alongside
a pageid can only ever agree with the credential or contradict it, and the
contradiction is invisible until a send fails.

**Exodus owns the pageid check and dashboard-server relays it.** At create,
update and preview, Exodus requires every `pageid` to be a `facebook_page` or
`whatsapp_business` credential owned by the caller and otherwise answers
`400 {"error": "invalid_pageids", "message": "no messaging account owned by this
user for pageids: ..."}`. That check is deliberately **not** duplicated here: a
second copy of the ownership rule would have to be kept in step with the
credentials table Exodus already reads, and two copies disagreeing is worse than
one round trip. The relay chain keeps the message intact end to end —
`utils/bails` turns the response body's `message` into an `Error` carrying
`status`, `bails.service` marks any 4xx `expected` (`BailFailure`), the REST
controller answers it as `{error: {message}}` with the same status, and
`runTool` turns an `expected` error into an MCP tool error whose text is that
message and nothing else.

`api/bails/bails.test.js` covers both directions by stubbing `r2` alone, so the
controller, service and util all run against a recorded request: what Exodus
would have received, and what a 400 from it does to each caller.

### MCP server (`api/mcp/`)

A Model Context Protocol server exposing survey creation and versioning to AI
agents. Mounted at **`POST /api/v1/mcp`** — inside the same JWT middleware as
every other route, so an MCP client authenticates with `Authorization: Bearer
<api key>` exactly like a REST client and `req.user.email` is the identity every
tool scopes on. **`/mcp` never verifies a credential itself**: a second way to
say who you are is a second way to get it wrong. What it adds is a restriction
on *which* verified callers it serves, API keys only (see "`/mcp` and delegated
authorization"). Authorization is the delegated-scope arrangement described
under "Authentication". The agent-facing contract — request shapes, arguments, failure
modes — is `documentation/agent-api.md`.

**Stateless Streamable HTTP.** `StreamableHTTPServerTransport` with
`sessionIdGenerator: undefined` (which is what selects stateless mode) and
`enableJsonResponse: true`, one transport and one `Server` per request. Sessions
were rejected because a session id pins a client to the pod that issued it, which
is wrong behind a load balancer with more than one replica; the JSON response
was chosen over SSE because nothing here streams partial results and a
long-lived event stream through a buffering ingress is a hang rather than an
error. `GET` and `DELETE` answer `405` with `Allow: POST` — a stateless server
has nothing to stream unprompted and no session to delete.

The express body parser has already drained the request, so the parsed body is
handed to `transport.handleRequest` explicitly; without that the transport waits
forever on a stream that has already ended.

**Body size.** `upload_media`'s `content_base64` is a string inside the JSON-RPC
message, so the JSON parser's limit is the upload limit. `server.js` mounts
`express.json({ limit: MCP_BODY_LIMIT_BYTES })` on `/api/v1/mcp` ahead of the
global parser (default 100 KB); the constant is derived in `mcp.core.js` from
the media cap (`MAX_UPLOAD_BYTES` × 4/3 plus 1 MB). The dashboard-api ingress
annotation `proxy-body-size: 200m` in `devops/values/*.yaml` is what lets it
through nginx.

**Functional core, imperative shell:**

| File | Role |
|---|---|
| `mcp.core.js` | Pure. The tool definitions (name, description, JSON Schema) as one array per area — `SURVEY_TOOLS`, `MONITORING_TOOLS`, … — concatenated into `TOOLS`; the server instructions; a small JSON Schema validator; and every decision function — `summariseSurveys`, `resolvePreviousVersion`, `buildVersionRequest`, `mergeSettings`, `clampLimit`, `redactCredential`, result shaping. No IO, no clock |
| `mcp.tools.js` | Dispatch. `TOOL_SCOPES` (the per-tool scope check), one thin async handler per tool, and `runTool`, which turns every failure into a tool error rather than letting it escape as a transport error |
| `mcp.service.js` | The shell: Typeform authoring and the `survey_settings` read-modify-write, plus re-exports of every other module's service functions (`api/states/states.service.js`, `api/health/health.service.js`, …) so the dispatcher has one import to stub. **Nothing else is implemented here** — see below |
| `mcp.typeform.js` | `createForm` — the one Typeform write; needs the `forms:write` scope (see "The Typeform token") |
| `mcp.server.js` | Builds one `Server` per request, bound to one email + scope set |
| `mcp.routes.js` | Transport wiring |

The **tool descriptions live in the pure core deliberately**: for an MCP server
the descriptions are not documentation about the product, they *are* the product
surface, so they are data that can be diffed and asserted on. That is also why
the low-level `Server` is used rather than `McpServer` — the high-level helper
would require the schemas as zod, which is code rather than a contract.

**A tool error is a normal result with `isError` set**, never a thrown exception
or an HTTP error: a model can read a tool error and correct itself, whereas a
transport failure is just a dead turn. The service layer throws a failure marked `expected` for anything an agent can act on; everything else is logged
and reported as a generic internal error, because unexpected messages leak
internals.

#### Creating a survey version is one shared function

`api/surveys/survey.service.js#registerSurveyVersion` is the single
implementation, called by both `POST /api/v1/surveys` and the
`create_survey` / `create_survey_version` tools. It lives under `api/surveys/`
rather than `api/mcp/` because it is a survey operation that MCP happens to
call: the dependency runs `mcp -> surveys` and never back.

It knows nothing about `req`/`res`. Callers map its outcome onto their own
protocol — the controller onto status codes, the dispatcher onto tool errors —
and the two kinds of failure are the whole contract: a `SurveyFailure` (marked
`expected`) is the caller's own bad input and its message is safe to return
verbatim; anything else is ours and must never be echoed, because unexpected
messages leak internals.

**That is the rule for every tool.** Each module the MCP reaches has a
`<module>.service.js` of `req`-free functions taking `{email, ...}`, the
controller calls it, and `mcp.service.js` re-exports it:

| Module | Service | Shared with |
|---|---|---|
| `api/states/states.service.js` | `resolveSurvey` (the ownership lookup `validateSurveyNameAccess` now calls), `statesSummary`, `listStates`, `stateDetail` | states routes, `get_states_summary`, `list_states`, `get_participant_state` |
| `api/health/health.service.js` | `healthFindings`, `platformNotices` (fail-soft, never throws) | health and platform routes, `get_survey_health`, `get_platform_notices` |
| `api/exports/exports.service.js` | `startExport`, `listExports` (every link passes `exports.keys.js#withOwnedLink`, pure: a link is served only if its object key is under the caller's own owner prefix, see `documentation/exports-storage.md`) | exports routes, `start_export`, `list_exports` |
| `api/responses/response.service.js` | `getResponses` (a survey with no responses is an empty page, not a `RequestError`) | `GET /responses`, `get_responses` |
| `api/bails/bails.service.js` | `resolveVlabUser` (get-or-create from email, so an agent never sees a user id), `expected`-marked wrappers over `utils/bails` | bails routes, the seven `*_bail*` tools |
| `api/credentials/credential.service.js` | `listMessagingAccounts` (IO only; redaction is `mcp.core#redactCredential`, pure, with a recursive no-secret test) | `list_messaging_accounts` |
| `api/typeform/typeform.service.js` | `listForms` (the token lookup is `survey.service#typeformToken`; a missing credential is `{ok: false, missingCredential: true}`, not an error) | `GET /typeform/form`, `list_typeform_forms` |
| `api/message-templates/message-templates.service.js` | `makeService(deps)` → `createTemplate`, `listTemplates`, `getTemplate`, `deleteTemplate`; failures are `TemplateFailure` with the HTTP status. `makeHandlers(deps)` is the HTTP shell over it; `message-templates.deps.js` builds the real deps once | templates routes, the four `*_message_template` tools |
| `api/media/media.service.js` | `makeService(deps)` → `uploadAsset` (returns the asset and a `fanOut` thunk), `listAssets`, `fanOutHandles`; `fetchSource`, the bounded, SSRF-guarded URL fetch. `media.deps.js` builds the real deps once | media routes, `list_media`, `upload_media` |

Survey-scoped tools take a resolved survey — `{email, surveyName, shortcodes}`
from `resolveSurvey` — rather than a bare name, so the ownership check cannot
be skipped by accident.

Sharing it fixed two bugs that had been live in the REST path:
`translation_conf` now defaults to `{}` (the old controller dereferenced it
before checking it existed, so omitting it was a `TypeError` and a 500), and the
Typeform response is checked for an actual form — a missing form comes back as a
404 *body* rather than a throw, and used to be stored verbatim as the survey's
content, surfacing only later as a broken participant conversation.

### Media

The media feature moved from page-scoped Facebook `attachment_id`s to an
asset/handle model (`planning/media-abstraction.md`; migration
`24-media-assets.sql`).

| File | Role |
|---|---|
| `api/media/media.core.js` | Pure decision layer — validation, hashing, keys, URLs, reconcile planning. No IO |
| `api/media/media.service.js` | The imperative shell: `makeService(deps)` sequences validate → hash → dedupe → put → insert and hands back a `fanOut` thunk; `fetchSource` fetches a public URL under `MAX_UPLOAD_BYTES` with the SSRF guard (`checkSourceUrl`, `isPublicAddress` in the core) |
| `api/media/media.controller.js` | HTTP over the service: status codes, respond-then-fan-out |
| `api/media/media.deps.js` | The real deps (queries, S3 storage, platform upload), built once for routes and MCP |
| `api/media/storage/index.js` | S3 client (`minio`), `{put, get, delete, publicUrl}` |
| `api/media/media.providers.js` | Pure: `parseMediaProviders` (`MEDIA_PROVIDERS`, parsed in `config/index.js`) and `classifyAccount` (does this account get handles, and with which key) |
| `api/media/media.upload-specs.js` | Pure: the upload request per `(platform, provider)` — endpoint, auth, form, id field — and error/token sanitising |
| `api/media/media.platform-upload.js` | The IO: one multipart POST built from the spec, producing a handle |
| `api/media/media.handles.js` | `uploadHandle`: upload then upsert, shared by fan-out and the reconciler so both write the same TTL |
| `api/media/media.reconcile.js` | The reconciler shell around `planReconcile` — reads state, bounds the work, breaks failing accounts, executes, reports; `settingsFrom` builds its policy from `MEDIA_RECONCILE` |
| `api/media/media.account-sync.js` | When a messaging credential is written, queues a one-account reconcile in process (serial, coalesced per account) |
| `scripts/media-reconcile.js` | CronJob entry point (`node scripts/media-reconcile.js [--account <key>]`) |
| `api/media/media.routes.js` | Multer wiring (cap = `MAX_UPLOAD_BYTES` from the core) and the two endpoints |
| `queries/media/media.queries.js` | `media_asset` reads/writes and the `media_handle` upsert |
| `queries/credentials` → `getMessagingAccounts` | The fan-out target set |

#### Media endpoints

| Endpoint | Behaviour |
|---|---|
| `POST /media/upload` | multipart `file`. `201` with the new asset, or **`200` with the existing one** on a dedupe hit |
| `GET /media` | The caller's assets, newest first |

The same two operations are the MCP tools `list_media` and `upload_media`; the
tool takes a `source_url` or `content_base64` instead of multipart and feeds the
bytes into the same `uploadAsset`. See `documentation/agent-api.md` §9
"Messaging asset tools".

The response shape is `{id, filename, mediaType, mimeType, byteSize, created, url}`.
**`url` is the whole product** — it is what a researcher pastes into a survey.
It is derived from the asset id and `MEDIA_PUBLIC_BASE` rather than stored (§5),
so moving the media domain is a helm edit and not a data migration. No platform
identifier and no handle state is ever returned: handle freshness is our problem,
not the author's.

**`DELETE /media/:id` is not offered in v1.** We hold the only copy of every
researcher's file, distributed MinIO does not cover cluster-level disk loss, and
nothing checks whether a live survey references an asset before deletion — so
a delete click is permanent, unrecoverable data loss that silently breaks
respondent flows with zero signal to anyone. See `planning/media-abstraction.md`
§11.6 for the full reasoning. Deletion can be revisited once backup (VIR-24)
exists and reference counting against surveys is implemented. In the interim,
the accidental-confidential-upload case is handled out-of-band.

**`GET /media/pages` was deleted.** Asset creation is platform-independent, so
there is no page for the author to select. An account picker at upload was
considered and rejected in design (§2): it is the prod/staging environment
question moved one screen earlier, the author still lacks the information to
choose correctly since a survey resolves under *any* of its owner's accounts,
and a wrong pick fails **silently** as a URL send that looks fine.

#### The upload pipeline

```
validate -> hash -> dedupe -> put -> insert asset -> respond -> fan out
```

Two things about that order are deliberate.

**`put` before `insert`.** The asset id is generated in the controller rather
than defaulted by the database, because the object key derives from it. That
makes the failure mode the better one: a stored object with no row is
unreachable garbage, while a row with no object is a broken image in a
respondent's chat.

**Fan-out runs after the response is sent and can never fail the upload.** A
handle is always an optimisation, never a requirement, so an upload must succeed
with zero connected accounts, with a dead page token, or with Meta down — and it
does, pinned by test in all three cases. Failures are `Promise.allSettled` +
logged; the reconciler backfills. `uploadMedia` still *returns* a promise that
resolves after fan-out, purely so tests can observe it.

**Dedupe is per researcher, never global** (`UNIQUE (userid, content_hash)`).
The same user re-uploading identical bytes gets the existing asset back with no
second row and no second object; a *different* user uploading the same bytes
gets their own row. Global dedupe would give them one shared row, and the second
researcher's media tab — which filters by `userid` — would not show their own
file. That asymmetry is pinned against a real database.

#### Fan-out writes `account_id = credentials.key`

This is the one seam that matters. `message-worker` looks a handle up by
`(asset_id, account_id)` alone, and `account_id` is `credentials.key` — the page
id or phone number id. **Not** `credentials.entity`, **not**
`details->>'page_id'`. Writing anything else produces handles nothing ever
reads, and the failure is *invisible*, because a lookup miss is the designed URL
fallback rather than an error. Both the unit and the integration suite assert
this against decoy fields planted in `details`.

`platform` is written as the canonical spelling (`messenger`/`whatsapp`, not
`facebook_page`/`whatsapp_business`) and is descriptive only — never a lookup key.

#### Platform pre-upload (`media.platform-upload.js`, `media.upload-specs.js`)

Every `(platform, provider)` pair is one code path: a multipart POST whose
endpoint, auth, form and response field come from `UPLOAD_SPECS`. The table,
and which accounts get handles at all, are in `documentation/media.md` §3. A
pair with no spec is refused; nothing falls back to Graph, which would send a
partner's key to Meta. The key is `details.access_token ?? details.token`
(`utils/providers` `accountKey`), and it is scrubbed from every error message.

The lifetime comes from `handleTtlFor` (`media.core.js`): the provider's
`handle_ttl` from `MEDIA_PROVIDERS`, else `DEFAULT_RECONCILE_POLICY.ttlMs` for
the platform (Messenger **90 days**, WhatsApp 30). `uploadHandle` computes it
once for both the writer and the reconciler's plan, so they cannot drift. An
unknown lifetime is refused; `none` writes a NULL `expires_at`.

A NULL `expires_at` on a pair that has a TTL (rows from before Messenger's TTL
was recorded) is still refreshed by age: `endOfLife` uses `uploaded_at` plus
the TTL. message-worker reads NULL as no expiry.

**Reconcile on connect.** `credentials.controller.js` (create/update) and
`whatsapp.deps.js` (`numberAccounts.create/update`, used by the 360dialog
connect) call `syncAccountMedia` from `media.deps.js`. It skips accounts that
keep no handles (`classifyAccount`), then queues a one-account `reconcile` in
process: one run at a time across the server, coalesced per account key, with
the same bounds as the CronJob (`MEDIA_RECONCILE_*`). Off when
`STORAGE_BACKEND=none` or `MEDIA_ACCOUNT_SYNC=off`.

**Local integration tests.** `npm run test:media` needs CockroachDB on 5433
and an S3 endpoint on 9000. The MinIO images in `docker-compose.yml` now need a
registry login to pull; SeaweedFS (`chrislusf/seaweedfs:4.56 server -s3
-s3.port=9000`, then `PUT /media` to make the bucket) works in their place with
`S3_ACCESS_KEY_ID`/`S3_SECRET_ACCESS_KEY` set to anything.

#### Object storage (`api/media/storage/index.js`)

The S3 API and nothing else (§4.1): no cloud-provider SDK, no provider identity
system, no two-backend abstraction. The client is **`minio` (minio-js)** for the
same reason `media-proxy` uses `minio-go` — it is an S3 client rather than a
vendor SDK, it is a fraction of the dependency weight of `@aws-sdk/client-s3`,
and both sides of the read/write pair then speak the same library's semantics.

**`put` sets `Content-Type` and `Content-Disposition` as object metadata at
PutObject, and that is load-bearing.** media-proxy reads them back off the
object and never sniffs at serve time, which is exactly what keeps the proxy
database-free — it cannot be the thing that breaks when CockroachDB is slow. If
they stop being written, the proxy serves media with no content type, browsers
sniff, and an uploaded payload becomes active content on our own domain. Pinned
by an integration test that `statObject`s a real MinIO.

**`get` exists for exactly one caller: the reconciler.** The upload path already
holds the buffer, `message-worker` never touches storage, and the public read
path is media-proxy — but a refresh re-uploads the *same* bytes to Meta, and we
hold the only copy of them. It is the one reader of object storage inside the
application.

`STORAGE_BACKEND=none` is a dev no-op that discards bytes (matching the
exporter's convention) and warns on every write. Its `get` **throws** rather
than returning an empty buffer: handing the reconciler zero bytes would write a
handle pointing at nothing, which is worse than no handle at all. The reconciler
script refuses to start under `none` for the same reason.

#### Upload size cap

The multer `fileSize` limit is **derived** from `MEDIA_TYPE_LIMITS` — the
largest per-type limit — and never hardcoded. It used to be a flat 25 MB, which
preempted `validateUpload`: a 40 MB video died inside multer with a generic
"file too large" instead of "video is 40.0 MB, maximum is 16.0 MB". Since §11.5's
bargain is that we refuse rather than transcode, the refusal has to name the
actual problem and the actual fix, so multer must be a backstop against
unbounded memory and never the thing that decides eligibility.

#### Local development and tests

`dashboard-server/docker-compose.yml` brings up CockroachDB and MinIO. It
applies `devops/migrations/*.sql` in sorted order — the same production
migration files `facebot/testrunner/stack.ts` uses, rather than a hand-maintained
dev schema, because a migration that does not apply cleanly there has not been
tested. The `media` bucket is created **private**, with no anonymous policy,
mirroring production: MinIO's canned `download` policy grants `s3:ListBucket`
alongside `s3:GetObject`, and `public` grants anonymous writes. Local dev being
more permissive than production is how a bad assumption ships.

```bash
cd dashboard-server
cp .env-dev-example .env      # gitignored; local throwaway credentials
docker compose up -d
npm run test:media            # unit + integration for api/media (both processes)
npm run test:media:upload     # core, controller, reconciler unit, upload integration
npm run test:media:reconcile  # the reconciler shell, in its OWN mocha process
npm test                      # unit only; *.integration.test.js excluded
npm run test:integration      # every integration suite
```

`.env-dev-example` is the template for the local stack. It is deliberately a
**different file** from `.env-example`, which is the template for the production
`dashboard-media` secret and holds only the two scoped S3 keys, left empty — so a
working root credential never sits one copy-paste away from a cluster secret.
See `documentation/secrets.md`.

`*.integration.test.js` is excluded from `npm test` because it needs the stack
up, and failing loudly beats a suite that silently skips the only tests that
touch bytes.

**`test:media` is two mocha processes on purpose, not a glob.** The query layer
is a singleton over one `pg` Pool and `media.integration.test.js` closes that
pool in its `after` hook, so a single process would hand the reconciler suite a
dead connection — which surfaces as a confusing connection error rather than a
test failure. Splitting the run is the cheapest honest fix.

Note that re-running `docker compose up` against an existing volume replays the
migrations, and `04-pointers.sql` is not written idempotently (`ADD COLUMN`
without `IF NOT EXISTS`), so the `migrate` container logs an error and exits
non-zero on a second boot. The schema is already applied at that point, so the
suites run fine; `docker compose down -v` gives a clean apply.

#### Media functional core (`api/media/media.core.js`)

`media.core.js` is the pure decision layer — **no fs, no
network, no database, no `Date.now()`**; anything time-dependent takes `now` as a
parameter, so expiry behaviour is asserted by passing a clock instead of waiting
30 days.

#### Upload Validation and Eligibility (§11.5)

**The dashboard refuses ineligible uploads rather than transcoding or downscaling them.**
Uploads must be both of an allowed MIME type and within the per-type byte limit. Limits
are enforced at the **strictest supported platform's limit**, making eligibility a system-wide
invariant: every asset that exists is guaranteed sendable on every supported platform.
This removes the need for any later per-platform eligibility check.

Limits verified 2026-08-10 against Meta's WhatsApp Cloud API media reference and the
Messenger `saving-assets` page (`planning/media-abstraction.md` §11.5).

| Type | Allowed MIME types | Max size | Rationale |
|---|---|---|---|
| Image | JPEG, PNG (8-bit only) | 5 MB | WhatsApp strictest limit |
| Video | MP4, 3GPP | 16 MB | WhatsApp strictest limit |
| Audio | AAC, MP4, MPEG, AMR, OGG | 16 MB | WhatsApp strictest limit |
| Document | PDF, DOCX, XLSX, PPTX | 100 MB | Meta's list, minus what cannot be identified |

Rejected types (GIF, WebP, WebM, QuickTime, WAV) are not WhatsApp-sendable, so they are
refused with a specific error message naming both the rejected type and the accepted
alternatives for that media class.

**Acceptance is bounded by identification, never by the claimed type or the extension.**
`sniffContentType` returns `application/octet-stream` for anything it cannot positively
name — the same result it returns for an HTML/SVG payload relabelled as an image — and
octet-stream is always refused. That is a deliberate XSS guard (uploaded content is served
back from our own domain), not a gap to "fix" by loosening the check. Widening support
means teaching the sniffer new magic bytes, never accepting unclassified bytes.

Meta lists **eight** document MIME types. Four are accepted, four are not, and each
omission is a decision:

- **PDF** — `%PDF-` magic.
- **DOCX / XLSX / PPTX** — ZIP containers (`PK\x03\x04`). The subtype is read out of the
  package's own `[Content_Types].xml` (inflated from the first ZIP entry) by matching the
  declared `…main+xml` part type, so it is identification rather than a guess. A ZIP that
  does not resolve is reported as `application/zip` — named, so the error can say "ZIP
  archive", but not accepted. Macro-enabled packages (docm/xlsm/pptm) declare a different
  main part, so they fall through to plain ZIP and are refused, which is welcome: they
  carry executable content.
- **DOC / XLS / PPT** — OLE2/CFB compound files (`D0 CF 11 E0 A1 B1 1A E1`). The magic
  names the container, which `.msi` and `.msg` share; telling the three Office types apart
  needs a CFB directory walk down the FAT sector chain, which is out of proportion here.
  Reported as `application/x-ole-storage` and refused with an error naming the format.
- **`text/plain`** — **deliberately not supported.** Text has no magic bytes, so "is this
  text?" cannot be answered; every HTML and SVG payload the octet-stream rejection exists
  to catch is also plain text. Accepting it would mean accepting anything. Pinned by test.

**PNG bit depth is checked; codecs are not.** Meta requires images to be "8-bit, RGB or
RGBA". A 16-bit PNG passes every size and MIME check and is then refused by WhatsApp at
fan-out, leaving an asset that gets no handle and sends by URL forever with nothing
erroring. The depth is one byte at a fixed offset (byte 24 of the IHDR), so it is enforced
and the error names the actual depth. Colour type is **not** enforced — 8-bit greyscale and
palette PNGs are accepted in practice. Video/audio codec constraints (H.264, AAC, OPUS)
need demuxing and are **not** enforced, so the "every asset is sendable everywhere"
invariant holds for size and MIME but not for codecs: the by-URL health signal has a small
non-zero floor rather than being provably zero (§11.5).

#### Core Functions

| Function | Contract |
|---|---|
| `hashContent(buffer)` | sha256 hex. Dedupe **detection** only (`UNIQUE (userid, content_hash)`) — identity is the asset's UUID |
| `storageKeyFor(assetId)` | `a/<uuid>`; throws on anything that is not a UUID, which is what keeps a key inside the prefix |
| `publicUrlFor(base, assetId, filename)` | `<base>/a/<uuid>/<filename>`; the filename segment is cosmetic and percent-encoded |
| `parseAssetId(url)` | uuid or null. **Host-independent** — path shape only |
| `sniffContentType(buffer, claimed)` | Magic-byte detection. A claim can only narrow within the same container, never widen trust; anything unrecognised is `application/octet-stream`. ZIPs are resolved to docx/xlsx/pptx via the package manifest, or reported as plain `application/zip`; OLE2 is named but not resolved |
| `pngBitDepth(buffer)` | The depth byte from a PNG's IHDR, or `null` when there is no readable header. `validateUpload` accepts only 8 |
| `validateUpload(file)` | `{ok:true, filename, mimeType, mediaType, byteSize}` / `{ok:false, error}` — every client-asserted fact is recomputed. Size limits are enforced using the **sniffed** MIME type, never the client's claim |
| `buildAssetRecord(email, hash, meta)` | The write-once `media_asset` row |
| `planReconcile(now, assets, accounts, handles, policy)` | The reconciler's entire decision layer — see below |

Two properties are load-bearing and are pinned by tests:

- **`parseAssetId` is the JS twin of `message-worker/mediaresolve.ParseAssetID`.**
  Both decide the same question on opposite sides of the system, and the test
  tables are deliberately identical. Host-independence is what lets a production
  media URL pasted into a survey run on staging: it parses, misses the local
  lookup, and sends the production URL, which the production proxy serves.
- **Handles are matched on `account_id` alone, never on `(platform, account_id)`.**
  `credentials.entity` says `facebook_page`/`whatsapp_business` while
  `SendMessageCommand` says `messenger`/`whatsapp`, so a two-part key would let
  the writer and reader disagree — and the failure would be invisible, since a
  lookup miss is the designed URL fallback rather than an error. `platform` is
  descriptive only. See the comment in `devops/migrations/24-media-assets.sql`.

#### Reconciliation

`planReconcile` compares desired state (each asset × each of its owner's
messaging accounts) with the handle rows it is given and returns
`{type: 'create'|'refresh'|'prune', assetId, accountId, platform, reason}`
actions. One mechanism covers missing handles, near-expiry handles, accounts
connected after upload, and disconnected accounts. Refresh keys off
`uploaded_at` plus a per-platform TTL — **never off last use** — and applying the plan makes a
re-run return nothing, so it is safe on a tick. Since eligibility is enforced
at upload time, there is no per-platform eligibility check in reconciliation —
every stored asset is sendable everywhere.

**Handle TTLs (`DEFAULT_RECONCILE_POLICY`), verified 2026-08-10 against Meta's docs:**

| Platform | TTL from `uploaded_at` | Source |
|---|---|---|
| Messenger | **90 days** | Meta: "Attachment IDs expire after 90 days" |
| WhatsApp | 30 days | Meta: "Media IDs returned by the API expire after 30 days" |

Handles are refreshed `refreshMarginMs` (3 days) before end of life, so in practice a
Messenger handle is replaced at 87 days and a WhatsApp one at 27.

**Every platform we fan out to must have a finite TTL here.** Messenger was recorded as
never expiring until 2026-08-10. That is a silent-failure bug, not a nit: with no TTL,
`endOfLife` cannot place the handle's death, `planReconcile` never refreshes it by age, and
because a handle is only ever an optimisation, nothing errors when it dies — every send
just falls back to URL, forever, on the platform carrying ~100% of live media traffic
(§11.1). The reconcile tests run against the shipped constants precisely so this cannot
regress unnoticed.

#### The reconciler shell (`media.reconcile.js`, `scripts/media-reconcile.js`)

**Deployment shape (§11.3, decided at stage F): a standalone script sharing
dashboard-server's modules, run as a Kubernetes CronJob out of the dashboard
image** — `devops/vlab/templates/media-reconciler-cronjob.yaml`, hourly, enabled
per environment in `devops/values/{production,staging}.yaml`.

The alternative §11.3 left open was an internal HTTP endpoint that cron would
call. Rejected: it would need its own authentication — one more secret to issue,
rotate and get wrong — for exactly one caller, and it would put a job that
re-uploads hundreds of megabytes on the process serving the researcher UI. The
script gets process isolation, its own resource limits and its own failure
surface, and still reuses the same S3 client, the same `getMessagingAccounts`
lookup and the same `planReconcile`, because it is the same codebase.

```
listAssetOwners -> per owner: accounts + assets + handles
                -> planReconcile (pure)
                -> prioritiseActions (pure)   <- the bound lives here
                -> prune, then upload grouped by asset
                -> summary
```

The CronJob template lives in the **umbrella** chart rather than the `dashboard`
subchart (a versioned OCI artifact) so it can reuse `.Values.dashboard.env` and
`.Values.dashboard.envFrom` verbatim. A second copy of the database host, the S3
endpoint and the bucket is a copy that can silently disagree — and a reconciler
pointed at the wrong bucket does not error, it finds no bytes and every send
quietly falls back to URL.

**The per-run bound, and why there are two of them.** Desired state is
assets × accounts, which grows multiplicatively, and one production user has 29
messaging accounts (§11.1b). Every action is a file upload to Meta of up to
100 MB, so an unbounded pass is not a run, it is an incident: connecting one
account for that user turns their whole library into uploads in a single tick.
Count alone is the wrong unit — 200 actions is a few seconds of thumbnails or
20 GB of documents — so the run is bounded by **`maxActions` (200) and
`maxBytes` (512 MiB)**, whichever binds first. Steady state is far below both.

Ordering is by urgency, and the ordering *is* the anti-starvation design:

| Class | Meaning | Why it sits where it does |
|---|---|---|
| `expiring` | works today, dies soon | the only class where deferring makes something **worse** |
| `dead` | `platform_media_id IS NULL` | already sending by URL |
| `missing` | no handle at all | already sending by URL, and has been since upload |

Within `expiring`, soonest `expires_at` first — **not** oldest `uploaded_at`, or
a WhatsApp handle (30-day TTL) uploaded 28 days ago would sort behind a
Messenger one (90-day TTL) uploaded 60 days ago. Within `missing`, oldest asset
first, so an asset that has never had a handle does not sit behind newer uploads
on every tick. Refreshes cannot starve creates over time because a refreshed
handle is not due again for a full TTL.

**Prunes are never deferred** (one `DELETE`, no bytes, no Meta round trip), and
the byte budget **stops at the first action that does not fit** rather than
skipping it for smaller ones — skipping would reorder by size and starve large
assets permanently. The very first action is always admitted, so one oversized
asset cannot deadlock the queue.

**Whatever is deferred is named in the log, not just counted.** A silent cap
reads as "covered everything" when it did not (§10), so the summary carries the
count, the deferred bytes and up to 20 identified actions.

**Concurrency and races.** `concurrencyPolicy: Forbid` stops overlapping runs,
but the pass is safe without it: every write is
`INSERT … ON CONFLICT (asset_id, account_id) DO UPDATE`, so racing a concurrent
upload-time fan-out costs a wasted upload and nothing else. The one genuine
read-then-write window is the **prune** — it decides an account is disconnected
from a snapshot — so `deleteHandleIfUnchanged` matches on the `uploaded_at` the
snapshot read. If the credential came back and fan-out wrote a fresh handle
underneath, the `DELETE` is a no-op instead of discarding a good handle. Pinned
by test.

**Bytes are fetched once per asset** and reused across that asset's accounts —
one storage read instead of 29 for the widest fan-out. The byte budget is
charged per *upload* (the cost to Meta), not per fetch.

**Failure is never fatal to the run** (§13). A broken owner, an unreadable
object, a dead page token: each is logged, counted in `failed`, and the pass
continues. There is **no error-driven invalidation** (§8.4, settled by §11.2) —
Meta documents no error code for an expired or nonexistent media id, and the
nearest one is an explicit catch-all, so classifying against a guessed taxonomy
would bulk-invalidate good handles and trigger a re-upload storm. Age is the
mechanism; the next tick retries.

**Exit codes are a design decision.** `0` whenever the pass ran, whatever it
found — individual upload failures are expected and every one of those messages
still sends by URL, so exiting non-zero would fire `CronJobRepeatedlyFailing`
for a condition nobody needs to be woken for, and an alert that cries wolf gets
muted. `1` only when the pass could not run at all (no database, malformed
config). The health signal for the handle layer is the by-URL counter (§8.5),
not this exit code.

**Settings** (all optional; defaults in `DEFAULT_RECONCILE_POLICY` and
`DEFAULT_LIMITS`):

| Env var | Default | Notes |
|---|---|---|
| `MEDIA_RECONCILE_REFRESH_MARGIN` | `72h` | **The unit is required.** A bare `72` is refused at startup rather than read as 72 ms, which would silently disable refresh-ahead |
| `MEDIA_RECONCILE_MAX_ACTIONS` | `200` | staging runs `20` — a tighter blast radius where a reconciler bug shows up first |
| `MEDIA_RECONCILE_MAX_BYTES` | `536870912` | staging runs 128 MiB |
| `MEDIA_RECONCILE_PRUNE` | `on` | `off` keeps handles for disconnected accounts; they are never looked up, so this is a debugging affordance |

TTLs are deliberately **not** configurable: 90 days and 30 days are facts about
Meta, not preferences, and a second copy of them in a values file is a copy that
can disagree with the `expires_at` the writer stamped.

**Manual run** (needs the same env as the dashboard):

```bash
cd dashboard-server && node scripts/media-reconcile.js
```

### Database and Query Pattern

- Direct CockroachDB queries via a `pg` connection pool
- All queries are parameterized with email-based filtering
- JOINs through `surveys -> users` for data scoping
- The `states` table links to surveys via the `current_form` column (shortcode string), not a direct foreign key

#### Query Module Pattern

Query modules in `queries/` follow a consistent pattern for binding to the connection pool:

```javascript
// queries/<module>/<module>.queries.js
async function queryFunction(params) {
  const query = `SELECT ... WHERE ... = $1`;
  const { rows } = await this.query(query, [params]);
  return rows;
}

module.exports = {
  name: 'ModuleName',
  queries: pool => ({
    queryFunction: queryFunction.bind(pool),
  }),
};
```

Key aspects:
- Queries are functions bound to the pool via `this.query()`
- All queries use parameterized inputs (`$1`, `$2`, etc.) for SQL injection protection
- Type casting with `::int` for counts ensures proper integer types in results
- Functions return raw query results or structured objects (e.g., `{ items, total }` for pagination)

#### States Endpoints

**`GET /surveys/:surveyName/states`** returns a paginated list of participants in any state, optionally filtered by state, error tag, form, or userid search. The `limit` parameter defaults to **50** and has **no maximum** — the caller can request any number of rows. The response includes a `total` count for pagination. API consumers should clamp the limit to a reasonable value and implement cursor/offset-based paging.

#### States Query Module

The `queries/states/` module provides three functions for querying participant state data: `summary`, `list`, and `detail`. All three are scoped to `(email, surveyName, shortcodes)` and apply the same scoping logic — see the docstring at the top of `queries/states/states.queries.js` for the full explanation.

**Why each query takes both `surveyName` and `shortcodes`**: the `states` table only carries `current_form` (the shortcode), but a single shortcode can belong to multiple `survey_name`s under the same owner with different historical versions. Each query does two things:

1. **Pre-filter on `current_form = ANY(shortcodes)`** — uses the `states (current_state, current_form, ...)` indexes to prune the scan down to candidate rows. Without this the resolution runs against every row in `states`.
2. **Scalar subquery against `surveys`** — for each candidate row, resolves which historical version of the shortcode the user was on (`s.created <= states.form_start_time`, ordered DESC, LIMIT 1) and filters on the resolved `survey_name`. This is the bit that disambiguates between sibling surveys that share a shortcode.

The resolution is written as a scalar subquery rather than `JOIN LATERAL` because CockroachDB's planner rewrites the LATERAL form into a surveys×states cross product. On HPV Nigeria Study (28 versions, 14 shortcodes, ~150k candidate state rows) the LATERAL form took ~46s and the scalar form takes ~5s for the same result.

State rows with NULL `form_start_time` (haven't started a form) are excluded. Killed versions (`off_time` set) are intentionally kept so historical attribution stays correct.

If the resolution rule in formcentral ever changes (shortcode + timestamp → surveyid), update this subquery to match — formcentral is the canonical source.

#### Health API (`api/health/`)

Functional core / imperative shell: `rules.js` (declarative, data-only
ruleset + platform-notice whitelist), `aggregate.js` (pure fold from query
rows to the aggregate bag), `evaluate.js` (pure rule engine),
`notices.js` (pure AlertManager-alert translation). IO lives at the edges:
the `healthSummary` query (in `queries/states/`, reusing the states scoping
SQL with a 24h window) and the AlertManager fetch in the controller.

The error/blocked classification is a shared taxonomy contract with
sql_exporter — see the "Taxonomy contract" section of
`documentation/study-error-alerting.md`. Full feature design:
`documentation/dashboard-study-health.md`.

Env: `ALERTMANAGER_URL` (optional) — base URL for the notices proxy
(in-cluster: `http://alertmanager-operated.monitoring:9093`). Unset →
`/platform/notices` returns `{ notices: [] }` and the feature is cleanly
off. All AlertManager failures are fail-soft (2s timeout, empty notices).

### External Integrations

- **Kafka**: not used by the dashboard for exports since migration 16; export requests are rows in `export_status` that the exporter polls
- **Linear**: Support tickets (`/tickets`) are proxied to Linear's GraphQL API using a service-account API key (`LINEAR_API_KEY`) filing into a single team (`LINEAR_TEAM_ID`). Nothing is stored locally — "my tickets" is scoped by a `vlab-reporter:<email>` sentinel embedded in each issue description. See `documentation/tickets.md`.

## Testing

### Test Setup

Integration tests require a running CockroachDB instance. Tests use the configuration from `DATABASE_CONFIG` in the test environment.

To run tests:
```bash
# Start test database (if using docker-compose)
docker-compose up -d

# Run all tests
npm test

# Run specific test file
npm test -- states.test.js
```

### Test Pattern

API integration tests follow a consistent pattern (see `api/bails/bails.test.js` and `api/states/states.test.js`):

**Setup (before hook):**
1. Create test user with `User.create({ email })`
2. Create test survey(s) with `Survey.create({ ...surveyConfig })`
3. Insert test data into relevant tables via direct SQL
4. Generate auth token with `makeAPIToken({ email })`

**Tests:**
- Test 401 (unauthorized) for endpoints without authentication
- Test 403 (forbidden) for endpoints with wrong user access
- Test happy path scenarios with valid auth and data
- Test filtering, pagination, and edge cases
- Verify response structure and data integrity

**Cleanup (after hook):**
1. Delete test data in reverse order (child tables first)
2. Delete test surveys
3. Delete test user
4. Close database pool with `vlabPool.end()`

### CI/CD

Tests run automatically in GitHub Actions via `.github/workflows/dashboard-test.yml`
on every pull request and push to main (filtered to relevant paths). The workflow:
- Uses Node version from `.nvmrc`
- Starts the test database with `make -C devops test-db`
- Runs lint, unit tests, and integration tests

### States API Tests

The states API tests (`api/states/states.test.js`) verify:

**Summary endpoint (`GET /surveys/:surveyName/states/summary`):**
- Returns aggregated counts grouped by state and form
- Respects user authorization

**List endpoint (`GET /surveys/:surveyName/states`):**
- Returns paginated results with correct structure
- Filters by state, error_tag, and userid search
- Pagination works correctly with limit/offset

**Detail endpoint (`GET /surveys/:surveyName/states/:userid`):**
- Returns full state detail including `state_json`
- Returns 404 for nonexistent userid
- Returns 403 for userid in unauthorized survey

**Test Data Setup:**
- Two surveys with same `survey_name` but different shortcodes
- Multiple state rows with different states (RESPONDING, ERROR, WAIT_EXTERNAL_EVENT, END)
- Includes rows with error_tag, stuck_on_question, and timeout_date for comprehensive testing

## Logging

One JSON object per line on stdout, through `lib/log.js` (pino, version
pinned). Fields: `ts` (ISO, UTC, ms), `level` (`debug|info|warn|error`),
`service: "dashboard"`, `msg`, plus call-site fields. `LOG_LEVEL` gates the
level (default `info`; an unknown value fails at startup).

- **Access line**: `middleware/access-log.js` writes one `msg: "request"` line
  per response with `method`, `path`, `status`, `duration_ms`. The query string,
  headers and bodies are never logged (they can carry tokens and email
  addresses). `/health`, the k8s probe path, is skipped entirely.
- **Errors**: `log.error({ err }, 'constant message')`. `err` is the first line
  of the message; `stack` is the frames as one string. Variable data goes in
  fields (`asset_id`, `tool`, `template`), never in `msg`. Researcher emails are
  not logged; use an id.
- **Provider errors** (Facebook, 360dialog): `log.error(providerErrFields(e), msg)`
  keeps only `provider_code`, `provider_type` and the first message line.
- **Guard**: pino `redact` with `remove: true` drops `md`, `qa`, `state_json`,
  `newState`, `responses`, `text`, `body`, `message` and `payment.details` at
  every depth up to four levels. Request bodies are never passed to a logger.
  Tests: `lib/log.test.js`, `middleware/access-log.test.js`. CI lint:
  `devops/lint-logs.py` (see `documentation/logging.md`).

## Build

The Dockerfile is pinned to **`node:22-bookworm`** and installs deps with
**`npm ci`**. Node version is specified in `.nvmrc` and `package.json`'s
`engines` field.

**Node 22 requirement:** The MCP server (`api/mcp/`) uses
`@modelcontextprotocol/sdk`, which calls `crypto.randomUUID()` via the
Streamable HTTP transport. The global `crypto` object is only available from
Node ≥19, which is why the runtime is pinned to 22. (This version matches
replybot and provides stable LTS support.)

**Build history:** The Dockerfile previously used `node:18-bullseye` before the
MCP server was added (VIR-37). Earlier still, `node:14-stretch` was stuck at
Node ≤14.17 because Debian stretch is EOL, and `require('util/types')` — pulled
in by current `pg` transitives — needs ≥14.18. `npm ci` (as opposed to `npm i`)
has been necessary since Node 14's npm 6 could not parse lockfile-v2; Node 22
ships npm 10, keeping builds deterministic.
