# Conversation retention, fresh start, and GDPR erasure — plan

**Status:** draft for decision, 2026-12-08. Nothing here is implemented.

**Goals, in one line each:**

1. **Cost** (inherits [`cockroachdb-cost-reduction-plan.md`](./cockroachdb-cost-reduction-plan.md) Tier 3): get
   `messages` — the table that is the cluster — off the hot disks.
2. **Security:** shrink the blast radius of *any* access to the production
   database. A compromised pod, credential, or `chatroach` login exposes
   conversations from a bounded recent window — not the full history of every
   participant forever. Old data is ciphertext under keys the production
   cluster does not hold.
3. **Compliance:** act on GDPR erasure requests — including the **Meta
   data-deletion requests we already receive and are not acting on** — with a
   process that finishes inside the 30-day window promised in
   `../security/policies/03-data-classification-policy.md` §5.2.
4. **Contract compliance (VIR-150, private):** data from finished projects is
   deleted or returned when the contract requires it, with written
   confirmation to the client — and a standing default so the backlog never
   rebuilds. Contract names and clauses stay out of this repository.

These are one mechanism. The same archive-and-delete job serves all four.

## The behavioral change we are accepting

Today's contract (from the cost plan and `replybot`'s replay design): a
respondent can come back at any time and the bot resumes their exact state,
replaying their full history. We are **giving that up for old conversations**:

> If a respondent returns after their data has left CockroachDB — because they
> went quiet past the **fresh-start horizon** `F` (default **180 days**), or
> because a study lifecycle deadline passed — the conversation starts from
> zero. Everything they previously said has left CockroachDB. We retain a
> **thin record** that they talked to us, and (unless the contract says
> destroy) the full history — encrypted, on a separate access plane — until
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
| **Hot** | `chatroach.messages` / `responses` / `states` | live study conversations, `F` window | the services, per-service DB users (secure-mode Phase D grants) |
| **Thin record** | `states` row, reduced | identity key, first/last seen, survey ids, opt-out/blocked flags, `forgotten_at`. **No content, no answers** | services, for opt-out enforcement and re-contact suppression |
| **Cold** | `gs://…-archive/<survey_id>/<platform>/<account_id>/<user_id>.ndjson.gz` | full encrypted history | nobody in production. Break-glass only: human IAM identity, logged, alerted |
| **Expired** | gone | key/manifest destroyed, object deleted | nobody |

Three lifecycle anchors, and one signal that is deliberately **not** a trigger:

| Anchor | What happens to the data |
|---|---|
| **Recruitment stops** | the survey is winding down. Quiet users (no inbound for `F`) go cold immediately; chatty stragglers go cold at `recruitment_stopped + G3` (default 90 d) — *regardless* of how much they message. |
| **Survey closes** | every conversation in the study leaves CRDB at `closed + G1` (default 30 d), no matter how recently anyone messaged. Only the thin records, and what the disposition (below) keeps, survive. |
| **Project/contract ends** | the authoritative deadline (VIR-150): at `project_end + N` the study's data leaves CRDB — **destroyed** if the disposition says so, **cold-encrypted** if not (retention is the default). `N` proposed at 90 days, Open decision 3. |

**Time-of-last-message is a sensor, never a deadline.** No deletion or
archival date may ever be computed as `last_message + N`. A respondent who
keeps messaging us must not extend their data's life — most persistent
messaging is noise (and the cost plan already noted junk/attack `userid`s in
`messages`), so an inactivity-anchored deadline would never arrive for a
chatty study. What inactivity *is* for:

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
| **RETAIN** (default) | the normal lifecycle: hot while live, then cold-encrypted until `R`, then the key and objects are destroyed |
| **DESTROY** (when the contract requires it, or a client asks) | the **one destroy path** below, scoped to the study, run per contract — with one optional step first: export a copy for the client if the contract gives a return-or-destroy choice and they choose return. Export-and-then-destroy is DESTROY with the export step, not a third path. |

The client-facing steps (offer the choice where the contract gives one;
confirm **in writing** what was deleted, when, and what remains in backups
until which date) file through the same attestation table as erasures, so
the two compliance streams share one audit trail. Copies under incident-hold
are deleted last, on the same list.

`messages` (raw transcripts, identifiers in free text) has the least long-term
value and the most sensitivity; `responses` (structured answers) carries the
research value and can live on pseudonymized where a study's IRB asks for
retention. The study-close export may therefore treat them differently — e.g.
transcripts cold + thin record, responses cold + pseudonymized hot for
analytics. Per-study choice, default: both go cold at study close.

## The thin record

The states row is reduced by the archival job — no new table, every service
already knows how to read it:

```json
{
  "forgotten": true,
  "surveys": ["<survey_id>", "…"],
  "opted_out": false,
  "blocked": false,
  "first_seen": "…", "last_seen": "…"
}
```

- `current_state` becomes an explicit machine value: **`FORGOTTEN`**, so an
  inbound message from a forgotten user starts the machine at `START` **by
  explicit state**, enforcing opt-out/blocked first.
- 🔴 **Lesson of [`platform-guess-expiry.md`](./platform-guess-expiry.md):
  forbidden states must be explicit, never inferred from missing data.**
  "Forgotten" is a flag in a row, never "the history came back empty."
  Replays of empty history must not fabricate or guess anything.
- What the thin record preserves, and why it survives even *erasure* (GDPR
  Art. 17(3), legitimate interest / legal obligation): the suppression flags.
  We must not re-contact an erased participant if their number returns.

## Cold storage: kept long, reachable only on purpose

Long-stored and long-accessible are different knobs. The archive keeps the
data for `R`; the design keeps it *unreadable* until someone needs it:

- **Per-study envelope encryption.** Each study's archive job generates a DEK,
  encrypts objects, and stores the wrapped DEK in an `archives` manifest table.
  The DEK is wrapped via **Cloud KMS in a separate GCP project**; **no
  production service account holds `decrypter` on that keyring**. A full
  cluster/pod/bucket compromise yields ciphertext. KMS decrypt on that keyring
  is a break-glass signal: Cloud Audit Logs → pub/sub → alert (the
  incident's lesson — *nothing alerted for months* — applies here in reverse:
  a cold read should page a human).
- **Erasure against cold data needs no key material:** objects are per-user,
  so an erasure is an object `DELETE` (+ manifest update) in the archive
  bucket, which production *can* do — production holds write/list but not
  decrypt. Object versioning stays OFF on the archive bucket so a delete is a
  delete.
- **Manifest, not bucket-listing, is the index:** an `archives` table (survey,
  platform, account_id, user_id, object key, retention-expires-at) drives
  lifecycle, erasure, and the backstop deletion job. A lifecycle rule at
  study-close-plus-`R`-plus-margin is the safety net, not the mechanism.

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
   `FB_APP_SECRET` — same mechanism as `X-Hub-Signature-256`), emits an
   **`ERASE` event** onto the Kafka envelope for that
   `(platform, account_id, user_id)`, and answers Meta immediately with the
   required `{url, confirmation_code}` pointing at a status endpoint.
2. WhatsApp has no callback: Turn/360dialog participants arrive by email/
   support. Until automation, intake is the runbook below. Whether it arrives
   in Kafka or by hand, every path invokes the **same destroy operation** —
   the event is a trigger, not a second deletion mechanism.
3. Status endpoint reports the erasure state from the attestation table.

**Execution — the one destroy path.** Deletion is **one operation with two
scopes**: `destroy --user (platform, account_id, user_id)` and
`destroy --study (survey)` run the same code, differing only in the selector.
A GDPR request, a Meta callback, and a contract disposition are all just
*reasons* to invoke it — none of them gets its own deletion code. So there is
nothing to build twice, and nothing whose behavior differs between the
compliance streams.

- **Manually runnable from day one:** a `devops/` script with a documented
  runbook (the migration-runner pattern — the IaC rule applies). The per-user
  backlogs (A1) and the per-contract deletions (A2) are driven by hand; the
  Meta callback and any future intake become, at most, additional triggers
  that invoke the same operation.
- **Idempotent:** a redo deletes zero rows. It is safe to re-run (Kafka
  redelivery and rebalance included), which is also what the repeat-until-
  quiet loop below needs.
- **Always attests:** whatever it deletes, it files an attestation row — same
  audit trail for Meta, GDPR, and contracts.

Whatever the target (user or study), it must:

| Store | Action | Latency to “gone” |
|---|---|---|
| `chatroach.messages` rows | `DELETE` | 25h (`gc.ttlseconds`), MVCC gone |
| `chatroach.responses`, `timeouts` | `DELETE` | 25h |
| `states` | reduce to suppression-only thin record | immediate |
| media (`MEDIA` bucket + `media_assets`) | `DELETE` rows + objects | immediate |
| Redis state cache | key delete (`clear-state-cache.sh` mechanism) | immediate |
| Kafka | **cannot delete; ages out** | ≤ 31 days |
| scribble/Kafka re-insert risk | 🔴 scribble and any replay consumer can re-`INSERT` a deleted row from Kafka history for up to 31 days. **Erasure is a repeat-until-quiet loop**: re-run until the user's Kafka history has age-out, then final verify. A suppression row consulted before `messages` insert closes the race. | ≤ 31 days verified |
| CRDB backups (GCS) | cannot delete selectively; **documented backup-cycle tail** | ≤ 42 days |
| Loki | audit whether any payload fields reach logs; if yes, log hygiene change first | ≤ 60 days once clean |
| cold archive (if already archived) | object `DELETE` + manifest row | immediate |

**Attestation.** An `erasures` table (request source, identity, received,
executed, verified after transient-set expiry, who verified) is the proof —
per policy §5.2 the deletion is verified and documented. The status endpoint
reports "complete" only at verification.

**What we keep** for an erased user: the suppression thin record
(opt-out/blocked + the fact of erasure). Nothing else. Financial records tied
to payments (policy: 7-year financial retention) are pseudonymized, not
deleted — Art. 17(3)(b).

### Phase A — the two backlogs, now (do not wait for any of the above)

**A1 — Meta GDPR deletion requests.**

1. Enumerate every pending Meta deletion request (App Dashboard + email).
   Record received-dates; several SLAs are already open.
2. Execute them with the **manual runbook**: identify
   `(platform, account_id, user_id)` → run the deletes above by hand (read the
   identity first — WhatsApp is 90% of live traffic, and
   `planning/multi-platform-plan.md` warns how identity resolution behaves
   for pre-migration rows) → file the attestation → **answer Meta** with the
   confirmation the request expects.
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
table. Neither waits for automation.

Erasure requires **no cold storage to exist**. While everything is still hot,
erasure is pure deletion. A1 costs a day; A2 is a project of weeks and its
step 1 ("Make the list") starts today.

## Cold access paths — planned now, simple on purpose

One restore flow serves everyone; it is an extension of the existing export
machinery, not new dashboard surface:

| Who needs old data | Path |
|---|---|
| Researcher / sponsor (export) | support request → **restore operator** (human, IAM-authenticated) runs the KMS-decrypt, drops the per-study/per-user `ndjson` into the **existing exports pipeline** → researcher gets the same presigned-URL (≤7h) + 3-day lifecycle + logged download they use today |
| IRB / audit | same restore flow |
| A forgotten respondent returning | **nothing — fresh start by design.** No automatic restore, ever. This is the simplicity choice: cold data has no read path from production, only from a human |

That is the whole accessibility model: hot reads for the services, a human
restore for everything cold, and nobody — including the platform itself —
reads cold data in passing.

## Blast radius, before and after

Compromise of one production pod / `chatroach` login / `root`:

- **Today:** every conversation of every participant since the beginning,
  unbounded — full transcripts with PSIDs/phone numbers, all studies.
- **After:** conversations of in-flight studies only, each bounded by explicit
  lifecycle deadlines (`recruitment_stopped + G3`, `closed + G1`) and per-user
  `F` early exits + suppression flags. Everything older: ciphertext in a
  bucket the cluster cannot decrypt — and for DESTROY-disposition studies
  under expired contracts, gone entirely.

The remainder of the security TODO list is unchanged by this doc and stays
with [`cockroach-secure-mode.md`](./cockroach-secure-mode.md) Phase D
(`verify-full`, enforced NetworkPolicy, retiring `tarot`) — retention is the
control this plan adds, not a substitute for authentication. New alerting this
plan *does* owe (the incident's core lesson, both directions): **alarm on bulk
`messages` reads** via statement statistics, and **alarm on any cold-bucket
read or KMS decrypt**, so nothing is quiet for four months again.

## Sequencing

| # | Work | Depends on |
|---|---|---|
| **A1** | Meta backlog runbook + callback URL + attestation table | nothing — urgent |
| **A2** | VIR-150 finished-project list: contract clauses, client choices, `destroy --study` per contract, written confirmations, dispositions recorded | nothing — urgent; same operation as A1, wider scope |
| **B** | **The destroy operation**: one `devops/` script + runbook, two scopes (`--user` / `--study`), repeat-until-quiet, attestation, verification. Manually runnable from day one (A1/A2 use it); the Meta callback becomes just another trigger, so no `ERASE`-specific deletion code | nothing — urgent; works entirely on hot data |
| **B½** | Survey lifecycle + disposition: explicit `recruiting → recruitment_stopped → closed` fields on `chatroach.surveys` (migration + dashboard), per-study disposition/deadline metadata (seeded by A2's list), dead-survey inactivity worklist | B (A2 seeds the data) |
| **C** | Fresh-start triggers: archival job (encrypt → object → verify object → delete rows → generate thin record), per-user `F` exit + `recruitment_stopped + G3` and `closed + G1` sweeps, `FORGOTTEN` machine state, replay regression tests (identity-complete: platform, account_id, user_id — the `platform-guess-expiry` class of bug is the one to test for) | B, B½, Tier 2 snapshot checkpointing (`cockroachdb-cost-reduction-plan.md`) |
| **D** | Manifest + restore flow + lifecycle backstop; the standing `project_end + N` sweep invoking the destroy operation for DESTROY-disposition studies | C |
| **E** | Fold into the cost plan's Tier 4: re-measure `messages`, re-provision smaller PVCs **before 2027-09-22** (commitment end) | C+D |
| **E** | Fold into the cost plan's Tier 4: re-measure `messages`, re-provision smaller PVCs **before 2027-09-22** (commitment end) | C+D |

Notes for implementation:

- Deletion is by **archival job**, not CRDB row-level TTL: the object must be
  written **and read-back verified** before the row deletes. TTL can still be
  the final backstop on an `expires_at` column.
- Objects are per-user under a per-study prefix (the cost plan's
  `userid=X.ndjson.gz` shape); the manifest maps identities to keys. Rows
  archived before hermes stamped the normalized identity fields carry the
  account only under the per-shape name (`scribble/README.md`) — the manifest
  must key on what the envelope actually has, per row vintage.
- Everything lands as numbered migrations + helm values per the IaC rule;
  rehearse the whole erasure and fresh-start flow on vstag first (it is
  exactly the kind of irreversibility the staging gates exist for).

## Open decisions

1. **`F` = 180 days?** Long enough for realistic follow-up windows; shorter is
   cheaper and safer, longer serves slow studies. Per-study override exists
   either way. Same question for the lifecycle graces (`G1` = 30 d,
   `G3` = 90 d) and the survey-death sensor window (`G4` = 90 d).
2. **Transcripts vs responses at study close:**
   default both cold, or keep pseudonymized responses hot for analytics?
   Needs the actual IRB terms per study — nothing else gates Phase C/D shape.
3. **The standing default `project_end + N` (VIR-150 step 6):** `N` = 90 days?
   Smaller than the study-close grace total, since a project is fully over.
4. **Restore logistics:** who is the restore operator (Nandan, or a delegated
   study team member with their own IAM identity — never a production
   service account)?
5. **Loki audit:** confirm whether message payload fields reach container
   logs; if yes, log hygiene is a prerequisite for the 30-day erasure SLA.
6. **Do Meta's pending requests name Messenger users only, or also
   WhatsApp-account users?** Determines whether the Phase A1 runbook can lean
   on page-scoped identity alone.
7. **Which projects are "finished"?** A2's list needs project end dates, which
   live in contracts, not in the platform. Decide where the authoritative
   per-study disposition/deadline lives until the B½ fields exist (the
   accounting POs, or a stopgap table maintained by hand).
8. The security program tracker (`../security/PROGRESS.md`) predates both the
   incident and the secure-mode work; erasing, retention, and the incident all
   belong in it. That update likely goes in the security repo itself.

## Related

- [`cockroachdb-cost-reduction-plan.md`](./cockroachdb-cost-reduction-plan.md) — Tier 2 (snapshot checkpointing) and Tier 3 (this plan's predecessor), Tier 4 sizing
- [`cockroach-secure-mode.md`](./cockroach-secure-mode.md) — auth/TLS/least-privilege landed; Phase D remains
- [`platform-guess-expiry.md`](./platform-guess-expiry.md) — why every “user forgotten” path must be explicit
- `../security/policies/03-data-classification-policy.md` — retention schedule and the 30-day erasure SLA
- VIR-150 (Linear, private) — the finished-project contract-deletion backlog this plan discharges and prevents from recurring
- `documentation/incidents/2026-12-04-dingconnect-key-leak.md` (scrub branch) — the incident shaping the assumptions here
