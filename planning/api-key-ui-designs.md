# API keys page — UI/UX design options

Status: **DECIDED — Option C, BUILT** (2026-12-06). Designs the **API-keys
half** of `planning/credentials-and-api-keys.md` Phase 1 (§1.4, §1.5,
findings H1/H2/L2), now shipped on `feature/credentials-phase0`. Two things
changed at the kickoff after this doc was written: §1.4's preset mappings are
**superseded by the role structure** (plan §4.5 — Full study management /
Read-only / Custom / Full access, everything-but-auth as the default), and
every §7 open question is decided (see there). Connected services /
credentials UI is out of scope except where an option says how it would
later be accommodated — under C, the services card ships at today's fidelity
and is replaced by the Phase 2 management plane.

Decisions folded in since drafting: no reveal-modal acknowledgement checkbox
(copy + one-time warning only); roll renamed **rotate** with no grace period;
**no legacy key support** — every `api_token` row is deleted at the Phase 1
cutover, so there are no legacy rows, no Replace flow, and no `kind` field
anywhere below; expiry fixed at **365 days** with no select (plan §4,
2026-12-06).

Audited against the client as of 2026-12-06: `src/root.js` (routing),
`src/components/Navbar/Navbar.js` (nav), `src/containers/ApiKeys/ApiKeys.js`
(current mint UI), `src/containers/Accounts/Accounts.js` (Connected Accounts),
and the visual language of `Media`, `MessageTemplates`, `Tickets`,
`BailSystems`.

---

## 0. What Phase 1 gives the UI (the contract we design against)

From the plan §3 Phase 1:

| Call | Behaviour |
|---|---|
| `GET /auth/api-keys` | Own keys (v2 only — the cutover deletes every legacy `api_token` row). Never returns the secret. |
| `POST /auth/api-keys` `{name, scopes}` | Mint. Expiry is fixed at 365 days (plan §4, decided 2026-12-06). Secret appears **once** in the 201 body. |
| `PATCH /auth/api-keys/:public_id` `{name?, scopes?}` | Rename / **narrow-only** scope edit. |
| `POST /auth/api-keys/:public_id/rotate` | New secret on the same row — name, scopes, `public_id` unchanged. Secret once. |
| `DELETE /auth/api-keys/:public_id` | Soft revoke (`revoked_at`). |

Row shape the UI can assume: `public_id`, `name`, `scopes[]`, `created_at`,
`expires_at`, `last_used_at`, `revoked_at`. There is no `kind` field — the
cutover deletes every legacy `api_token` row, so the list is v2 only and
every row has the full field set. Errors are
`{error: {message, code}}` (§1.6 invariant 7).

---

## 1. Shared design language (all options)

These decisions are identical across options; options differ only in page
architecture (§2–§4). Everything below is written to be buildable as
reusable pieces (`KeyTable`, `CreateKeyModal`, `RevealKeyModal`,
`RotateModal`) so any option can later become the API-keys *section* of
the plan's §1.5 Access page without a rewrite.

### 1.1 Conventions matched (from Media / MessageTemplates / Tickets / BailSystems)

- Page shell: `<Layout><Content style={{ padding: '30px' }}>` + `<h2>` title +
  `Card` sections. Fluid width (like Media/Templates), **not** the fixed
  `width: 800` of `Accounts.js` — the key table needs the room.
- Table: antd `Table`, `rowKey`, per-column `render` + `sorter`,
  `pagination={{ pageSize: 20 }}`, custom `locale.emptyText` with an inline
  action link (MessageTemplates pattern), actions column `width: 200`.
- Destructive action: `Popconfirm` + `okButtonProps={{ danger: true }}` +
  danger link button (MessageTemplates/BailSystems pattern).
- Feedback: `message.success` / `message.error` toasts for action outcomes;
  **persistent `Alert`** inside forms/modals for failures the user is about to
  fix (Media `UploadError` pattern — a toast that vanishes mid-fix is the L1
  bug class); `Alert` + Retry button for page-load failure (Tickets pattern).
  **No `alert()` anywhere** — that is finding L2's fix.
- Copy-to-clipboard: `Typography.Text copyable` with `tooltips` and an
  `onCopy` → `message.success` (Media `renderUrl` pattern), rendered `code`
  style for monospace.
- Status tags: antd `Tag` with `color` + optional icon, `Tooltip` for the
  detail that doesn't fit (MessageTemplates `statusCell` pattern).
- Loading: shared `Loading` component; responsive: `Grid.useBreakpoint` where
  a split layout exists (Tickets pattern).
- API calls: `api.fetcher({ path, method, body })`. On failure
  `wrapApiResponse` throws `new Error(raw body text)`, so error extraction
  needs a `parseApiError`-style helper. Media has one but it is
  container-local (`containers/Media/format.js`); the new page gets its own
  `containers/ApiKeys/format.js` (pure: parse, rank, relative-time, badge
  derivation) with a `format.test.js`, matching the repo's
  pure-module-next-to-container testing convention.

### 1.2 The key table (shared row grammar)

Columns (option A/C layout; B reorders — see §3):

| Column | Content |
|---|---|
| **Name** | Plain text. |
| **Key** | `<Text code copyable>` of the public id handle `fly_k7Q2mX9a` (public id only — never the secret; it isn't in the list response anyway). Tooltip: full handle + "This id identifies the key; it is not the secret." |
| **Scopes** | One small `Tag` per scope, first 3 shown then `+N` with `Tooltip` listing the rest. `["*"]` renders as a single explicit `<Tag color="red">Full access</Tag>` — power is badged, never implied (§1.6 invariant 3; fixes H1's invisibility). |
| **Created** | `toLocaleDateString()` (Media/Templates pattern). |
| **Last used** | Relative: "3 h ago", "2 d ago", "never" (`Text type="secondary"`). |
| **Expires** | "in 61 d" (absolute date in Tooltip). `in < 14 d` → `<Tag color="orange">Expires in Nd</Tag>` replacing the text. Expired → `<Tag color="volcano">Expired 3 d ago</Tag>`. |
| **Actions** | `Rotate · Revoke` (small link buttons, `Space`). Expired keys keep both (revoke = tidy history; open question 3). |

### 1.3 Problem-first ordering and badges (shared, pure logic)

Default sort is a **severity rank**, computed by a pure function in
`containers/ApiKeys/format.js` (testable, no clock — takes `now`):

| Rank | Condition | Badge |
|---|---|---|
| 0 | scopes `["*"]` | `red` "Full access" |
| 1 | expires within 14 d (and not expired) | `orange` "Expires in Nd" |
| 2 | expired | `volcano` "Expired" |
| 3 | never used, or unused > 30 d | default grey "Unused 30d+" / "Never used" |
| 4 | healthy | — |

Ties break by `created_at` desc (newest first). Every column keeps its own
antd `sorter` so the user can escape the problem-first order; a small
`Text type="secondary"` line above the table (MessageTemplates pattern)
explains: *"Keys that need attention are listed first: full-access,
expiring, unused."*

### 1.4 Create flow (shared modal — replaces the current KVLinkModal page)

Route-independent antd `Modal` (not the custom `LinkModal`, which has an
`alert()` in it and no layout for three fields), triggered by a
`+ New key` button in the Card `extra` (MessageTemplates `New Template`
pattern).

Wireframe:

```
┌─ Create a new API key ──────────────────────────────┐
│                                                     │
│  Name        [ hpv-agent                      ]     │
│              (server enforces per-user uniqueness   │
│               among your active keys)               │
│                                                     │
│  Scope       (•) Agent — surveys                    │
│              ( ) Read-only                          │
│              ( ) Custom…                            │
│              ( ) Full access — not recommended      │
│                                                     │
│  ┌ only when Custom… ────────────────────────────┐  │
│  │ Scopes  [ surveys:read ×  surveys:write ×  + ]│  │
│  │         (Select multiple, grouped by resource;│  │
│  │          write implies read)                  │  │
│  └───────────────────────────────────────────────┘  │
│  ┌ only when Full access ────────────────────────┐  │
│  │ ⚠ Alert (warning): A full-access key can do    │  │
│  │ everything you can, including mint and revoke  │  │
│  │ other keys. Prefer a scoped key.               │  │
│  └───────────────────────────────────────────────┘  │
│                                                     │
│  Expires in 365 days (fixed — no select)              │
│                                                     │
│                         [ Cancel ]  [ Create key ]  │
└─────────────────────────────────────────────────────┘
```

- Presets (proposed mapping — open question 3):
  - **Agent — surveys** → `surveys:read, surveys:write, responses:read,
    exports:write, media:read, media:write` (covers MCP survey tools + media;
    `/typeform` already rides on `surveys`).
  - **Read-only** → `surveys:read, responses:read, exports:read, media:read,
    templates:read, users:read, platform:read`.
  - **Custom…** → grouped `Select mode="multiple"` over resource ×
    read/write. `auth:*` is excluded from every preset and from Custom
    (§1.4: no `auth:*` MCP tools / least surface — the boundary is that
    `auth:write` is only ever human-granted); `*` is only reachable via the
    Full access preset, so it is always a deliberate, badged choice.
  - **Full access — not recommended** → `["*"]` + the warning Alert. The radio
    label itself carries the warning so it is read *before* selecting.
- Expiry is not a control: every key lives **365 days, fixed** (plan §4,
  decided 2026-12-06). The modal states it as text so nobody wonders what
  to pick.
- **Name collision** (400 from the server): the modal shows a persistent
  `error` Alert above the form — "A key named `hpv-agent` already exists.
  Revoke it first or choose another name." — staying on screen while the user
  edits (Media `UploadError` pattern; not a toast). The server's message is
  shown verbatim via the `parseApiError` helper, per the plan's
  specific-errors philosophy.

### 1.5 Reveal modal (shared — the L2 fix)

Shown immediately after a successful create (and after a rotate). antd `Modal`
with `closable={false}`, `maskClosable={false}`, `keyboard={false}` — dismissal
is only via `Done`, so an accidental click outside can't lose the key. Fixes
the current screen's defects at once: no copy mechanism and (on v2) no owner
email in the token to leak.

```
┌─ Your new API key ──────────────────────────────────┐
│                                                     │
│  ⚠ Alert (warning): This is the only time you'll    │
│  see this key. If you lose it, you'll have to       │
│  rotate it or create a new one.                     │
│                                                     │
│  ┌───────────────────────────────────────────────┐  │
│  │ fly_k7Q2mX9aB3nR8vT2qL5wY9cX1dF4gH6jK7mN8pQ0rS│  │
│  │                                     [Copy] ⧉  │  │
│  └───────────────────────────────────────────────┘  │
│   (Text code, word-break, copyable — Media URL      │
│    pattern; Copy → message.success "Key copied")    │
│                                                     │
│  Scope: surveys:read, surveys:write                 │
│  Expires: 2027-12-06 (in 365 days)                   │
│                                                     │
│  (Done is always enabled — losing a key is cheap:   │
│   rotate or recreate mints a new one)               │
│                                                     │
│                              [ Done ]               │
└─────────────────────────────────────────────────────┘
```

- No acknowledgement checkbox: a lost key is recoverable by rotating or
  recreating it, so gating `Done` adds friction without adding safety. The
  one-time warning plus an unmissable copy affordance is the whole contract.
  No `alert()`s.
- Copy uses `Text copyable` with `onCopy` → `message.success('Key copied —
  paste it into your agent config')`; the copy affordance is both the inline
  `copyable` icon and the whole-key block being clickable, so there is no way
  to miss it.
- After Done: `message.success('API key hpv-agent created')`, list refresh,
  the new row is at the top of the problem-first sort if it carries a badge,
  otherwise sorted in.

### 1.6 Rotate flow (shared modal)

From a row's `Rotate` action:

```
┌─ Rotate "hpv-agent" ────────────────────────────────┐
│                                                     │
│  Rotating gives this key a brand-new secret. The    │
│  name, scopes, and id stay the same.                │
│                                                     │
│  The old secret stops working immediately. If a     │
│  script uses this key and you can't update it       │
│  right away, create a second key instead and        │
│  revoke this one later.                             │
│                                                     │
│                      [ Cancel ]  [ Rotate key ]     │
└─────────────────────────────────────────────────────┘
```

- Confirm → `POST /rotate` → **reveal modal (§1.5)** for the new secret (it
  is shown once, same rules), then list refresh.
- Failure (400/other): persistent `error` Alert inside the modal with the
  server's message.

### 1.7 Revoke flow (shared)

`Popconfirm` on the row's `Revoke` (MessageTemplates delete pattern):

```
        ┌──────────────────────────────────────────┐
  Revoke│ Revoke "hpv-agent"?                      │
        │ It stops working within a minute — any   │
        │ script or agent using it will get 401s.  │
        │                                          │
        │              [Cancel]  [Revoke] (danger) │
        └──────────────────────────────────────────┘
```

- The copy states the bound (§1.6 invariant 5 / L4): "stops working within a
  minute" — matching the 30 s cache reality in researcher terms, exactly as
  `documentation/agent-api.md` already phrases it.
- Confirm → `DELETE` → `message.success('hpv-agent revoked')` → refresh.
  Failure → `message.error` with the server message.

### 1.8 Empty and edge states (shared)

| State | Presentation |
|---|---|
| No keys at all | antd `Empty` in the table with: "No API keys yet. Create one to connect a script or AI agent — see [Connecting an Agent](https://vlab.digital/docs/agents/)." + a `type="link"` "Create your first key" pointing at the create modal (MessageTemplates emptyText pattern). Note: this is **everyone's** state on cutover day — legacy keys are deleted, not migrated, so the empty state is the first thing every researcher sees. |
| Page-load failure | Full-page `error` Alert + Retry button (Tickets pattern). |
| Name collision on create | Persistent Alert inside the modal (§1.4). |
| Narrow-only PATCH failure (user tried to widen) | `message.error` with the server's message ("scopes can only be narrowed…"); the local row reverts to server state on refresh. Offered via a scope-edit affordance only in option B (§3); A/C defer scope editing entirely in v1. |
| Expired key | Stays in the table with the `Expired` volcano tag, rank 2, actions `Rotate · Revoke` (open question 3). |
| Revoked keys | Not shown by default. Option A: a "Show revoked" text toggle above the table reveals them as dimmed rows (no actions). Option B: a separate tab. Option C: same as A. |

### 1.9 Responsive (shared)

- Table `scroll={{ x: 960 }}`, actions column `fixed: 'right'`, so the table
  scrolls horizontally on narrow viewports instead of crushing columns.
- Modals are width-capped (`width: 520`) and the key block `word-break`s
  (Media URL pattern) so a 60-char secret wraps rather than overflows.
- Option B's split uses `Grid.useBreakpoint` exactly as Tickets does
  (`isSplit = !!screens.lg`).

---

## 2. Option A — "API keys" single-table page (closest to current language)

A dedicated page in the exact visual grammar of Media / MessageTemplates:
one heading, one Card, one table, one primary button. Nothing structurally
new for a returning researcher to learn; all the newness is in the row
grammar and the modals (§1), which are shared by every option anyway.

**Placement + navigation.** Route `/api-keys` (exact, `PrivateRoute`, in
`root.js`). New Navbar item **"API Keys"** between Support and the Logout
button. The "Fly API Keys" section is removed from `Accounts.js`
(`accountConfs`) — that entry is where H1/H2 lived — and `/connect/api-keys`
becomes a redirect to `/api-keys` so old links (the agent docs page links
nearby paths) don't 404. Connected Accounts stays at Home untouched.

```
┌ Navbar ───────────────────────────────────────────────────────────────────────┐
│ Home  Surveys  Bails  Media  Message Templates  Support  API Keys    [Logout] │
└───────────────────────────────────────────────────────────────────────────────┘
 Content (padding 30px)

 API keys
 ┌─ Card: Your API keys ────────────────────────────── [+ New key] ─┐
 │                                                                  │
 │ Keys that need attention are listed first: full-access,         │
 │ expiring, unused.                                    [Show revoked] │
 │                                                                  │
 │ ┌ Table (rowKey=public_id) ────────────────────────────────────┐ │
 │ │ Name           Key            Scopes       Created Last used Expires  │⎵│
 │ │ ─────────────────────────────────────────────────────────────────────│ │
 │ │ hpv-agent      fly_k7Q2mX9a⧉  surveys:write 2026-11-02 3 h  in 61 d   │ │
 │ │                                +2 more                             │ │
 │ │ export-cron    fly_aB93kQ2m⧉  exports:read  2026-10-01 40 d [Unused  │ │
 │ │                                                ago      30d+]        │ │
 │ │ dying-script   fly_Zz04pLm2⧉  responses:…  2026-06-30 1 d  [Expires  │ │
 │ │                                                         in 12 d]     │ │
 │ │                                                (actions, fixed right) │ │
 │ │                     Rotate · Revoke    │ Rotate · Revoke    │ …     │ │
 │ └──────────────────────────────────────────────────────────────┘ │
 │                                                      pagination (20/page)│
 └──────────────────────────────────────────────────────────────────┘
```

**What it serves best.** H1 and H2 directly (scoped mint + a list/revoke
surface), the §1.5 table spec almost verbatim, and the §1.6 invariants
(badged power, stated revoke bound, one-time secret with copy + warning).
Fastest to build and review; the row grammar (§1.2–1.3) is 80% of the work
and is reused by B and C unchanged.

**What it strains.** It is deliberately *not* the §1.5 "Access" page — at
Phase 2 the connected-services section either lands on Home (two pages
holding one conceptual surface) or this page grows a second Card (a small
rename to "Access", route stays). Navbar gains a 7th item, which is close to
crowded on smaller widths. Scope narrowing (PATCH narrow-only) has no
first-class affordance — it's rotate-or-revoke in v1 — which is honest for
Phase 1 but leaves the PATCH endpoint UI-less (acceptable: plan §1.4 makes
narrowing an edge, not a flow).

---

## 3. Option B — guided layout: attention banner + tabs + detail drawer

A more opinionated information architecture for people who *don't* think
about keys often: the page opens with a summary of what needs action, splits
live keys from dead ones into tabs, and moves everything secondary (full
scope list, history fields, rename, narrow scopes) into a per-key Drawer so
the table stays four columns wide even with many keys.

**Placement + navigation.** Same as A: route `/api-keys`, Navbar "API Keys",
the old `Accounts.js` "Fly API Keys" section removed,
`/connect/api-keys` redirects.

```
 Content (padding 30px, split ≥lg like Tickets)

 API keys
 ┌─ HealthCard-style summary strip (only when something needs attention) ────┐
 │ ⚠ 2 keys need attention: 1 key with full access · 1 expires within 14    │
 │   days                                           [Review the first one]   │
 └───────────────────────────────────────────────────────────────────────────┘
 ┌─ Card ────────────────────────────────────────────────────────────────────┐
 │  [ Active (3) ]  [ Revoked & expired (2) ]              [+ New key]      │
 │                                                                           │
 │  Active tab:                                                              │
 │  ┌ Table (4 columns + status) ────────────────────────────────────────┐   │
 │  │ Status      Name          Key            Last used    Expires       │   │
 │  │ [Full acc.] hpv-agent     fly_k7Q2mX9a⧉  3 h ago      in 61 d       │   │
 │  │ [Unused     export-cron   fly_aB93kQ2m⧉  40 d ago     in 34 d       │   │
 │  │  30d+]                                                        │   │
 │  │ [Expires    dying-script   fly_Zz04pLm2⧉  1 d ago      [in 12 d]    │   │
 │  │  in 12 d]                                                     │   │
 │  └──────────────────────────────────────────────────────────────────┘   │
 │  (row click → Drawer; Rotate/Revoke live in the Drawer AND as inline     │
 │   buttons on the row — the drawer is not a toll booth)                   │
 │                                                                           │
 │  Revoked & expired tab: dimmed rows, Name/Key/Created/Ended, no actions  │
 └───────────────────────────────────────────────────────────────────────────┘

 Drawer (width 420, on row click):
 ┌─ hpv-agent ────────────────────────────────────────────┐
 │  fly_k7Q2mX9a  (copyable)        created 2026-11-02    │
 │  Expires 2027-02-01 (in 61 d)                          │
 │  Last used 3 h ago                                     │
 │                                                        │
 │  Scopes                                                │
 │  [surveys:read] [surveys:write] [responses:read]       │
 │  [exports:write] [media:read] [media:write]            │
 │                                    [ Narrow scopes ]   │
│                                                        │
 │  ─ Narrow scopes ─ (inline form, PATCH)                │
 │    [surveys:read ×] [surveys:write ×]  +     [Save]    │
 │    (only removals accepted; a wider selection shows    │
 │     "scopes can only be narrowed" inline)              │
 │                                                        │
 │  [ Rotate key ]  [ Revoke key ]                        │
 └────────────────────────────────────────────────────────┘
```

- The summary strip borrows the HealthCard idea (StatesExplorer): findings
  arrive resolved, counts collapsed to one line, with a link that sorts/filters
  to the offending row. It is the "problem-first" principle promoted from a
  sort order to a headline.
- Tabs answer the revoked-keys question structurally: Active counts, dead
  keys are one click away but never noise.
- The Drawer is the only place that gives PATCH narrow-only a real UI:
  the scope editor can only *remove* tags (adding shows the inline
  "can only be narrowed" message — the client pre-states the server's rule
  rather than waiting for the 400).
- Rename (PATCH name) also lives in the Drawer, as a small edit affordance
  next to the title.

**What it serves best.** Users with many keys and long memories of old
scripts; the PATCH endpoint gets a first-class, safe UI; revoked history is
designed-in rather than bolted on. Scales best toward Phase 4's
per-item history view over `credential_events` (the Drawer is where that
lands later).

**What it strains.** It is the most code: tabs, drawer, inline scope editor,
summary strip — each a new pattern for this codebase (drawers and tabs appear
nowhere in the client today). The summary strip duplicates information the
table's sort already communicates, and it must be kept honest (strip vs rows
vs badges) or it becomes noise. Two interaction paths for every action
(row buttons + drawer) is more surface to test with no testing library that
renders. For a fleet of mostly <10 keys per researcher (the 30-key user is
one person), it is arguably over-built.

---

## 4. Option C — the §1.5 "Access" page, embraced now

One page, two sections, exactly as the plan's §1.5 draws it — shipped at
Phase 1 with the API-keys section fully built and a connected-services
section at *today's* fidelity (a restyled Connected Accounts), ready to
absorb Phase 2's metadata without another rearchitecture.

**Placement + navigation.** Replaces Home: route `/` (App renders the Access
page), Navbar item renamed **Home → Access** (still first). No new nav item;
net nav count unchanged. `/connect/api-keys` redirects to `/#api-keys` (or
the page anchors to its keys section).

```
 Content (padding 30px)

 Access
 ┌─ Card: API keys ──────────────────────────────── [ + New key ] ──────────┐
  │  (identical table + toggle as Option A — §1.2/1.3/1.8)                  │
 └──────────────────────────────────────────────────────────────────────────┘
 ┌─ Card: Connected services ────────────────────────────────────────────────┐
 │  Type            Label           Account          Connected   Actions     │
 │  ─────────────────────────────────────────────────────────────────────    │
 │  WhatsApp        +1 541-920-…    1203867182…      2026-09-02  Connect     │
 │  Messenger       Virtual Lab HP  1029384756…      2026-08-14  Connect     │
 │  Reloadly        topups          —                2026-05-01  Connect     │
 │  Secrets         payment-pin     —                2026-05-01  Add         │
 │                                                                          │
 │  (Phase 1 fidelity: today's data only — no •••• hint, no last-updated,   │
 │   no Replace secret / Disconnect. Each row is today's Accounts entry     │
 │   as a table row; "Connect" links to the existing /connect/* flows.)     │
 │  (info Alert:) Manage Typeform, Facebook and WhatsApp connections in    │
 │  the cards above — richer management arrives with each provider.        │
 └──────────────────────────────────────────────────────────────────────────┘
```

- The keys section is Option A's Card verbatim — §1's shared components make
  A and C the same build for the keys half; the difference is purely where it
  lives and what sits under it.
- The services section is deliberately **honest about Phase 1**: it renders
  what `GET /credentials` can return today (type, label, account id,
  connected date) and defers `••••a1b2`, last-updated, Replace-secret and
  Disconnect to Phase 2, where the API for them exists. A muted
  `Text type="secondary"` note under the card says so.
- Typeform appears here (today it appears nowhere — §2 table), as a
  connected row with just "Connected <date>".

**What it serves best.** The plan's stated end state, one surface to
bookmark, and the two-lifecycles story told in one place ("keys get *into*
Fly, services get *out* of Fly"). No future migration of the nav; Phase 2
fills in a section rather than moving one. The single mental model —
"everything that grants access lives on Access" — is the best long-term
answer to the conflation the plan opens with.

**What it strains.** It half-designs the out-of-scope half: a
connected-services table with no actions is a restyle of the current page
wearing the end state's clothes, and reviewers may read it as a promise
Phase 1 can't keep. It also *buries the lede*: the security lift of Phase 1
is the keys section, and putting it first of two cards on the Home page
makes it share attention with a section that didn't change. And it couples
the two phases' review cycles — a keys bug fix now touches the page that
Phase 2 will also be editing.

---

## 5. Decision

**Option C — build the §1.5 "Access" page now** (decided 2026-12-06). The
API-keys card ships fully built from §1's shared components; the
connected-services card renders today's Connected Accounts rows at today's
fidelity and is replaced by the Phase 2 management plane. No interim
`/api-keys` route, no nav item to retire later, no page migration when
Phase 2 lands.

The drafting recommendation was A (structured for C), on the grounds that
C pays for its layout with a half-true services section and coupled
Phase 1/2 review cycles. The decision accepts both tradeoffs knowingly:

- The services card states its own limits (the "richer management arrives
  with Phase 2" note), so it reads as staging, not as a broken promise.
- The security lift (H1/H2/L2) lives entirely in the shared §1 layer and
  is identical in A and C — only the mount point differs, and `/` is where
  the plan's end state always wanted it.
- The coupled-review concern is real but bounded: Phase 2 replaces the
  services card wholesale; the keys card's code doesn't move.

## 6. Comparison at a glance

| | A: table page | B: tabs + drawer | C: Access page |
|---|---|---|---|
| Phase-1 plan fit (§1.5 keys table) | verbatim | verbatim + extras | verbatim |
| New patterns introduced | none | Tabs, Drawer, summary strip | none (reuse of Accounts content) |
| PATCH narrow-only UI | deferred | first-class | deferred |
| Revoked keys | toggle | dedicated tab | toggle |
| Path to Phase 2 (services) | move Card to Access page | move Card + keep drawer | already there |
| Build size | S | L | M |
| Nav churn | +1 item now, −1 later | +1 item now, −1 later | rename Home now |

## 7. Open questions for the human

All decided 2026-12-06 (Phase 1 kickoff; recorded in
`planning/credentials-and-api-keys.md` §4.5–6):

1. **Revoked keys by default — RESOLVED**: hidden behind a "Show revoked"
   text toggle, revealed as dimmed rows with no actions. The list endpoint
   returns revoked rows; the client filters.
2. **Preset scope definitions — SUPERSEDED**: the "Agent — surveys" and
   "Read-only" mappings above were guesses and are replaced by the role
   structure (plan §4.5): *Full study management* = read+write on all nine
   non-auth resources (the default), *Read-only* = the nine reads, *Custom…*
   with `auth:*` excluded, *Full access* = `["*"]`. The table's Scopes cell
   additionally badges the study set as one tag.
3. **Rotate on an expired key — RESOLVED**: allowed, and rotate re-arms the
   same row for a fresh 365 days. Revoked keys refuse every mutation except
   revoke.
4. **`/connect/api-keys` backwards compat — RESOLVED**: the redirect to
   `/#api-keys` is enough for in-repo links, and the external docs
   (`vlab.digital/docs/agents/`, `…/api/authentication.md`) are updated in
   the same phase.
5. **Expiry-policy echo — resolved** (plan §4, 2026-12-06): one fixed
   365-day lifetime, shown as text, so there is no UI copy to keep in step
   with a policy.

## 8. Gaps between docs and code noticed (for a follow-up doc pass; not edited)

Per CLAUDE.md, recorded here rather than fixed:

- **`dashboard-client/README.md` "Key Containers" omits the connect-flow
  containers** — `Accounts`, `ApiKeys`, `FacebookPages`, `WhatsAppEmbedded`,
  `Reloadly`, `Secrets` are all routed pages in `root.js` but absent from the
  README's container list; nor does the README document `root.js` routing or
  the `Navbar` as the nav-registration point. A new `/api-keys` route will
  make this section stale-er.
- **`ApiKeys.js` confirmed to match the plan's H2/L2 findings, plus more**:
  the `?key=` "(update)" path renders a disabled form and `alert('Nothing to
  do here for now...')`; there is a leftover
  `console.log("how's this? now finish")`; `KVLinkModal`/`LinkModal`'s
  failure path is `alert('Oops, something went wrong: …')` — the shared modal
  component diverges from the `message.*` convention used by Media/Templates.
  `App.js` also `alert()`s on user-creation failure.
- **Two ad-hoc API-error parsers exist** — `containers/Media/format.js`
  `parseApiError` and an inline `JSON.parse(err.message).error` in
  `Tickets.js` — because `fetcher.js#wrapApiResponse` throws the raw response
  body as `err.message`. The README documents the fetcher but not the
  error-parsing convention; the new page will add a third copy unless the
  helper is promoted (worth doing in Phase 0/1, noted for the implementer).
- **The current mint posts to `/auth/api-token` with `{name}` only** (H1) —
  consistent with the plan; noted only to confirm the plan's audit is still
  accurate against `origin/main` as of today.
- **`Accounts.js` fixed `width: 800`** — the client has no documented
  responsive convention; Tickets' `Grid.useBreakpoint` split and Media's
  fluid layout are the two competing patterns. The README's Component
  Patterns section could state which is canonical before this page picks one
  (it picks fluid, per Media).
- **Plan §5's doc corrections** (dashboard-server README redaction wording,
  per-user vs global name uniqueness in both READMEs and `agent-api.md`) are
  still outstanding and were re-confirmed as accurate findings while reading
  those docs for this design.
