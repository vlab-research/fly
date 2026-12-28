# Credentials & API keys: end state and migration plan

Status: **IN PROGRESS — Phase 1 built on this branch, not yet deployed.**
Phase 0 and Phase 1 both live on `feature/credentials-phase0` (worktree
`../fly-credentials-phase0`): what landed is recorded in §3 Phase 0 and in
§3 Phase 1's build record — migration 46, the three-shape verifier, the
`/auth/api-keys` routes with audit events, the Access page (Option C) and
the docs passes, in-repo and external. The remaining Phase 1 work is
deploy-sequenced: the pre-deploy announcement (§3 Phase 1's cutover
paragraph), the production migration run, and the release itself.

**Next agent's reading, in order:** this status header → §3 Phase 1's build
record (what landed, and the deltas and decisions a continuing agent needs)
→ `planning/api-key-ui-designs.md` §7 (every open question is now decided).
Continue in this worktree/branch.

This document
replaces the earlier draft of this plan wholesale — same verified audit facts,
a different architecture arrived at by designing the destination first.
Audited against `origin/main` @ `9fc6a9a9` (2026-12-06). Covers the
dashboard's "Connected Accounts" surface, every route that reads or writes
`chatroach.credentials`, and the API-key auth path. Infrastructure secrets
(`.env` files → k8s Secrets) are governed by `documentation/secrets.md` and
are out of scope.

## TL;DR

The current system conflates two different things in one table: credentials
that grant access **into** Fly (API keys) and credentials that grant access
**out of** Fly (third-party tokens and secrets). They have different
lifecycles, different readers, and different security properties, and the
conflation is what makes the current surface both leaky and illegible.

The end state is **two tables**:

- **`api_keys`** (new) — access into Fly. GitHub/Stripe-style opaque
  `fly_…` tokens, stored as SHA-256, scopes and expiry required at mint,
  last-used, rotate, soft revoke. Researcher keys come off the shared HS256
  secret entirely.
- **`credentials`** (existing, shape and semantics untouched) — access out
  of Fly. Two tiers: known entities, and the deliberately loose `secrets`
  entity. Behind one redaction rule: **the name is public; everything not
  declared public is never returned.**

The worker services that read `credentials` directly (message-worker,
dinersclub, exodus, dean, formcentral, sql-exporter, one devops script) are
**untouched**. All of the work is the management plane: dashboard-server's
API surface and one "Access" page in the client.

Migration: **Phase 0** (**DONE**) hotfixes the two exploitable bugs on
today's surface (no migration, no cross-service impact). **Phase 1** ships
v2 API keys and deletes legacy `api_token` keys outright — a clean break, no
compatibility surface; users recreate their keys. **Phase 2** ships the
credentials management plane (timestamps, hints, replace-secret, delete).
**Phase 3** splits the shared HS256 secret. **Phase 4** holds the deliberate
maybes.

---

## 1. The end state

### 1.1 Two tables

| | `api_keys` (new) | `credentials` (existing) |
|---|---|---|
| Grants access | **into** Fly — the bearer token is the credential | **out of** Fly — to Meta, Typeform, Reloadly, payment providers |
| Who consumes it | dashboard-server middleware, every request | worker services, reading the table directly by `(userid, entity, key)` |
| Stored form | `SHA-256(secret)` only; the token exists once, at mint | plaintext `details`, as today |
| Schema | strict | **loose forever** — two tiers (§1.2) |
| Change in this plan | created | **none to its shape or semantics** |

### 1.2 The credentials table: two tiers, one redaction rule

The loose `secrets` entity is a feature, not a debt: researchers can store
any named value (payment credentials, plugin variables) and reference it
from surveys; dinersclub resolves it by `(userid, key)` at payout time. It
must stay loose. The safety comes from the contract, not from a schema:

> **The name is public. Everything else is secret unless the entity's
> registry entry says otherwise. For `secrets` and any unknown entity,
> `details` is never returned at all.**

Two tiers:

- **Known entities** — used one way, so they declare their public and secret
  fields in a small registry:

```js
const CREDENTIAL_REGISTRY = {
  facebook_page:     { public: ['id', 'name'],                                    secret: ['access_token', 'token'] },
  whatsapp_business: { public: ['id', 'waba_id', 'display_phone_number',
                                'verified_name', 'provider'],                    secret: ['access_token', 'token'] },
  typeform_token:    { public: [],                                                secret: ['*'] },  // whole OAuth response
  reloadly:          { public: ['id'],                                            secret: ['secret'] },
  // `secrets` and any entity not listed: details never returned.
  // `api_token` and `whatsapp_registration_pin`: unreachable from the generic routes.
};
```

- **The `secrets` entity and anything unknown** — loose by construction, and
  safe by the same one rule: no schema, no validation beyond a non-empty
  value, and `details` never leaves the server. A new entity type that
  appears tomorrow is invisible to the API surface until someone registers
  it — fail closed without freezing flexibility.

Storage shape never changes. Only what dashboard-server lets **in** (write
validation) and **out** (reads) changes.

### 1.3 Two planes: usage vs. management

| Plane | Who | Changes in this plan |
|---|---|---|
| **Usage** — how credentials get spent | message-worker (`tokenstore.go`), dinersclub, exodus, dean, formcentral, sql-exporter, `devops/associate-whatsapp-number.sh` | **None.** Same table, same rows, same reads. No cross-service coordination, no deploy sequencing. |
| **Management** — how credentials are created, seen, changed, removed | dashboard-server API + dashboard UI | **All of it.** Typed writes, allowlist reads, timestamps, hints, delete, dependency checks, audit events. |

This boundary is the reason the plan is cheap. `last_used_at` exists only
for `api_keys` (the middleware sees every use); learning it for connections
would mean instrumenting the usage plane, which this plan forbids.

### 1.4 API keys v2

- **Format**: `fly_<8-char public id>_<32 bytes random, base62>`. The prefix
  makes leaked keys greppable (and registrable with GitHub secret scanning
  later); the public id is the handle the UI shows (`fly_k7Q2mX9a…`) and
  that revoke/rotate address. It is not secret.
- **Storage**: `SHA-256(secret)` — sufficient for 256-bit random input, no
  slow hash needed. Lookup by public id, compare in constant time.
- **No email or PII in the token. Not signed with anything** — the shared
  HS256 secret stops being a researcher-key concern the day this ships.
- **Scopes required at mint.** "Full access" is an explicit, badged choice,
  not the absence of one. Attenuation (`canGrantScopes`) unchanged.
- **Expiry is fixed at 365 days** — one lifetime for every key, no select at
  mint, no "never" (§4, decided 2026-12-06). Long enough that a year-long
  study never rotates mid-flight; short enough that a leaked key is dead
  within a year by construction.
- **Rotate**: a new secret on the same row — name, scopes, and `public_id`
  unchanged. No grace period; anyone needing overlap mints a second key and
  revokes the first once its users have moved.
- **Scopes narrow in place, never widen** — there is no generic writer that
  can touch key rows, so the C1 escalation class is closed by construction.
- **Soft revoke** (`revoked_at`) keeps history and frees the name for reuse.
- **`last_used_at`** written at most once per hour per key, fire-and-forget,
  on the verifier's cache miss — not a write per request.
- **No `auth:*` MCP tools.** Agents *use* keys; they never mint, list, or
  revoke them. This is least surface, **not** a security boundary — against
  an agent driving a browser it is unenforceable, and the real boundary is
  that minting needs a key holding `auth:write`, which only a human grants
  in the Phase 1 UI (§4.3).

### 1.5 The Access page

One page, two sections, same visual language, replacing "Connected
Accounts". Every row answers: *what is this, what can it do, when was it
born, when did it last act, when does it die.*

**API keys** — a table:

| Name | Key | Scopes | Created | Last used | Expires | |
|---|---|---|---|---|---|---|
| hpv-agent | `fly_k7Q2mX9a…` | surveys:write | 2026-11-02 | 3 h ago | in 61 d | Rotate · Revoke |

- Sorted with problems first: full-access, expiring < 14 d, unused > 30 d.
  Badges for each.
- **Create** modal: name, scope presets ("Agent — surveys", "Read-only",
  "Custom…", "Full access — not recommended"). Expiry is not a choice: the
  modal states "expires in 365 days".
- **Reveal** modal: monospace key, Copy button, "This is the only time
  you'll see it". No `alert()`s. No acknowledgement checkbox — a lost key is
  cheap to recover (rotate or revoke-and-recreate), so gating Done adds
  friction, not safety.
- Revoke confirms and says "stops working within a minute".

**Connected services** — one row per credential: type, label, account id,
`••••a1b2` (last 4 — not first 4: third-party tokens have constant
prefixes, e.g. every Meta token starts `EAA`), connected date, last updated,
actions **Replace secret · Edit · Disconnect**. Typeform appears here (it
currently doesn't). Secret inputs are always empty; the form says "leave
blank to keep the current secret".

### 1.6 Invariants (the security part — each testable)

1. Secret material crosses the management API **exactly once**, on the write
   that stores it.
2. All reads are **allowlists**. Unknown types are invisible, not exposed.
3. Power is explicit — absent never means full; full is badged.
4. Every mutation emits an **audit event** (actor: `dashboard` |
   `api:<public_id>` | `oauth:<provider>`).
5. Revocation has a stated bound ("dead within 30 s on every replica,
   immediately on the serving one") and the UI says it.
6. Tokens carry no PII; leaked keys are greppable by the `fly_` prefix.
7. Lists are bounded; errors are one shape (`{error: {message, code}}`);
   nothing ever echoes the request body or a driver error.

---

## 2. Where we are (verified against `origin/main`)

All of this lives in one table, `credentials(userid, entity, key, created,
details JSONB)`, unique `(userid, entity, key)` in production (only the
test database also has the global `UNIQUE(entity, key)` — commit `ae9b710f`).

| Entity | Holds | Returned to browser by `GET /credentials`? | Update | Delete | In UI |
|---|---|---|---|---|---|
| `api_token` | name, jti, scopes, issued/expiry (token itself not stored) | metadata only | none — the "(update)" link dead-ends | `DELETE /auth/api-token?name=` — API only | name only |
| `facebook_page` | page id, name, **page access_token** | redacted (denylist) | `PUT /credentials` | **none** | page name |
| `whatsapp_business` | phone_number_id, waba_id, display number, **access_token** | redacted (denylist) | PUT / reconnect | **none** | display number |
| `reloadly` | client id, **client secret** | **plaintext**, prefilled into the edit form | PUT | **none** | name |
| `secrets` | one **value**, loose | **plaintext**, prefilled into the edit form | PUT | **none** | name |
| `typeform_token` | **access_token, refresh_token** | **plaintext** (and in the authorize response) | none | **none** | **not shown at all** |
| `whatsapp_registration_pin` | 6-digit PIN | excluded from `get` | write-once | none | no |

Redaction today is `credentials.core.js#withoutSecrets` — a **denylist** of
secret fields covering only `facebook_page` and `whatsapp_business`.

### Findings

Severity is for this system as deployed.

- **C1 (critical) — scope self-escalation.** `PUT /credentials` rewrites any
  of the caller's rows, `api_token` rows included, and the verifier lets the
  row's `scopes` override the token's claims. A key scoped to
  `credentials:write` can set its own row to `scopes: ["*"]` and is
  unrestricted ~30 s later. `POST /credentials` also accepts `api_token` and
  the write-once PIN entity. Attenuation is bypassed entirely.
- **C2 (critical) — plaintext secrets to the browser.** Everything outside
  the two denylisted entities is returned whole: `reloadly.secret`, every
  `secrets.value`, Typeform access + refresh tokens — to the UI *and* to any
  key holding `credentials:read`.
- **H1 — every UI-minted key is unscoped.** `ApiKeys.js` sends only `{name}`;
  no scopes ⇒ unrestricted, including `auth:write` — a leaked UI key can
  mint new keys and outlive its own revocation.
- **H2 — legacy keys are unmanageable.** No list endpoint, no revoke in the
  UI; pre-VIR-37 keys never expire and can't be scoped.
- **H3 — researcher keys share the HS256 secret with replybot/hermes.**
  Anything holding `AUTH0_DASHBOARD_SECRET` can mint an unscoped token.
- **M1 — `created` is overwritten on every update** (`update` sets
  `created = CURRENT_TIMESTAMP`); no `updated_at`, no `last_used_at`.
- **M2 — no delete/disconnect for anything.** Stale pages, test numbers,
  old Reloadly keys and Generic Secrets accumulate forever.
- **M3 — error responses leak.** The 404 echoes `JSON.stringify(req.body)`
  (the secret just sent); create returns raw Postgres errors whose `detail`
  confirms another account owns a given page/number.
- **M4 — edit forms prefill the stored secret** into an `Input.Password`.
- **M5 — the Facebook user token passes through the browser**, and
  `FacebookPages.js` `console.log`s page access tokens.
- **L1** Reloadly/Secrets saves ignore the response — failure navigates back
  as success. **L2** the reveal screen has no copy/acknowledgement and the
  JWT payload exposes the owner's email. **L3** both docs claim global key
  name uniqueness; production is per-user. **L4** the 30 s revocation window
  is undocumented in the UI.

Cube.js analytics (`/cubejs-api`) was removed in PR #274 — its old
"unscoped analytics" hole no longer exists and is not addressed here.

---

## 3. The migration

Each phase ships on its own and leaves the system working. Migration files
below use `NN` placeholders; the next free number is 46, and each needs the
service-user grants of the migration 39–41 pattern.

### Phase 0 — hotfixes on today's surface — SHIPPED

dashboard-server + dashboard-client only. No migration, no cross-service
impact, no new tables. Closes C1, C2, M3, M4, M5(part), L1, and the doc
errors.

1. Generic `POST/PUT /credentials` reject `api_token` and
   `whatsapp_registration_pin` (C1). Test: a `credentials:write` key's PUT
   on its own row is `400` and its scopes are unchanged.
2. Flip `withoutSecrets` to the **registry allowlist** of §1.2 — known types
   declare public fields; `secrets` and unknown entities return no `details`
   at all (C2). Remove the token from the Typeform authorize response, and
   make `GET /typeform/auth/:code` a POST (the OAuth code currently rides in
   a logged URL). The Reloadly and Secrets screens lose prefill in the same
   PR — they become replace-style forms ("leave blank to keep the current
   secret"), which is the intended M4 fix anyway.
3. One error shape everywhere: `{error: {message, code}}`; never echo the
   body, never return a driver error (M3).
4. Client hygiene: remove the `FacebookPages.js` `console.log`; make
   Reloadly/Secrets saves check `res.ok` and surface failures (L1).
5. The doc corrections of §5, same PR.

**Shipped** on `feature/credentials-phase0`: all five items, verified with
1029 passing dashboard-server tests (eslint clean, client builds). Deltas
and decisions a continuing agent needs:

- `GET /credentials` returns `api_token` rows with **no details** — the
  registry deliberately omits that entity, and an `api_token` row's `key`
  IS the key name, so `Accounts.js` now shows `c.key`.
  `whatsapp_registration_pin` stays excluded at the query level, as before.
- `PUT` keeps a stored secret when the field arrives absent or **empty**
  (`mergeSecrets` in `credentials.core.js`) — that is what makes the
  no-prefill forms possible, since the browser can no longer echo a secret
  back. `typeform_token` is never field-merged; re-authorizing replaces it.
- Typeform authorize returns `{ok:true}` only (201 new / 200 replaced); a
  duplicate row is **updated** on re-authorize rather than erroring.
- `middleware/auth.js` already spoke `{error: {message, …}}` and is
  untouched; the 403 keeps `required`/`scopes` alongside `message`.
- `KVLinkModal` items may set `required: false`, and a `handleCreate` that
  returns `false` keeps the form open (it has already shown the error).
- FacebookPages' webhook / get-started calls take the page token from the
  Facebook SDK selection, not from the credential response.
- Tests: `credentials.core.test.js` rewritten for the registry;
  `credentials.controller.test.js` — DB-backed pins for C1 (the PUT is 400
  and the key's scopes are unchanged), C2, M3, M4;
  `typeform.controller.test.js` (proxyquire) pins the token crossing the
  API exactly once; one `auth.test.js` assertion moved to
  `error.message`.
- Local test DB for `npm test`: `make -C devops test-db` (`vlab-cockroach`
  on :5433). The compose MinIO images were unpullable from quay.io at the
  time (401) — irrelevant for the unit suite.
- Environment notes: `npm` is under nvm (`~/.nvm/versions/node/v22.23.3/bin`)
  — export that PATH before `npm test` and before `git commit` (the husky
  pre-commit hook shells out to npm). Worktree installs churn both
  `package-lock.json`s (newer npm than the locks' author) — restore them
  rather than committing the churn.
- **Phase 1 continues on this branch/worktree** (`feature/credentials-phase0`,
  `../fly-credentials-phase0`) — it deletes the `/auth/api-token` routes this
  branch keeps working and builds the Access page on top of Phase 0's error
  shape. Branch Phase 1 off main only after Phase 0 merges.
- Still open, by design: **H1** (`ApiKeys.js` still mints unscoped,
  name-only keys — Phase 1 replaces the whole container), **M5**'s full fix
  (the Facebook user token still passes through the browser — Phase 4),
  **L2** (the reveal screen — Phase 1).

### Phase 1 — API keys v2 (`api_keys` + events)

The big security lift. Ships the new table, the new endpoints, the verifier
change, and the API-keys half of the Access page. Researcher keys leave the
shared HS256 secret on day one of this phase.

**Migration `NN-api-keys.sql`** (new tables + the legacy-row delete at the
end — the one destructive statement, everything else additive):

```sql
CREATE TABLE chatroach.api_keys (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  userid       UUID NOT NULL REFERENCES chatroach.users(id) ON DELETE CASCADE,
  public_id    VARCHAR NOT NULL UNIQUE,
  secret_hash  BYTES NOT NULL,
  name         VARCHAR NOT NULL,
  scopes       STRING[] NOT NULL,          -- explicit; '*' must be asked for
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at   TIMESTAMPTZ NOT NULL,
  last_used_at TIMESTAMPTZ,
  created_via  VARCHAR NOT NULL,           -- 'dashboard' | 'api:<public_id>'
  revoked_at   TIMESTAMPTZ,
  UNIQUE INDEX active_name_per_user (userid, name) WHERE revoked_at IS NULL
);

CREATE TABLE chatroach.credential_events (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  userid     UUID NOT NULL,
  entity     VARCHAR NOT NULL,             -- 'api_key' | credentials.entity
  object_key VARCHAR NOT NULL,             -- public_id or credentials key
  action     VARCHAR NOT NULL,             -- created | replaced | rotated | revoked | deleted | updated
  actor      VARCHAR NOT NULL,             -- 'dashboard' | 'api:<public_id>' | 'oauth:<provider>'
  at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Legacy keys are not migrated: every api_token row is deleted at cutover
-- and its owners recreate keys through the new surface.
DELETE FROM chatroach.credentials WHERE entity = 'api_token';
```

Audit events are one INSERT per management mutation from day one (§1.6
invariant 4) — cheap now, and what a per-item history view reads later.

**Verifier** (`middleware/auth.js`): Auth0 RS256 → `fly_` opaque key
(parse, lookup by public id, constant-time hash compare, check
expiry/revocation, load scopes) → HS256 JWT (internal service JWTs only —
the `api_token` path is deleted with the rows, so researcher JWTs stop
verifying at deploy). The TTL cache design carries
over unchanged, keyed by public id, negative caching kept.

**API surface** (new; the `/auth/api-token` routes are deleted in the same
release):

| Method & path | Purpose | Returns the secret? |
|---|---|---|
| `GET /auth/api-keys` | list own keys | no |
| `POST /auth/api-keys` `{name, scopes}` | mint (expiry fixed at 365 d, §4) | **once**, in the 201 body |
| `PATCH /auth/api-keys/:public_id` `{name?, scopes?}` | rename / **narrow only** | no |
| `POST /auth/api-keys/:public_id/rotate` | rotate (new secret, same row) | **once** |
| `DELETE /auth/api-keys/:public_id` | revoke | no |

**Legacy cutover — clean break.** The migration deletes every
`credentials` row with `entity = 'api_token'`; the `/auth/api-token`
routes and `getApiTokenBy*` queries go in the same release. Every existing
researcher key stops working at deploy. Users recreate keys through the new
surface, and scripts in `docs/agents` that minted via
`POST /auth/api-token` switch to `POST /auth/api-keys` with explicit
scopes. Announce ahead of the deploy (dashboard banner, plus whatever
channel exists for key owners) so nobody is surprised by 401s.

**UI**: the Access page (§1.5) replaces Home — route `/`, Navbar item
renamed **Home → Access**. The API-keys section ships fully built; the
connected-services section renders today's Connected Accounts rows at
today's fidelity and is rebuilt when Phase 2's API lands.
`/connect/api-keys` redirects to the keys section.

**Tests to pin**: the C1 escalation attempt against the new routes (`400`);
verifier acceptance of the surviving token kinds (v2, Auth0, internal
`{}`) and **rejection** of former researcher JWTs (their rows are gone);
constant-time compare; cache expiry by injected clock; narrow-only PATCH;
rotate preserving `public_id`, name, and scopes.

**Built on `feature/credentials-phase0`** (2026-12-06; all of the above,
server then client): migration 46 applied cleanly to the local test DB, the
verifier, the routes with audit events, **1056 passing server tests**
(lint clean), the Access page (client tests green, production build clean),
and the docs passes — `documentation/agent-api.md`, the Authentication
section of `dashboard-server/README.md`, `dashboard-client/README.md`,
`staging.md`, and the external docs in the `vlab.digital` repo
(`docs/fly/reference/api/authentication.md` rewritten for v2;
`docs/agents.md` points at Access → + New key). Deltas and decisions a
continuing agent needs:

- **The role presets were reframed at the kickoff** (§4.5): the create modal
  offers *Full study management* (read+write on all nine non-auth
  resources, the default), *Read-only*, *Custom…* and *Full access*. The
  draft §1.4 "Agent — surveys" mapping was a guess at what agents need and
  is superseded — the everything-but-auth cut gives one explainable line:
  an ordinary key can do everything except mint and revoke keys, which is
  the H1 hazard this phase exists to close. `format.js`'s `STUDY_SCOPES` /
  `READONLY_SCOPES` are the source of truth for the lists.
- **Former researcher JWTs are refused by claim shape** (`isFormerApiKey` in
  auth.core.js): a jti, token-name claim or scopes claim on an HS256 token
  is a dead credential and gets a 401 pointing at the Access page.
  Email-only HS256 JWTs (the `makeAPIToken({email})` convention the whole
  test suite authenticates with) remain valid as internal tokens — no
  production caller uses that shape, so ~1000 pre-existing tests passed
  untouched.
- **PATCH narrows and evicts the key cache** (rotate and revoke always did):
  narrowing lands immediately on the serving replica, within the TTL
  elsewhere. The tests caught the missing eviction.
- **Rotate re-arms the 365 days**; expired keys rotate fine, revoked keys
  refuse every mutation except revoke; revoke is idempotent (`200` on an
  already-revoked key).
- **`last_used_at`'s hourly bound is enforced in SQL with a computed cutoff
  parameter** — `$n - INTERVAL '1 hour'` resolves its parameter as an
  interval on CockroachDB and the comparison is refused outright.
- **`GET /auth/api-keys` returns revoked rows too**; the client filters
  behind the "Show revoked" toggle.
- Client notes: `fetcher.js` now stringifies PATCH bodies (it only handled
  POST/PUT before); `src/setupTests.js` mocks `window.matchMedia` so antd
  mounts under jsdom; the Access page reads the deep-link hash off
  `window.location` because the App smoke test renders without Router
  context; the client's `npm run lint` has ~580 pre-existing errors outside
  this work — the new files are lint-clean, the rest was left alone.
- **Still open, deploy-sequenced**: the pre-deploy announcement (a banner on
  the CURRENT surface before this branch deploys, plus whatever channel
  reaches key owners), the production run of migration 46 (the destructive
  cutover — run it WITH the release, never before), and the deploy itself.

### Phase 2 — the credentials management plane

Everything from §1.2/§1.5 that isn't key-shaped. Still no usage-plane
change.

**Shipped ahead of the rest:** `DELETE /credentials` (named by `{entity, key}`
in the body, since rows have no `id` yet) with its `credential_events` row, and
the per-type sections UI. The UI requires the secret on every Reloadly or
Secrets update, which replaces §1.5's "leave blank to keep".

**Migration `NN-credentials-metadata.sql`** (additive, on `credentials`):
- `id UUID NOT NULL DEFAULT gen_random_uuid()` + unique index — the stable
  handle for routes, replacing `(entity, key)` in paths.
- `updated_at TIMESTAMPTZ` (backfilled to `created`); **stop overwriting
  `created` on update** (M1). Check first: `getOne`/`getMessagingAccounts`
  order by `created DESC`, but with `unique_entity_key_per_user` there is
  one row per key, so the ordering is vestigial.
- `secret_hint VARCHAR` — last 4 of the primary secret, computed at write
  time and backfilled in SQL per entity (so display never needs the secret).
- `created_by VARCHAR` — `dashboard` | `api:<public_id>` | `oauth:<provider>`.

**API surface** (the generic writer shrinks to typed routes):

| Method & path | Purpose |
|---|---|
| `GET /credentials` | list, registry-allowlist only, bounded (`limit`, default 200) |
| `POST /credentials/:type` | create, validated against the registry; `secrets` accepts any name + value |
| `PATCH /credentials/:id` | non-secret fields only |
| `PUT /credentials/:id/secret` | replace the secret (never echoed) |
| `DELETE /credentials/:id` | disconnect — deletes, no dependency check (§4, decided 2026-12-06) |

**Disconnect has no dependency check, deliberately**: whether a messaging
account still has live participants or a `secrets` row is named by a survey's
`payment.key` is the owner's problem to know, not the server's to enforce.
The UI asks a plain confirm; no typed account name, no `409`. Media handles
keyed to a disconnected account degrade to URL sends by design, as always.

**Verification on save** where the provider allows it (Reloadly auth call,
360dialog health — already implemented) so a typo fails at save time, not at
payout.

**UI**: the Connected-services section of the Access page (§1.5), including
Typeform. Every mutation writes a `credential_events` row.

### Phase 3 — cleanup

Legacy keys were handled by clean break in Phase 1 (rows deleted, verifier
path and `/auth/api-token` routes gone), so there is nothing left to
sunset. What remains:

1. With researcher keys gone from HS256, splitting `AUTH0_DASHBOARD_SECRET`
   from the internal-service secret becomes a small deploy task instead of
   a coordination problem (H3 closed for good).
2. Sweep for dead references: `getApiTokenBy*` leftovers, `/auth/api-token`
   in docs and client code, the old `ApiKeys.js` container and its
   dead-end "(update)" path.

### Phase 4 — later / decide separately

- Move Facebook page listing server-side so the user token never reaches the
  browser (rest of M5).
- Per-item history view over `credential_events`.
- Application-layer encryption of secret `details` (envelope/KMS). Only
  earns its cost if "a DB backup leaks" is in the threat model (open
  question 5).
- GitHub secret-scanning partner registration for the `fly_` prefix.

---

## 4. Decisions (2026-12-06; was "Open questions")

1. **Expiry policy — one lifetime: 365 days, fixed.** No 30/90/180 menu, no
   default-vs-max distinction, no "never". A year covers an unattended study;
   every leaked key is finite-lived by construction.
2. **Disconnect with live participants — no dependency check.** The `409`
   listing dependents is dropped; `DELETE` deletes and the UI asks a plain
   confirm. Knowing what depends on an account is the owner's job.
3. **MCP and keys — no `auth:*` tools, as least surface rather than as a
   safety claim.** Against an agent driving a browser, "human-only" is
   unenforceable, so the rule is not a security boundary. The boundary is
   that minting needs a key holding `auth:write`, which only a human grants
   in the Phase 1 UI. Keeping key management out of the tool list costs
   zero and removes a one-call path from every agent's context.
4. **Phase 4 encryption**: is a DB/backup leak in the threat model? — still
   open; decides nothing before Phase 4.
5. **Preset roles (2026-12-06, Phase 1 kickoff).** The create modal offers
   four roles, not scope lists: *Full study management* (read+write on all
   nine non-auth resources — the default), *Read-only*, *Custom…*, and
   *Full access* (`["*"]`, badged). The one line the scheme draws: an
   ordinary key can do everything except mint and revoke keys.
6. **`auth:*` stays out of Custom (2026-12-06).** The only mint-capable key
   is the badged Full access one — escalation has to say "full access" out
   loud. With it: rotate on an expired key is allowed and re-arms the 365
   days; revoked keys refuse every mutation except revoke; revoked keys are
   hidden behind a "Show revoked" toggle in the UI; the external agent docs
   are updated in the same phase as the cutover.

## 5. Doc corrections owed (from the audit — land with Phase 0)

- `dashboard-server/README.md` § Credentials: redaction is a two-entity
  denylist today, not "strips `access_token`, `token`, `api_key`";
  Reloadly/Secrets/Typeform values are currently returned.
- `dashboard-server/README.md` § Authentication and
  `documentation/agent-api.md` § Getting a key: key names are unique **per
  user** in production, not globally.
- `auth.core.js` `ROUTE_RESOURCES.typeform` comment: the Typeform token is
  readable through `/credentials` until Phase 0 lands.
- Both docs: `PUT /credentials` can currently rewrite `api_token` rows
  (until Phase 0).
- After Phase 1, both docs need the v2 key format and the `/auth/api-token`
  removal; after Phase 3, the HS256 section shrinks to internal services.
