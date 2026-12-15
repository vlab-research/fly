# Participant pseudonymization: exports, researcher views, and logs

A participant's `userid` is a stable platform identifier, and for WhatsApp it is
the participant's phone number. This plan decides where that raw id may appear,
what replaces it everywhere else, and how support gets from a replacement back
to the participant.

It covers two pieces of work:

- **Researcher domain** (VIR-159, for the customer request VIR-93): exports, the dashboard and the MCP tools
  show a pseudonym instead of the raw id. Supersedes the uncommitted HMAC design
  in the `feature/export-pii-mask` branch (pushed as WIP).
- **Operations domain** (VIR-130): logs carry a pseudonym instead of the raw id.

Design agreed 2026-12-10.

---

## 1. Three pseudonymisation domains

The design follows the *pseudonymisation domain* model of the EDPB Guidelines
01/2025 on pseudonymisation: each audience gets its own pseudonym, and whatever
can reverse it (the "additional information") is held outside that audience.

| Domain | Who reads it | Holds | Reversed by |
|---|---|---|---|
| **Identity** | Fly services, CockroachDB | Raw `userid` | n/a. The platforms need the real id to deliver messages; payouts need the number |
| **Researcher** | Survey owners, and anyone they hand an export to | `p_…`: a **random token**, scoped to the owning account | A lookup in `participant_pseudonyms`. Needs database access |
| **Operations** | Us: Loki, Grafana, tickets, Slack, AI sessions | `u1_…`: **HMAC** of the raw id under the log key | The log key plus the ids in the database |

The two pseudonyms are unrelated by construction. Nothing holding only an export,
or only logs, or both, can link a participant across them. Only the resolver
(§4), which has the database and the log key, can.

**Pseudonymized is not anonymized.** Both pseudonyms are still personal data
(GDPR Recital 26; FTC, "No, hashing still doesn't make your data anonymous",
2024). The UI and docs never describe masked exports as anonymous, and
researchers still need their data agreements.

---

## 2. Researcher domain: a token table

### 2.1 Why a table, not HMAC

The worktree computes `p_` + HMAC-SHA256(`EXPORT_PSEUDONYM_KEY`, owner ‖ userid).
For phone numbers that is only as strong as the key: anyone with the key and an
export recomputes every number in the country's range and reverses the file.
Every export ever produced would be exposed by one leak, and rotating the key
would not help files already handed out.

A random token has no key. It is generated once per (scope, participant) and
stored. ENISA's 2019 report rates random-number pseudonyms with a mapping table
as the strongest of the standard techniques.

| | HMAC | Token table |
|---|---|---|
| An export plus a leaked key | Reversible | Nothing to leak |
| An export alone | Safe while the key is safe | Safe |
| `p_…` → raw id | Scan the owner's ids, recompute each | Index lookup |
| Rotation | Breaks researchers' joins; needs a crosswalk | Never needed |
| Erasure | Unlinkable once the raw id is gone | Delete the row |
| A leaked table | n/a | Same exposure as a leaked database, which already holds the raw ids |

The cost is one table and a write before each export or view. The exporter and
dashboard-server already query CockroachDB, so neither gains a new dependency.

### 2.2 The table

```sql
CREATE TABLE chatroach.participant_pseudonyms (
  scope_id   UUID        NOT NULL,  -- the owning account (users.id); an organization later (§2.4)
  userid     VARCHAR     NOT NULL,
  pseudonym  VARCHAR     NOT NULL UNIQUE,
  created    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (scope_id, userid)
);
```

- **Format:** `p_` + 16 hex characters (64 random bits from a CSPRNG). The
  `UNIQUE` constraint catches the vanishingly rare collision; the writer retries.
- **Created on first need:** before an export or a view, the service inserts
  tokens for any participant in the result that has none
  (`INSERT … ON CONFLICT (scope_id, userid) DO NOTHING`), then reads the map.
  Concurrent writers converge on whichever row landed first.
- **Two writers, one statement:** the exporter (Python) and dashboard-server
  (Node). Both run the same SQL so the token format is defined once.
- **Stable forever** for a given scope and participant. There is no key, so
  there is nothing to rotate.

### 2.3 Scope: the owning account, today

A pseudonym is scoped so that two research groups cannot join their datasets on
participant. The same participant gets different tokens in different scopes, and
the same token in every export, view and re-run within one scope, across all of
that scope's surveys (longitudinal follow-ups still join).

The scope is the **survey's owning account** (`surveys.userid`). It is not
"whoever requested the export": with organizations (§2.4), several people will be
able to export the same survey and must see the same tokens. Today the two are
the same, because exports are filtered to the requester's own surveys.

### 2.4 Organizations and MFA (separate work)

Fly has no organizations. Each research group shares one login, which is unsafe
in itself and blocks MFA. Moving to organizations with individual accounts and
MFA is planned separately (VIR-160). It is not a prerequisite here, but it changes the
scope.

Because each group shares one account today, **an account is effectively an
organization**. When organizations land:

1. Each existing account becomes, or joins, one organization.
2. `participant_pseudonyms.scope_id` is migrated from the account id to the
   organization id. Every token keeps its value, so researchers' existing exports
   still join.
3. If two accounts that shared participants merge into one organization, a
   participant has two tokens in the new scope. Keep the older one, and give the
   organization a crosswalk file (dropped token → kept token) built from the
   table.

This is the main practical advantage of a table over HMAC: a change of scope is
a data migration, not a change of pseudonym.

### 2.5 Where researchers see ids

All of these show `p_…`, and all accept `p_…` as input, resolved within the
caller's scope only. A token from another scope is "not found".

| Surface | Today | Change |
|---|---|---|
| Exports: `responses`, `chat_log`, `full_messages` | Raw `userid` | `userid` column replaced by the token when `mask_pii` is on (default). Masking stays the last step, after all preprocessing |
| Dashboard states views | Raw | Token |
| MCP `list_states`, `get_participant_state`, `get_responses` | Raw | Token out; token accepted in |
| Support tickets from the dashboard (vlab-reporter "impacted user IDs") | Raw | Token; the triage skill resolves it |

`mask_pii: false` stays available on exports and is recorded in
`export_status.options`. Whether the dashboard and MCP get an equivalent opt-out
is open (§6).

### 2.6 What the token does not cover

Masking replaces the `userid` column. These still carry identifying data and pass
through untouched; the export forms say so:

- `metadata`, and metadata keys projected into columns (hidden fields such as
  `{{hidden:phone}}`).
- `raw_payload` (chat_log) and `raw_json` (full_messages): the WhatsApp sender
  number and profile name.
- Free-text answers.

These are side channels: scoped ids at Meta leaked the same way, through
profile-picture URLs. Field-level PII flags are the later phase in
`planning/export-pii-masking.md`.

---

## 3. Operations domain: HMAC in the shared loggers (VIR-130)

### 3.1 Why HMAC here

Loggers cannot query a database for every line, so a token table is out. A keyed
hash computed in-process is the standard choice for logs (OWASP Logging Cheat
Sheet): stable, so one participant's lines still group together, and cheap.

```
u<version>_<first 16 hex of HMAC-SHA256(LOG_PSEUDONYM_KEY_v<version>, user_id)>
```

- **Version in the value** (`u1_`, `u2_`, …), as Tink and Vault's transit engine
  do, so a rotation is visible and the resolver knows which key to use.
- **One key per environment, shared by every service**, so a participant has the
  same pseudonym in every service's logs. It is held in one Kubernetes secret per
  namespace, referenced by each deployment in `devops/values/<env>.yaml`.
- **A missing or short key stops the service at startup.** The logger never falls
  back to raw ids.
- The field name stays `user_id`, so saved searches keep working
  (`planning/logging-normalization.md` S2–S5). Only the values change.
- `account_id` stays raw. It is the business's number or page id, not a
  participant's.

### 3.2 Where it is applied: once per language

Each language has one shared logger since VIR-149, so the transform is written
four times:

| Language | Where | Services |
|---|---|---|
| Go | `logging/` module, the `ReplaceAttr` guard (`logging/guard.go`). New module tag, then bump each service | dinersclub, message-worker, exodus, dean, scribble, linksniffer, formcentral, media-proxy |
| Node | `lib/log.js`. pino's `redact` can only remove or censor a value, so the transform goes in `formatters.log` | replybot, dashboard-server |
| Rust | `FlatJson` formatter in `hermes/src/logging.rs` | hermes |
| Python | `exporter/exporter/log.py` `JsonFormatter` | exporter |

All four share one set of test vectors (key, input, expected output) so the
implementations provably agree.

### 3.3 Ids the loggers will not catch on their own

The transform keys on the field `user_id`. These carry the same id under another
name or inside another value, and each needs fixing at the call site:

- **Kafka message keys**, which are often the user id: `message-worker/kafka.go`
  (`chat event envelope incomplete`, field `key`); `hermes/src/producer.rs`
  (`user_id = %key`, a display-formatted field the formatter must also map).
- **Error strings** that quote a Graph API URL or a recipient. Grep the log call
  sites for these, not only for `user_id`.
- **ingress-nginx access logs**: request paths and query strings outside the Fly
  loggers (redirect and link URLs, dashboard API paths). Needs its own audit and,
  likely, a log format without query strings.
- **vlab services** (adopt, bailer, …) don't use these loggers. In or out of
  scope is open (§6).

### 3.4 Rotation: on the retention cycle

Loki keeps 60 days, and nothing outside our team depends on log pseudonyms, so
rotating the log key is cheap:

1. Every 60 days, add key version *n+1* and roll the services. New lines carry
   `u<n+1>_`.
2. Keep key *n* for the resolver until the last `u<n>_` line expires from Loki
   (60 days), then **destroy it** (crypto-shredding).

At most two keys are live. Destroying a key makes every copy of its lines outside
Loki (tickets, Slack, the pre-cutoff Loki export) permanently unlinkable, even
for us, and it bounds what a leaked key exposes to about four months of logs.
A script under `devops/` makes the rotation one command.

### 3.5 If the log key leaks

An attacker holding logs and the key can recompute every WhatsApp number in the
range and recover participants' numbers. Messenger ids are long and random, so
those stay safe. Response:

1. Rotate immediately (§3.4 step 1) and destroy the leaked version.
2. Delete the leaked version's lines through Loki's delete API, which applies a
   request in about 10 minutes (`delete_request_cancel_period: 10m`,
   `devops/loki.yaml`; procedure in `planning/logging-normalization.md` step P).
3. Assess as a personal-data breach.

KMS custody (the key stored encrypted by Cloud KMS, decrypted by pods at startup)
would protect against a leaked secret or `.env` file. It is not in this plan;
revisit it if the log key ever moves out of Kubernetes secrets.

### 3.6 Verification

`devops/loki-privacy-check.sh` skips `user_id` and `account_id` on purpose. After
the switch, it also fails on any `user_id` value that is not `u<n>_` + 16 hex.

### 3.7 Logs written before the switch

They keep raw ids until retention removes them, up to 60 days. Deleting them
earlier through the delete API is open (§6).

---

## 4. The resolver

One tool that takes any of the three forms and prints all three:

```
devops/participant-id.sh <namespace> <raw id | p_… | u<n>_…>
```

| Input | How |
|---|---|
| Raw id | HMAC for each live log-key version; token rows for every scope |
| `p_…` | Index lookup in `participant_pseudonyms` → raw id, then as above |
| `u<n>_…` | HMAC every `userid` in `states` under key *n* and match. About a second even for a million ids |

It reads the log keys from the namespace's secret and the ids from CockroachDB,
so only people with cluster access can run it. The same people already see raw
ids in the database.

**Every use is recorded**, as the separation principle in research data linkage
expects for re-identification: who, when, the input, and a free-text reason,
written to a `pseudonym_resolutions` table before the result is printed.

The triage skill (`triage-linear-tickets`) calls the same lookup to turn the
`p_…` ids in a ticket into raw ids before querying CockroachDB.

Researchers never need the resolver. They pass `p_…` straight to the MCP and the
dashboard (§2.5), which resolve it within their own scope.

---

## 5. Work order

The researcher domain goes first: exports leaving our control with phone numbers
is the larger exposure, and the existing worktree has most of it.

### A. Researcher domain (VIR-159)

| # | Change | Verify |
|---|---|---|
| A1 | Migration `devops/migrations/NN-participant-pseudonyms.sql`: the table (§2.2) and `pseudonym_resolutions` (§4) | Applied in staging, then production |
| A2 | Exporter: rebase the `feature/export-pii-mask` worktree onto main. Replace the HMAC masker in `pii.py` with the table (ensure tokens, then map). Scope = the survey's owning account. Drop `EXPORT_PSEUDONYM_KEY`. Keep `mask_pii`, the dashboard switch and the MCP option as built | A masked export has `p_…` ids. Two exports of the same account join on them. Two accounts' tokens for the same participant differ |
| A3 | dashboard-server: tokens in the states views and in MCP `list_states`, `get_participant_state`, `get_responses`; accept `p_…` as input, resolved within the caller's scope | MCP round-trip: list → `p_…` → `get_participant_state(p_…)` returns the participant. Another account's token returns not found |
| A4 | `devops/participant-id.sh` (raw and `p_…` inputs; `u…` arrives with B) and its audit row | A lookup writes a `pseudonym_resolutions` row |
| A5 | Triage skill accepts `p_…` in tickets | A ticket quoting `p_…` is triaged end-to-end |
| A6 | Docs: rewrite `documentation/export-pii-masking.md` for the table; `exporter/README.md`, `dashboard-server/README.md` | |

### B. Operations domain (VIR-130)

| # | Change | Verify |
|---|---|---|
| B1 | `LOG_PSEUDONYM_KEY_v1` in a shared secret per namespace (`devops/secrets.sh`), referenced in `devops/values/<env>.yaml`. Shared test vectors | Every Fly deployment sees the key |
| B2 | Go: `logging/` module transform, new tag, bump the 8 services | `{container=~".+"} \| json \| user_id=~"[0-9]+"` returns nothing for Go services |
| B3 | Node: replybot and dashboard-server `lib/log.js` | Same, for replybot and dashboard |
| B4 | Rust: hermes `FlatJson`, including `%key` fields | Same, for hermes |
| B5 | Python: exporter `log.py` | Same, for exporter |
| B6 | The other carriers (§3.3): Kafka keys, error strings, ingress-nginx | Grep and Loki checks per carrier |
| B7 | `loki-privacy-check.sh` fails on non-pseudonym `user_id` values (§3.6) | The check passes on live data |
| B8 | Resolver accepts `u<n>_…`; the rotation script (§3.4) | A rotation in staging; the resolver handles both versions |
| B9 | Update `planning/logging-normalization.md` §3.4 and §7 decision 1, and `devops/LOGGING.md`: `user_id` is a pseudonym | |

---

## 6. Open questions

1. **Raw ids for researchers.** Should the dashboard and MCP have an opt-out like
   `mask_pii: false`? Some studies legitimately need the number, for example to
   reconcile payouts.
2. **vlab services.** Bring adopt, bailer and the rest into B, or record that
   their logs stay raw. VIR-152 already removes adopt's id-list dumps.
3. **Pre-switch logs.** Delete raw-id lines through the Loki delete API once B is
   live, or let the 60 days run out.
4. **Token generation in SQL.** Confirm which CockroachDB function supplies 64
   CSPRNG bits for the shared `INSERT` statement (§2.2). The fallback is
   generating in each writer and sharing test vectors.

---

## 7. Decisions (2026-12-10)

1. **Three domains, unrelated pseudonyms.** Researcher and log pseudonyms cannot
   be joined except through the resolver.
2. **Researcher domain: random tokens in a table**, not HMAC. No key to leak or
   rotate; erasure deletes the row; a change of scope is a data migration.
3. **Scope: the owning account now, the organization later.** Organizations and
   MFA are separate, planned work (VIR-160); §2.4 is the migration.
4. **Logs: versioned HMAC, one key per environment, applied once per language.**
   Four implementations are acceptable; a pipeline-side transform was rejected
   because raw ids would still reach container stdout.
5. **Not reversible encryption.** Reversal always needs the database, so erasing a
   participant there makes them unlinkable everywhere.
6. **Log key rotates every 60 days, and the old key is destroyed** once its lines
   have expired.

---

## References

- EDPB, Guidelines 01/2025 on Pseudonymisation (pseudonymisation domains,
  additional information).
- ENISA, *Pseudonymisation techniques and best practices* (2019) and *Data
  Pseudonymisation: Advanced Techniques & Use Cases* (2021).
- FTC, *No, hashing still doesn't make your data anonymous* (2024).
- OWASP, Logging Cheat Sheet.
- OpenID Connect Core §8.1 (pairwise subject identifiers); Meta's page- and
  app-scoped ids. Both are scoped pseudonyms, the model for §2.3.
- Separation principle in research data linkage (e.g. PMC5332360): honest broker,
  audited re-identification.
- Crypto-shredding (event sourcing): destroy the key to make data unlinkable.
- Related plans: `planning/export-pii-masking.md` (worktree),
  `planning/logging-normalization.md`,
  `planning/conversation-retention-and-erasure.md` (erasure must also delete
  `participant_pseudonyms` rows).
