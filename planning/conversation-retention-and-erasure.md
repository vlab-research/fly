# Conversation retention, fresh start, and GDPR erasure — plan

**Status:** design settled 2026-12-08 (two research passes folded in: the
exporter seam map and the media-storage reality). Nothing here is
implemented. Numbers remain proposed defaults (Open decisions).

**Goals, in one line each:**

1. **Cost** (inherits [`cockroachdb-cost-reduction-plan.md`](./cockroachdb-cost-reduction-plan.md) Tier 3): get
   `messages` — the table that is the cluster — off the hot disks.
2. **Security:** shrink the blast radius of *any* access to the production
   database. A compromised pod, credential, or `chatroach` login exposes
   conversations from a bounded recent window — not the full history of every
   participant forever. Old data lives where exactly one service can read it.
3. **Compliance:** act on GDPR erasure requests — including the **Meta
   data-deletion requests we already receive and are not acting on** — with a
   process that finishes inside the 30-day window promised in
   `../security/policies/03-data-classification-policy.md` §5.2.
4. **Contract compliance (VIR-150, private):** data from finished projects is
   deleted or returned when the contract requires it, with written
   confirmation to the client — and a standing default so the backlog never
   rebuilds. Contract names and clauses stay out of this repository.

One mechanism serves all four: a single Go tool, **`caretaker`** (below).

## Vocabulary that prevents relitigating this

- **Temperature vs existence.** *Archived* is a storage state (hot → cold).
  *Destroyed* is an existence state. The same confusion kept recurring while
  this plan was being designed; these definitions are load-bearing.
- **Contactability follows existence, not temperature.** Archiving a record
  has no effect on whether we may contact the person — the record moved, it
  did not disappear. Only destruction removes contactability, and only an
  opt-out restricts it.
- **`ARCHIVED`** is an explicit machine state. **Destroyed data has no state
  at all** — absence is the deleted state.
- **Time-of-last-message is a sensor, never a deadline.** No archival or
  deletion date may ever be computed as `last_message + N`.

## The behavioral change we are accepting

Today's contract (from the cost plan and `replybot`'s replay design): a
respondent can come back at any time and the bot resumes their exact state,
replaying their full history. We are **giving that up for old conversations**:

> If a respondent returns after their data has left CockroachDB — because they
> went quiet past the **fresh-start horizon** `F` (default **180 days**), or
> because a study lifecycle deadline passed — the conversation starts from
> zero. Everything they previously said has left CockroachDB. We retain a
> **thin record** that they talked to us, and — unless the disposition says
> destroy — the full history, archived and readable only by caretaker, until
> the retention limit `R` expires.

This is deliberate, not an accident of storage: it satisfies GDPR data
minimization (Art. 5(1)(e)) — retaining raw transcripts in a live production
database for years after a participant stopped answering serves no purpose —
and it is the single biggest blast-radius reduction available: **retention is
the cap on a credential's "standing balance."** The DingConnect key leak
([`documentation/incidents/2026-12-04-dingconnect-key-leak.md`](../documentation/incidents/2026-12-04-dingconnect-key-leak.md),
on the scrub branch) was expensive only because the key had uncapped standing
value for four unnoticed months. Every stored conversation is standing value
for whoever next holds a database credential.

## The lifecycle of a conversation

| Phase | Where | What | Who can read it |
|---|---|---|---|
| **Hot** | `chatroach.messages` / `responses` / `states` | live study conversations, `F` window | the services, per-service DB users (secure-mode grants) |
| **Thin record** | `states` row, reduced | identity key, first/last seen, survey ids, opt-out, `archived_at`, `last_state`, `last_form`. **No content, no answers** | the services; also the only lawful source for cohort re-recruitment |
| **Cold** | `<archive-bucket>/<survey_id>/<platform>/<account_id>/<user_id>.ndjson.gz` + per-study companion | full history (messages + responses) | **caretaker only** — no other standing identity has any access |
| **Expired** | gone | manifest row removed, object deleted | nobody |

Three lifecycle anchors, and one signal that is deliberately **not** a trigger:

| Anchor | What happens to the data |
|---|---|
| **Recruitment stops** | the survey is winding down. Quiet users (no inbound for `F`) go cold immediately; chatty stragglers go cold at `recruitment_stopped + G3` (default 90 d) — *regardless* of how much they message. |
| **Survey closes** | every conversation in the study leaves CRDB at `closed + G1` (default 30 d), no matter how recently anyone messaged. Only the thin records, and what the disposition (below) keeps, survive. |
| **Project/contract ends** | the authoritative deadline (VIR-150): at `project_end + N` the study's data leaves CRDB — **destroyed** if the disposition says so, **cold** if not (retention is the default). `N` proposed at 90 days, Open decision 3. |

**Time-of-last-message is a sensor, never a deadline.** A respondent who keeps
messaging us must not extend their data's life — most persistent messaging is
noise (and the cost plan already noted junk/attack `userid`s in `messages`),
so an inactivity-anchored deadline would never arrive for a chatty study. What
inactivity *is* for:

1. **Per-user early exit** — a user quiet for `F` goes cold *sooner* than any
   deadline. Inactivity can only ever accelerate departure, never defer it.
2. **Survey death detection** — a survey with no inbound for `G4` (default
   90 d) that was never explicitly closed is *flagged to ops to close it*.
   Not all study surveys are closed; they probably should be. This is a
   worklist and an alert, never an automatic trigger.

🔴 **There is no explicit lifecycle state to anchor any of this to.**
`chatroach.surveys` carries only `formid`, `form`, `shortcode`, `title`,
`userid`, `created` — no recruiting/paused/closed state, and no per-study
retention metadata. The plan needs a per-survey lifecycle
(`recruiting → recruitment_stopped → closed`) settable from the dashboard,
per-study **disposition** and deadline (below), and the inactivity report
feeding the "close your dead surveys" worklist. Until then, project end dates
live only in contracts.

### Disposition per study (VIR-150)

**Retain is the default; destroy is the option.** Each study gets exactly one
recorded decision — at study setup, revisited at project end:

| Disposition | What happens |
|---|---|
| **RETAIN** (default) | the normal lifecycle: hot while live, cold until `R`, then objects and manifest rows are destroyed |
| **DESTROY** (when the contract requires it, or a client asks) | the **one destroy path** below, scoped to the study, run per contract — with one optional step first: export a copy for the client if the contract gives a return-or-destroy choice and they choose return. Export-and-then-destroy is DESTROY with the export step, not a third path. |

The client-facing steps (offer the choice where the contract gives one;
confirm **in writing** what was deleted, when, and what remains in backups
until which date) file through the same attestation table as erasures, so
the two compliance streams share one audit trail. Copies under incident-hold
are deleted last, on the same list.

A recorded cost worth stating to clients choosing DESTROY: **destruction
removes those participants from every future recruitment pool, permanently**
— and likewise, a GDPR erasure destroys our ability to enforce any
cross-study "have they already participated?" check for that person; such
screening must live in the study's own questions.

## The thin record

The states row is reduced by the archival job — no new table, every service
already knows how to read it. **The thin record stays in hot storage** (until
`R`, erasure, or a study-scope destroy): it is what the services read for
opt-out enforcement and what cohort queries scan; only its *content* is
minimal.

```json
{
  "archived": true,
  "surveys": ["<survey_id>", "…"],
  "opted_out": false,
  "blocked": false,
  "first_seen": "…", "last_seen": "…",
  "last_state": "RESPONDING", "last_form": "<shortcode>",
  "archived_at": "…"
}
```

- `current_state` becomes the explicit machine value **`ARCHIVED`**, so an
  inbound message from an archived user starts the machine at `START` **by
  explicit state**, enforcing opt-out/blocked first.
- **Basic state info survives in `last_state` / `last_form`** — how far the
  participant got — without archiving any `state_json`. Full state is
  reconstructible from the archived messages by replay: expensive,
  emergency-only, by design.
- 🔴 **Lesson of [`platform-guess-expiry.md`](./platform-guess-expiry.md):
  the archived state must be explicit, never inferred from missing data.**
  "Archived" is a flag in a row, never "the history came back empty." Replays
  of empty history must not fabricate or guess anything.
- **The opt-out travels with the record.** Someone sending STOP is recorded
  in their record — hot or cold, the flag survives the temperature change.
  It restricts only *us-initiated* contact; a participant messaging us again
  is them re-engaging, and opens a fresh conversation.
- **An erased user has no row at all.** Erasure is pure deletion — nothing
  enforces non-contact because nothing remains to contact *with*. The
  bookkeeping (what was erased, when) lives in the `erasures` table, not in
  a user row.

## Cold storage

Long-stored and long-accessible are different knobs, but the boundary here is
**IAM, not crypto** — deliberately. We are not building Fort Knox; we are
applying the pattern that already held during the incident (a compromised pod
could not escalate beyond its workload identity) to one more surface:

- **One bucket** (`vlab-research-archive`), in the existing GCP estate,
  declared in Terraform (`infra/envs/prod/`) like everything else — bucket,
  service accounts, and grants are reviewable diffs.
- **One identity with any access: caretaker's** Workload-Identity-Federated
  SA, holding full object access — create, list, delete, **and read**. Going
  from "every service can read every conversation in the DB" to "exactly one
  service can read the archive" is the improvement that matters; narrowing
  caretaker's own role (e.g. splitting read from write) is a later
  optimization that costs one Terraform diff whenever wanted.
- **Production apps get nothing** on the archive bucket. Their identities —
  the ones an attacker gets when a pod is compromised — have no route to
  archive data.
- **Encryption at rest is GCS's default; sufficient** for this threat model.
  Versioning **OFF** — a delete is a delete, which erasure depends on. No
  bucket-level retention lock (it would fight erasure); a lifecycle rule as
  backstop only.
- **Reads are attributable:** every caretaker run attests what it did, so the
  data-access log alert on the bucket pages a human for "archive read with no
  matching attested job." The incident's core lesson is silence — cold reads
  should never be quiet.

### Object schema (settled against the exporter's actual reads)

Per-user object, `ndjson.gz`, one line per row, under
`<archive-bucket>/<survey_id>/<platform>/<account_id>/<user_id>.ndjson.gz`:

- **`messages` rows** — `userid`, `timestamp` (the **exact CRDB `::string`
  cast text**), `platform`, `account_id`, and `content` **verbatim**. The
  exporter's `raw_json` and `parse_event` consume the unmodified string;
  any re-rendering makes cold exports drift from hot ones.
- **`responses` rows** — the columns the responses export reads
  (`parent_surveyid`, `parent_shortcode`, `surveyid`, `flowid`, `userid`,
  `question_ref`, `question_idx`, `question_text`, `response`, `timestamp`
  as exact cast text, `metadata` as canonical JSONB-cast text — the
  `1`-vs-`1.0` behavior is text-sensitive — `pageid`,
  `translated_response`), in `(userid, timestamp, question_ref)` order.
- **Media events** add one derived summary
  (`media_type`, `platform`, `handle`, `url` recorded as dead-on-arrival,
  `mime_type`, `sha256`, `bytes_stored: false`) — no bytes, per the next
  section.

Deliberately **not** archived:

- **`states`** — no export type reads it; basic info lives in the thin
  record; full state is reconstructible by replay. (Recommendation accepted
  2026-12-08: keep basic state info, not `state_json`.)
- **`chat_log`** — declared unused; the `chat_log` export type is **not
  reproducible from cold**, accepted. If that export ever matters, revisit.

Two things the per-user objects cannot carry, handled by the **per-study
companion object**:

- **Survey-level metadata** — the `surveys` row snapshot (id, shortcode,
  survey_name, created, metadata), the **owner identity** (`users.id` +
  email: exports are keyed and delivered under `sha256(owner_email)[:16]`
  prefixes, and the dashboard's link check needs it), the study's accounts
  list, and the **pre-erasure `question_ref` union** (erasing a user must not
  silently shrink the pivot header of a future export). Critical
  (VIR-150-adjacent): `surveys` rows CASCADE-delete with their owner, so the
  companion copy is what makes an archived study self-contained — exports
  and contract-returns must not depend on prod rows surviving. These rows
  **also stay hot indefinitely**; they are tiny, the dashboard needs them,
  and the companion object is belt-and-braces.
- **A per-study "content as of" watermark** — exports read `AS OF SYSTEM
  TIME` snapshots today for cross-table consistency; per-user objects are
  already a consistent per-user cut, and manifest-level watermarks give a
  cold export the same "data as of T" semantics.

**Manifest, not bucket-listing, is the index:** an `archives` table mapping
identity triples → object keys, survey, disposition, `archived_at`,
`expires_at`. **NULL-account rows** (included in full-messages exports by
design; the per-user prefix has no slot for them) are recorded in the
manifest explicitly. Rows archived before hermes stamped the normalized
identity fields carry the account only under the per-shape name
(`scribble/README.md`) — the manifest must key on what the envelope actually
has, per row vintage.

### Media: there is nothing to store

Measured 2026-12-08 (read-only, live): **no inbound media bytes are stored,
on any platform, for any type.** The download-and-store design in
`planning/inbound-media.md` was explicitly deferred 2026-08-11 and never
built. What exists per inbound media event is metadata inside
`messages.content` (WhatsApp `id/url/mime_type/sha256`; Messenger's
signed CDN URL) — all dead-on-arrival for retrieval (WhatsApp URL ~5 min, id
7 d; Messenger URL ~30 d). Stickers are metadata-rich on WhatsApp (41% of
its inbound media events, concentrated in a few spammy conversations) and
nearly absent on Messenger (photos dominate). Consequences:

- Archive-copy cost for inbound media: **zero bytes, permanently.** The
  researcher's inability to recover old photo/voice bytes **already exists
  in the live system**; archiving or destroying rows creates nothing new.
- **Outbound media (`media_asset`, `media` bucket) is researcher-owned
  survey material, not conversation data** — respondent-scope operations
  never touch it. It CASCADE-deletes with the researcher; bake the (tiny —
  34 MB across all researchers today) assets into their archive object
  first when destroying a researcher.
- **Conditional, recorded now:** if `inbound-media` is ever un-deferred, its
  `respondent-media` bucket becomes real stored bytes and caretaker gains a
  copy step *then*.

### The planner

A daily cron — the rules above (`F`, `G1`/`G3`, dispositions) make every run
deterministic, so there is no manual-vs-scheduled design to settle:
`plan --due` is read-only, `archive --due`/`destroy --due` execute
idempotently, and a rerun is harmless. Rehearse on vstag; then daily in prod.

## GDPR erasure — the live obligation

### What arrives and what happens today

Meta apps receive deletion requests through the **Data Deletion Callback URL**
(App Dashboard → Settings → Advanced). If none is configured, requests
accumulate in the dashboard and emails, waiting. We have such requests **and
have not acted on them** — the 30-day SLA in the data classification policy is
already running.

Nothing in the code handles this: `hermes` exposes only message webhooks
(`/webhooks`, `/whatsapp`, `/turn/{account_id}`, `/360dialog/{account_id}`).
There is no deauthorize route, no deletion callback, no erasure job, no
attestation log.

### Design

**Ingest.**

1. Configure Meta's **Data Deletion Callback URL** to a new hermes route,
   `POST /data-deletion`. It parses Meta's `signed_request` (verified with
   `FB_APP_SECRET` — same mechanism as `X-Hub-Signature-256`), persists a
   `destroy_requests` row (the queue is a **table, not a Kafka topic**; a
   Kafka topic may carry webhook intake through a scribble-pattern consumer
   — trivial intake plumbing, and the table remains the only work surface),
   and answers Meta immediately with the required `{url, confirmation_code}`
   pointing at a status endpoint.
2. WhatsApp has no callback: Turn/360dialog participants arrive by email/
   support. Until automation, intake is the runbook below. Whether it
   arrives in Kafka or by hand, every path invokes the **same destroy
   operation** — the event is a trigger, not a second deletion mechanism.
3. Status endpoint reports the erasure state from the attestation table.

**Execution — the one destroy path.** Deletion is **one operation with
several scopes**: `destroy --scope survey_name:… | shortcode:… | account:… |
respondent:<platform:account:user>`, plus identifier-as-scope (a phone
number or PSID named by a requester — "delete this person" must resolve to
*all* their triples across accounts). Every scope resolves — through one
resolver function — to a frozen list of `(platform, account_id, user_id)`
triples, written to the request row **before anything is deleted**: that
frozen list is what makes the operation resumable and "what exactly did we
delete" answerable forever. A GDPR request, a Meta callback, and a contract
disposition are all just *reasons* to invoke it — none of them gets its own
deletion code.

- **Manually runnable from day one** (the A1/A2 backlogs are driven by hand);
  the Meta callback becomes, at most, another trigger.
- **Idempotent:** a redo deletes zero rows. Safe to re-run (Kafka redelivery
  and rebalance included).
- **Time-scoped anti-resurrection, never identity-scoped:** scribble (or any
  replay consumer) can re-`INSERT` a deleted row from Kafka history for up
  to 31 days. The guard is an `erased_at` watermark compared against **event
  timestamps** (`timestamp < erased_at`), re-run until quiet. A guard that
  suppressed *any* event from that userid would silently eat the user's new
  study's messages — new data must always flow.
- **Always attests:** whatever it deletes, it files an attestation row.

Whatever the target, it must:

| Store | Action | Latency to “gone” |
|---|---|---|
| `chatroach.messages` rows | `DELETE` | 25h (`gc.ttlseconds`), MVCC gone |
| `chatroach.responses`, `timeouts` | `DELETE` | 25h |
| `states` | **erasure:** row `DELETE`d (bookkeeping lives in `erasures`); **archive:** reduced to thin record | immediate |
| media (`media_asset` rows + `media` objects) | only for researcher-scope; respondent operations touch none (no inbound bytes exist) | immediate |
| Redis state cache | key delete (`clear-state-cache.sh` mechanism) | immediate |
| Kafka | **cannot delete; ages out** | ≤ 31 days |
| scribble re-insert risk | repeat-until-quiet via the `erased_at` watermark (above) | ≤ 31 days verified |
| CRDB backups (GCS) | cannot delete selectively; **documented backup-cycle tail** | ≤ 42 days |
| Loki | audit whether payload fields reach logs; if yes, log hygiene first | ≤ 60 days once clean |
| cold archive (if already archived) | object `DELETE` + manifest row | immediate |

**Attestation.** The `erasures`/`destroy_requests` table (scope, reason,
requester, received, executed, verified after transient-set expiry, who
verified) is the proof — per policy §5.2 the deletion is verified and
documented; the status endpoint reports "complete" only at verification.
Financial records tied to payments (policy: 7-year financial retention) are
pseudonymized, not deleted — Art. 17(3)(b).

### Phase A — the two backlogs, now (do not wait for any of the above)

**A1 — Meta GDPR deletion requests.**

1. Enumerate every pending Meta deletion request (App Dashboard + email).
   Record received-dates; several SLAs are already open.
2. Execute them with the **manual runbook**: resolve the scope → run the
   deletes above by hand (read the identity first — WhatsApp is 90% of live
   traffic, and `planning/multi-platform-plan.md` warns how identity
   resolution behaves for pre-migration rows) → file the attestation →
   **answer Meta** with the confirmation the request expects.
3. Configure the Data Deletion Callback URL so new requests stop
   accumulating unactioned, even if it initially auto-replies "processing"
   and files them.

**A2 — finished projects whose contracts required deletion (VIR-150).**
This is the **one destroy path, scoped to a study, run per contract** — not a
separate process. For every finished project on the contract list: client,
contract, deletion clause (or "none"), project end date, and everywhere its
data lives (`states`, `responses`, `messages`, bails and bail events,
exports, vlab, Loki, backups, local copies) → where the contract offers a
choice, ask the client return-or-destroy → export a copy first if they choose
return → run the destroy operation for the study → confirm in writing what
was deleted, when, and what remains in backups until which date → record the
study's disposition so the standing default (`project_end + N`) picks it up
automatically next time. A2's per-project list is the seed of the per-study
disposition metadata; incident-hold copies are deleted last, on the same
list.

Both backlogs invoke the same operation and file into the same attestation
table. Neither waits for automation, and **neither waits for cold storage** —
while everything is hot, erasure is pure deletion. A1 costs a day; A2 is a
project of weeks and its step 1 ("Make the list") starts today.

## Cold access paths

**Export is the requirement; restore is not.** A restore (re-injecting
archived data into a live database) has no current use — if ever needed, it
is "restore into a scratch DB, never prod," an emergency runbook. The
export design is settled from the exporter seam map (2026-12-08):

- **Archive-source mode in the existing exporter, run as an ops-triggered
  one-off.** The exporter's DB reads live behind ~10 named getter functions;
  everything downstream (vlab-prepro pivot, formatting, storage, keying) is
  pure. A config-gated ndjson-backed getter set — per-user objects iterate
  in userid order, which is already the export's native batch shape — reuses
  every hard-won behavior with no format divergence by construction. One
  contained refactor: split `cnf` into "status DSN" (prod `export_status`,
  so the dashboard still shows the export) vs "data source" (archive).
- **No standing credential:** the archive-source exporter runs as a one-off
  Job (the chart's `_backfill-job.tpl` pattern) under a **read-only service
  account** — get/list only, no delete, no manifest writes — that exists
  solely for this Job template via Workload Identity. The standing exporter
  Deployment never gains archive read, and every read is attributable to an
  `export_status` row ("archive read with no matching export job" is the
  alert).
- **Delivery unchanged:** output lands in the existing exports pipeline —
  owner-prefixed keys, 24-hour presigned links, 2-day bucket lifecycle,
  logged downloads (`documentation/exports-storage.md`).
- **Restore-to-scratch CRDB** stays only as a zero-code fallback — usable
  before the archive-source seam lands — and must be ephemeral,
  single-study, IAM/TLS-gated, destroyed after: a live scratch DB of
  transcripts re-creates the blast radius caretaker exists to remove.
- **Caretaker emitting CSVs itself is rejected** — it would have to mirror
  the vlab-prepro pipeline, its text-format quirks, and the in-flight PII
  masking, forever, in a second language.
- **PII masking of exports is independent downstream work**
  (`fly-export-pii-mask` worktree, needs rebasing onto the batched
  exporter) — tracked separately. One dependency recorded here: when it
  lands, the archive-source mode adopts the same masking seam, so cold
  exports never ship a less-masked product than hot ones.
- **Delivery when the owner's account is gone:** the ops wrapper fetches the
  finished presigned link directly and it goes into the client-facing
  confirmation email — required by VIR-150 anyway. The dashboard path is
  the default; direct handoff is the fallback.
- **Acceptance test (merge condition):** for a still-hot test study, run the
  normal export and the archive-sourced export and require the CSVs to be
  **byte-identical** — this is the proof that the exact-cast-text object
  schema and the per-study companion carried everything the live reads
  would have. Rehearse on vstag first, as with every destructive-adjacent
  change.

**Who reads cold, summarized:**

| Who needs old data | Path |
|---|---|
| Researcher / sponsor (export) | support request → ops runs the one-off archive-source export Job → existing exports pipeline |
| Cohort re-recruitment | query the **thin records** (identity + surveys + `opted_out`) in hot CRDB — no cold access needed. Lists derived from cold *content* require a logged caretaker run |
| IRB / audit | same export flow |
| A forgotten respondent returning | **nothing — fresh start by design.** No automatic restore, ever |
| "Restore" (re-inject into a live DB) | deferred non-requirement; scratch-DB emergency runbook only |

## Architecture — caretaker

**One tool, not two systems.** `caretaker/`, a new small Go module (sibling
of `dean`/`scribble`; the DB/object conventions already live in Go):

```
caretaker destroy  --scope …     [--reason gdpr|contract]
caretaker archive  --scope … | --due
caretaker plan     --scope … | --due     (read-only; always safe)
caretaker verify   <request-id>          (the repeat-until-quiet recheck)
```

- Deployed like dean: a Job for manual/one-off runs, a CronJob for the daily
  planner sweep, both from helm templates; invoked via `devops/` wrapper
  scripts (the migration-runner pattern — IaC rule). **Deliberately
  in-cluster** — the designed-through out-of-cluster alternative and the
  reasons it was rejected are recorded in the blast-radius section, so this
  is not silently relitigated later.
- **The queue is a table** (`destroy_requests`): scope, reason, requester,
  frozen triples, state (`requested → executing → executed →
  pending_quiet → verified`), attestation. All sequencing, retries, and
  audit live table-side; nothing reads Kafka for this work.
- **One DB user (`caretaker`) with exactly the grants it needs** —
  migration-shaped least privilege per the secure-mode pattern
  (migrations 39–43), plus the archive-bucket IAM grants above.
- **`archive` is `destroy` plus an inserted write-and-verify stage**: the
  object must be written and read-back-verified **before** rows delete.
  A run that dies mid-bundle leaves an orphan object (prunable from the
  manifest) and deleted nothing.
- 🔴 **Adding `ARCHIVED` to the state machine is a real chore every state
  list must learn** — botserver-core, the exporter, dashboard-server, the
  alerting configs — or the state goes silently invisible to metrics (the
  cost plan documents the failure mode). The lists-stay-in-sync test is
  this work's acceptance gate.
- Build selectors on `(platform, account_id, user_id)` from day one. Phase B
  (destroy) can start immediately; the **retro-archive backlog** is gated
  on the multi-platform identity gates
  ([`multi-platform-plan.md`](./multi-platform-plan.md)) so the manifest
  keys rows correctly across vintages — and it is a backfill-Job-shaped
  problem: cursor table, batches, resumable, dry-run on vstag first.

## Blast radius, before and after

> **Threat-model assumption — a deliberate choice (2026-12-08):** everything
> in this plan, caretaker and the cold-export Job alike, runs **inside the
> cluster**, so a full Kubernetes admin compromise is total loss —
> **including the archive** — and is out of scope for this plan to defend
> (that tier is defended by RBAC hygiene, cluster-admin access review, and
> audit logs). This was a real decision, not an oversight: caretaker has no
> Kubernetes dependency (its queue is a table, its storage is GCS, its
> writes are SQL), and the designed-through alternative — running it and
> the export Job **outside** the cluster as Cloud Run jobs in the same VPC,
> with Secret Manager credentials, so that cluster compromise would yield
> only the hot window — was **rejected on operational grounds: one control
> plane to guard, not two.** The known consequence is accepted: the
> Kubernetes admin holds the keys to the kingdom. That is life, for now.
> Reopen only if guarding a single admin boundary stops being credible.

What this plan *does* defend is the tier the 2026-12-04 incident actually
exercised: **a compromised pod with its own workload identity, contained.**

Compromise of one production pod / `chatroach` login / `root`:

- **Today:** every conversation of every participant since the beginning,
  unbounded — full transcripts with PSIDs/phone numbers, all studies.
- **After:** conversations of in-flight studies only, each bounded by
  explicit lifecycle deadlines (`recruitment_stopped + G3`, `closed + G1`)
  and per-user `F` early exits. Older data: readable by exactly one service
  identity (caretaker) in exactly one bucket. For DESTROY-disposition
  studies under expired contracts: gone entirely.

The ladder an attacker must climb, and what each rung costs them:

| Capability required | What it yields after this plan |
|---|---|
| any single compromised app pod | hot-window conversations + the roster — cold is structurally invisible |
| deploy/patch a workload with the export Job's read-only SA | cold **read** only; deploy-level capability, loud in GKE audit logs and bucket data-access logs, tied to an `export_status` row |
| run caretaker Jobs (its SA) | full cold access — the admin surface, smallest and most attested |
| full cluster admin | total loss, **including the archive (a deliberate choice — see the assumption above)** — out of scope by acceptance |

Put plainly: archive data moves from **"readable by every service identity
in the cluster"** to **"readable by two admin-run surfaces, both logged."**

And the surface is a dial, not a fixed: the same one-path operation
(`destroy --scope …`) can retire any of it early — a contract's DESTROY
disposition, or a voluntary shrink when the standing surface should be
smaller. Retention is the default; permanence is not.

Stated honestly: the thin records collectively form a permanent
**participant roster** — handles, studies, opt-out bits — persisting hot
until `R`. A full-DB compromise walks away with "every person who ever talked
to us, categorized by study," but no transcripts and no answers. The roster
is inside every destroy/erasure scope, and the bulk-read alarm must watch it
too.

The remainder of the security TODO list is unchanged by this doc and stays
with [`cockroach-secure-mode.md`](./cockroach-secure-mode.md) Phase D
(`verify-full`, enforced NetworkPolicy, retiring `tarot`) — retention is the
control this plan adds, not a substitute for authentication. New alerting
this plan *does* owe (the incident's core lesson, both directions): **alarm
on bulk `messages` reads** via statement statistics, and **alarm on archive
reads with no matching attested job**, so nothing is quiet for four months
again.

## Phase B build brief — caretaker v1

The entry point for whoever builds this is a Linear ticket that points at
this section; everything else needed is here or one hop from here. A fresh
agent should read, in order: `CLAUDE.md` (working rules) → this doc
end-to-end → [`cockroach-secure-mode.md`](./cockroach-secure-mode.md) plus
migrations 39–43 (the grants pattern caretaker repeats) →
[`platform-guess-expiry.md`](./platform-guess-expiry.md) (states are never
inferred from missing data — this governs the tests) →
`documentation/event-envelope.md` + [`multi-platform-plan.md`](./multi-platform-plan.md)
(identity keying and row vintages) → `documentation/secrets.md`,
`devops/README.md`, `documentation/testing.md` (`.env`/secrets, migration
runners, test cluster). Background and motivation: VIR-150 (**private** —
contract names and clauses never enter this public repo; the 2026-12-04
incident doc records why every push runs secret scanning). Then look at
`dean/` and `scribble/` for the shape of a small Go service here, propose
the file layout and migration numbers, and only then write code.

**v1 scope — Phase B of the sequencing below, nothing more:**

- `caretaker/` Go module: `plan --scope …` (read-only: resolve, print the
  frozen triples and planned delete set — always safe), `destroy --scope …`
  (executes only after explicit confirmation of the printed resolution;
  writes the request row **before** deleting), `verify <request-id>`
  (repeat-until-quiet recheck). `archive` is a documented stub.
- Migrations (next free numbers): the `destroy_requests` table (scope,
  reason, requester, frozen triples, state machine, attestation) and a
  grants migration creating a `caretaker` DB user with minimal grants.
- Helm Job template + values, a `devops/destroy.sh` wrapper, DB password
  via the `.env` + `secrets.sh` convention. Rehearse on vstag only;
  nothing runs against production without an explicit human go.
- **Not in v1:** cold storage, the `ARCHIVED` state and state-list updates,
  survey lifecycle fields, the planner cron, export-from-cold, the hermes
  deletion route.

**Rails:** `plan` is always safe; `destroy` is idempotent (a redo deletes
zero rows); the anti-resurrection watermark is **time-scoped** — a test
must prove that messages from the *same user in a new study* always
survive the reinsertion reap; the resolver is pure and unit-tested for
every scope × row vintage, including pre-migration rows whose identity
lives under per-shape names.

**Done when:** every resolver test passes; idempotency re-run deletes
nothing; the reinsertion-reap test passes; the vstag rehearsal is logged
and committed (the `devops/backfill-logs/` pattern); migrations are applied
to vstag only; the documentation pass is committed (this doc's sequencing
row B ticked, a `caretaker/README.md` in the style of `dean/README.md`,
doc-vs-code gaps found along the way recorded).

## Sequencing

| # | Work | Depends on |
|---|---|---|
| **A1** | Meta backlog runbook + callback URL + attestation table | nothing — urgent |
| **A2** | VIR-150 finished-project list: contract clauses, client choices, destroy per contract, written confirmations, dispositions recorded | nothing — urgent; same operation as A1, wider scope |
| **B** | **caretaker v1**: the destroy operation + `destroy_requests`/`erasures` tables + `devops` wrappers + grants + repeat-until-quiet + verification. Manually runnable from day one (A1/A2 use it); the Meta callback becomes just another trigger | nothing — urgent; works entirely on hot data |
| **B½** | Survey lifecycle + disposition: explicit `recruiting → recruitment_stopped → closed` fields on `chatroach.surveys` (migration + dashboard), per-study disposition/deadline metadata (seeded by A2's list), dead-survey inactivity worklist | B (A2 seeds the data) |
| **C** | The archive: bucket + IAM (Terraform), caretaker `archive`/`plan`, per-user + companion object schema, manifest, thin records + `ARCHIVED` state across every state list, replay regression tests (identity-complete: platform, account_id, user_id — the `platform-guess-expiry` class of bug is the one to test for) | B, B½, Tier 2 snapshot checkpointing (`cockroachdb-cost-reduction-plan.md`), multi-platform identity gates |
| **D** | Daily planner cron (live) + export-from-cold (one-off archive-source Job, split-cnf refactor) + the standing `project_end + N` sweep invoking destroy for DESTROY-disposition studies | C |
| **E** | Fold into the cost plan's Tier 4: re-measure `messages`, re-provision smaller PVCs **before 2027-09-22** (commitment end) | C+D |

Notes for implementation:

- Deletion is by **archival job**, not CRDB row-level TTL: the object must be
  written and read-back verified before the row deletes. TTL can still be
  the final backstop on an `expires_at` column.
- Everything lands as numbered migrations + helm values + Terraform per the
  IaC rule; rehearse every destructive step on vstag first (exactly the kind
  of irreversibility the staging gates exist for).

## Open decisions

1. **Numbers** (proposed defaults, per-study overridable): `F` = 180 d ·
   `G1` = 30 d · `G3` = 90 d · `G4` = 90 d · `project_end + N` = 90 d.
2. **Transcripts vs responses at study close:** both cold (proposed), or
   pseudonymized responses kept hot for analytics? Needs the actual IRB
   terms per study.
3. **Which projects are "finished"?** A2's list needs project end dates,
   which live in contracts, not in the platform. Where the authoritative
   per-study disposition/deadline lives until the B½ fields exist (the
   accounting POs, or a stopgap table maintained by hand).
4. **Loki audit:** confirm whether message payload fields reach container
   logs; if yes, log hygiene is a prerequisite for the 30-day erasure SLA.
5. **Do Meta's pending requests name Messenger users only, or also
   WhatsApp-account users?** Determines whether the A1 runbook can lean on
   page-scoped identity alone.
6. The security program tracker (`../security/PROGRESS.md`) predates both
   the incident and the secure-mode work; erasing, retention, and the
   incident all belong in it. That update likely goes in the security repo
   itself.
7. **Related but separate tracks** (not blocking this plan): PII masking of
   exports (`fly-export-pii-mask` rebase); the inbound-media conditional
   (copy step only if that feature is ever built); a cleanup pass for the
   doc drift found during design (stale `chatlog-export-api-findings.md`,
   the `Completed` sample in `exports-storage.md`).

## Related

- [`cockroachdb-cost-reduction-plan.md`](./cockroachdb-cost-reduction-plan.md) — Tier 2 (snapshot checkpointing) and Tier 3 (this plan's predecessor), Tier 4 sizing
- [`cockroach-secure-mode.md`](./cockroach-secure-mode.md) — auth/TLS/least-privilege landed; Phase D remains
- [`platform-guess-expiry.md`](./platform-guess-expiry.md) — why the archived state must be explicit, never inferred
- [`multi-platform-plan.md`](./multi-platform-plan.md) — the identity keying every caretaker selector depends on; gates the retro-archive
- [`planning/inbound-media.md`](./inbound-media.md) — proof that no inbound media bytes exist (and the conditional copy step if ever built)
- `documentation/exports-storage.md`, `documentation/full-messages-export.md` — the export machinery the cold path extends
- `../security/policies/03-data-classification-policy.md` — retention schedule and the 30-day erasure SLA
- VIR-150 (Linear, private) — the finished-project contract-deletion backlog this plan discharges and prevents from recurring
- `documentation/incidents/2026-12-04-dingconnect-key-leak.md` (scrub branch) — the incident shaping the assumptions here
