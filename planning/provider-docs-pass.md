# Provider work: documentation pass before building (handoff, 2026-12-03)

Status: **DONE 2026-12-03** (commits 29a534ed, 9220ff7a, 4e09c2c8, cac134fd on
`feature/vir-124-turn-whatsapp`). Originally: Written at the end of a design conversation so a
fresh session can run it. Do this pass before any Turn / 360dialog / media
build work. Docs only: no code changes.

## Inputs (read these first)

Untracked in the main worktree (`/home/nandan/Documents/vlab-research/fly`,
branch `docs/logging-and-doc-corrections`), to be moved in step 1:

- `planning/provider-scaling.md`: where providers live, edge error contract,
  provider-as-platform rejected, credentials and webhook auth, future
  hermes/message-worker splits.
- `planning/provider-media.md`: the agreed outbound media design.
- this file.

On `feature/vir-124-turn-whatsapp` (worktree
`/home/nandan/Documents/vlab-research/fly-turn-integration`, clean, not pushed):

- `planning/turn-integration.md`, `planning/360dialog-integration.md`,
  `planning/group-whatsapp-onboarding.md`, `documentation/turn-whatsapp.md`
- `planning/media-abstraction.md` (original media design)

Linear: VIR-124 (Turn), VIR-133 (account-level failures, filed 2026-12-03).

## Decisions made 2026-12-02/03 (Nandan)

Record these where step 2 says. Do not re-litigate them.

1. **Hermes stays one deployment** for now. Route profiles (one binary, two
   Helm releases) later if needed. Partner webhook URLs should still go on
   their own host from the start.
2. **message-worker stays one deployment** for now. Later: filtered consumer
   groups on the same `commands` topic, with complement ownership. Not
   per-provider topics.
3. **Platform is the channel, provider belongs to the account**
   (`credentials.details.provider`). Providers live only in hermes,
   message-worker and dashboard-server, and each translates into *its
   platform's* own shape (for WhatsApp and Messenger that is Meta's). Inbound:
   a neutral envelope around the platform's message shape. Outbound commands
   are already neutral (`MessageContent`). Errors: Meta error codes are the
   shared error language only as a stopgap; a provider-neutral error class
   replaces them (planned follow-up, not built). A non-Meta platform gets that
   class, never made-up Meta codes.
4. **Provider credentials are per account in `credentials`,** brought by each
   survey user. No platform-wide connection with any provider.
5. **Hermes authenticates partner webhooks with a token derived from one
   Virtual Lab key,** `HMAC(our_key, account_id)`, in a header (or URL path if
   the provider cannot send custom headers). Replaces the per-account
   `TURN_WEBHOOK_SECRETS` env map. Still to check: whether Turn's webhook
   settings accept a custom header.
6. **Bad provider config stopping hermes from starting is not a concern:** a
   rolling update keeps the old pods serving. Do not build guards for it.
7. **360dialog: route A (direct client).** The group opens its own 360dialog
   account, generates an API key and gives it to us. No partner account. The
   question "is a direct client allowed to hand us its key" is closed: making
   API calls is what the key is for.
8. **Each research group has its own Fly user** and owns its credentials row.
9. **Merging the Turn branch:** the builder of Turn / 360dialog decides when.
   360dialog is built on its own feature branch and worktree, short-lived,
   merged quickly and often.
10. **Media:** as in `planning/provider-media.md`. Per-provider `modes`
    (handle / link) and `handle_ttl`; worker looks up the handle *for the
    number's current provider*; a miss on a handle-only provider is a plain
    error → ERROR → dean retries while the reconciler uploads. `modes` lives
    in one Helm values block shared by both services. Turn TTL is 30 days
    until the live probe says otherwise. Third-party URLs and cross-owner
    assets are out of scope.
11. **Account-level failures** (revoked key, empty balance, locked number,
    stranding of 401s in BLOCKED) are a separate issue: VIR-133.

## Steps

All in `/home/nandan/Documents/vlab-research/fly-turn-integration`. Commit on
`feature/vir-124-turn-whatsapp` as docs-only commits. Do not push.

### 1. Move the plans

Copy `planning/provider-scaling.md`, `planning/provider-media.md` and this
file from the main worktree into the Turn worktree, commit, then delete the
untracked copies in the main worktree.

### 2. Record the decisions in the existing plans

- `planning/turn-integration.md`
  - mark §5a (media) as superseded by `planning/provider-media.md`;
  - decisions log: webhook auth moves to the derived token (decision 5),
    replacing `TURN_WEBHOOK_SECRETS`; the startup failure on malformed secrets
    is acceptable (decision 6); the builder decides merge timing (decision 9).
- `planning/360dialog-integration.md`
  - route A chosen; close the open question about whether it is allowed;
  - keys in `credentials` per survey user;
  - media sections ("Outbound → Media", "Media pre-upload (later)", phase 7)
    point to `planning/provider-media.md`;
  - add one **provider-move runbook**, collecting the steps now scattered in
    the plan: switch Meta conversation routing (free-form sends fail with
    131070 until then), templates do not carry over (132001 until
    duplicated), check the `phone_number_id` is unchanged, credentials row
    update, media reconcile for the account before switching routing
    (`provider-media.md` §6);
  - branch strategy (decision 9).
- `planning/group-whatsapp-onboarding.md`: confirm route A; remove the open
  item about asking 360dialog.

### 3. Fix doc–code mismatches

Found by the media review on 2026-12-02. Describe the code **as it is on the
branch**; planned changes stay in the plans.

| doc | fix |
|---|---|
| `documentation/turn-whatsapp.md` | Turn media actually goes by link: media fan-out to a Turn account calls Graph with the Turn token and fails, so no handle is written; `ErrTurnMediaHandle` only fires when a Meta handle exists for the same account id. Fan-out and reconciler log a failure per asset for Turn accounts. |
| `planning/turn-integration.md` §5a | "unverified that `media_handle` is keyed per account": it is, `(asset_id, account_id)` (migration 24, `mediastore.go`). |
| facebot README | the Turn `/v1/media` mock parses with `express.json()` and records nothing about uploaded bytes. |
| message-worker README, "Media handle layer" | the URL fallback is unconditional; the worker resolves media before it knows the account's provider. |
| dashboard-server README (media) | `endOfLife` turns a NULL `expires_at` into upload time plus the platform TTL ("NULL = never expires" is not available); `media.reconcile.js` and `fanOutHandles` read only `details.access_token`, so the testrunner's Turn row (`details.token`) fails locally with "no access token". |
| dean README | `DEAN_ERROR_INTERVAL` is a window (retry only while `updated` is within it), not a retry interval. |

Verify each against the code before writing; the review was by a subagent.

### 4. Write `documentation/media.md`

Proposed in `planning/media-abstraction.md` §12, never written. Cross-component
feature doc, in the format of the other `documentation/` files:

- the media library: upload, asset, public URL, media-proxy;
- handles: what they are, `media_handle`, fan-out on upload, the hourly
  reconciler (priorities, limits, pruning), TTLs per platform;
- the send path: `resolveMedia`, `mediaresolve.Resolve`, the link fallback,
  `MEDIA_HANDLE_USE`, `MEDIA_HANDLE_MARGIN`, the by-URL log line as the health
  signal;
- how providers fit, today and planned: a short section that points to
  `planning/provider-media.md` for the agreed design and says plainly that it
  is not built.

Current behaviour is ground truth here; the decided design goes in that one
clearly marked section, so the doc stays correct until the build lands and is
then updated.

### 5. Review

Read the full diff against the decisions above before reporting. Report: files
changed, anything in the code that contradicted the plans or this list, and
any new doc gaps found.

## After this pass

Build order is for the builder to decide. Rough shape:
- the live probe (`provider-media.md` §8) before Turn media work;
- 360dialog per `planning/360dialog-integration.md`, on its own short-lived
  branch;
- media per `planning/provider-media.md` §9.
