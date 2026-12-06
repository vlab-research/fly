# Development Philosophy & Working Approach

## Default Mode: Direct & Lightweight

For most tasks, work directly — read files, make edits, run commands. Use subagents when the task benefits from parallelism or isolation, not by default.

For complex features that need structured exploration, planning, and implementation, invoke `/three-phase` to activate the full Scout → Plan → Build workflow with coordinator-only mode and git worktrees. Before Scouts touch code, read relevant `documentation/` and `<app>/README.md` files. After the Scout phase, complete a dedicated documentation update pass before planning begins.

## Documentation-First Protocol

**This is a hard rule — no exceptions.**

### Before any work
1. Check **both** locations for docs relevant to the feature or area:
   - `documentation/` — cross-component feature docs
   - `<app>/README.md` — per-app architecture, setup, and structure (e.g. `replybot/README.md`, `dashboard-client/README.md`)
2. Read them before looking at code — treat them as ground truth for known behavior
3. This applies to all work: ad-hoc edits, explore agents, and three-phase workflows alike

### After any exploration that surfaces undocumented behavior
1. Complete a **separate documentation update step** — do not mix it into the exploration
2. Update the appropriate location:
   - Cross-component or feature behavior → `documentation/<feature>.md`
   - App-specific architecture or setup → `<app>/README.md`
3. If creating a new doc, follow the existing format: cross-component behavior and data flows, not implementation details

### When dispatching explore agents
- Pass relevant `documentation/` files and/or app `README.md` files as context in the agent prompt
- Instruct the agent to note gaps between docs and code for the follow-up doc step

## Core Principles

### 1. **Clarify Before You Code**
- **Ask questions** when requirements seem unclear or broad
- **Document the plan** before implementation
- **Get user confirmation** on approach and priorities
- **Pivot quickly** when user clarifies different needs

### 2. **Incremental Progress**
- **Small, focused changes** that can be tested immediately
- **Add complexity gradually** - a little bit at a time
- **Test after each meaningful change**
- **Maintain working state** throughout development

### 3. **Sequential Implementation Strategy**
- **Use TaskCreate/TaskUpdate tools** for multi-step features to track progress and maintain focus
- **Break complex features into independent chunks** that can be dispatched to parallel subagents
- **Complete one component fully before moving to next** - avoid partial implementations
- **Follow existing patterns and naming conventions** when extending systems

### 4. **Functional Core, Imperative Shell**
- **All business logic must be pure functions** — deterministic, no side effects, easy to test
- **Push IO and side effects to the edges** — database calls, API requests, file operations happen in a thin outer layer that calls into the pure core
- **Prefer data transformations over mutation** — map/filter/reduce over loops with side effects
- **Design for testability** — if a function is hard to test, it's doing too much or mixing concerns
- **Separate "decide" from "do"** — compute what should happen (pure), then execute it (impure)

### 5. **Error Handling Philosophy**
- **"Fail fast and loud"** approach - better than silent failures
- **Provide specific error messages** about what's missing and why
- **Use consistent error handling patterns** across the codebase
- **Surface actionable information** to help users resolve issues

### 6. **Quality Gates**
- **Zero-warning builds** as baseline standard
- **All functionality verified** after changes
- **Clear git commits** that tell the story
- **Working software** over perfect architecture
- **Documentation checked before exploring code** — read `documentation/` and relevant `<app>/README.md` first; treat them as ground truth
- **Documentation updated after exploration** — new findings go in a dedicated doc step (`documentation/` for features, `<app>/README.md` for app structure), not mixed into exploration

## Agent Selection Quick Reference

When using subagents, pick the right type:

| Task | Agent Type |
|------|-----------|
| Read/search/document code | `explore` (lowercase — has Write/Edit) — always receive relevant `documentation/` and `README.md` files as context |
| Write/edit code | `fullstack-engineer` |
| Run commands | `Bash` |
| Test code | `qa-testing-engineer` |
| Deploy/infra | `devops-deployment-optimizer` |

- **Do NOT use `Explore` (capital E) or `Plan`** — these agents cannot write files
- **NEVER use `subagent_type=general-purpose`** — too vague, use a specific type
- **NEVER use `EnterPlanMode`** — use `/three-phase` for structured planning instead

**Documentation rule**: After any exploration, always run a separate `explore` agent pass to update `documentation/` or the relevant `<app>/README.md` with new findings before moving to implementation.

## Work Currently In Flight

**Read this before starting anything in `planning/`.** That directory holds 200+
documents, most of them finished work; `ls` is not a useful index. This section
names the live threads so you do not have to find them by luck.

### Multi-platform / conversation identity migration — IN PROGRESS

Getting every conversation onto `(platform, account_id, user_id)`. Also called
the **multiplatform** migration, the **conversation-identity** rollout, or the
**account_id** migration — all the same work.

| you want | read |
|---|---|
| **where we are, what is next** | **`planning/multi-platform-plan.md`** — AUTHORITATIVE for order and status. Start here, always. |
| the production backfill (Phase 1.5) | `planning/backfill-in-cluster-job.md` — "YOU ARE HERE", plus completion and failure runbooks |
| hazards, gates, traps | `planning/conversation-identity.md` §5 |
| the wire contract | `planning/event-envelope-contract.md`, `documentation/event-envelope.md` |
| Phase 3.2 (`account_id` NOT NULL) | `planning/messages-account-not-null-todo.md` |
| the live two-bug incident (`md` erased, then platform fabricated) | `planning/platform-guess-expiry.md` |

**As of 2026-09-04: Phase 1 is DONE.** The production backfill (1.5) finished
**2026-08-29 00:20:53 UTC** — 5,351 batches, 106,931,189 rows,
`chatroach.backfill_cursor done=t` — and its close-out is complete: logs
committed to `devops/backfill-logs/`, `messagesBackfill.enabled: false` applied
(vprod helm revision 660, the Job pruned). Migration 26's removal gate is
deliberately still unrun. **2.1 is next.**

**Two things changed the ground under the later phases.** WhatsApp is now **90%**
of live conversations, not a handful of test users (vprod, 7-day window,
2026-09-03/05) — which means Phase 2.1's recorded "low risk" judgement is
inverted and needs a human decision. And an incident has been open on `vprod`
since 2026-09-02 in which a blocked conversation's `md` is erased by a
pointer-truncated replay and Dean then fabricates `messenger` over the resulting
NULL. Read **`planning/platform-guess-expiry.md`** before touching platform
resolution, Dean, or `states.platform`.

Do not delete anything in this cluster before Phase 3 lands;
`multi-platform-plan.md` § "Doc hygiene" says what already went and why.

When this migration finishes, delete this section.

### Credentials & API keys migration — Phases 0–1 built, deploy pending

`planning/credentials-and-api-keys.md` is AUTHORITATIVE for phases, status and
the security invariants; its status header names the reading order. Phase 0
(registry-allowlist redaction, generic-writer guard, one error shape) and
Phase 1 (the `api_keys` table, `fly_` v2 keys, the `/auth/api-keys` routes,
the clean break that deletes every legacy `api_token` row, and the Access
page — Option C, role presets) are both built on `feature/credentials-phase0`;
§3 Phase 1's build record holds the deltas and decisions. What remains is
deploy-sequenced: the pre-deploy announcement, the production run of
migration 46, the release. The loose `secrets` credential entity is a
feature, not debt — read §1.2 before "fixing" it.

## Documentation Locations

| Location | Purpose | Contains |
|----------|---------|----------|
| **`<project>/README.md`** | Describe the PARTS | Architecture, structure, setup, dependencies — **read before working in that app; update when app structure changes** |
| **`documentation/<feature>.md`** | Describe the FEATURES | Cross-component behavior, data flows — **read before exploring code; update after exploration** |
| **`planning/`** | Plans for WORK | Implementation plans, findings (temporary) |
| **`devops/cockroach-ro.sh`** | Production DATA | Read-only SQL on any database: `bash devops/cockroach-ro.sh vprod -c "SELECT ..."`. Use it for every look at the data; `cockroach-sql.sh` (root) is for writes. See `documentation/secrets.md` § Database logins |

## Code Comments

A comment lives exactly as long as the lines it annotates, so write only what will stay true for that long.

1. **Comments are not a changelog.** Don't narrate the change: no "previously", "now", "changed from X to Y", "fixed the bug where", dates, or incident stories. That history goes in the commit message, and in `planning/` if it needs more room.
2. **Comments are not notes to a reviewer.** Don't justify the diff, answer review feedback, or record what you were asked to do ("as requested", "this addresses", "note: I also"). That goes in the PR description.
3. **Comments explain what the code can't.** Write one when a decision isn't evident from the code (why this approach, why this value, why the obvious simpler version is wrong) or when the intent is ambiguous. If the code already says it, don't comment.

In practice:
- Before writing a comment, ask: would it be true and useful to someone reading this file in a year who never saw this change? If not, it doesn't belong in the code.
- A guard against a real failure deserves a comment. State the failure it prevents ("Kafka can redeliver on rebalance, so this must be idempotent"), not when or how it was discovered.
- Keep it to a line or two. Rationale that needs a paragraph belongs in `documentation/` or the app `README.md`; the comment can point there.
- Don't grow an existing comment to describe your change. Rewrite it to describe the code as it now is, or delete it if the code no longer needs it.

## Git Worktree Workflow

Use a git worktree for **any feature that requires running code** — tests, builds, dev servers. Simple config tweaks or docs can stay in the main worktree.

```bash
# Create worktree for a new feature
git worktree add ../fly-<feature-name> -b feature/<feature-name>

# All work happens in the worktree
cd ../fly-<feature-name>

# When done and merged, clean up
git worktree remove ../fly-<feature-name>
git branch -d feature/<feature-name>
```

**Notes**:
- Dependencies are NOT shared — each worktree needs its own `npm install`
- Avoid port conflicts when running multiple dev servers
- When dispatching subagents to a worktree, include the worktree path in the prompt

## Build & Infrastructure Practices

### Everything Is Infrastructure as Code

**This is a hard rule — no exceptions.**

Live infrastructure is never modified by hand. Every change to a cluster is made
by editing a file in the repo and re-running the apply script for it. The repo is
the source of truth; the cluster is a build artifact.

**Never run** `kubectl patch`, `kubectl edit`, `kubectl create secret` ad hoc, or
any other imperative mutation of live state — not to "just quickly fix" a broken
value, and not as a temporary workaround. An ad-hoc change is invisible in a
diff, unreviewable, and silently reverted the next time anyone applies the real
config. It also hides the bug: the wrong value stays wrong in the file it came
from, so the same breakage reappears in the next environment.

Instead:

| To change | Edit | Then apply |
|---|---|---|
| A secret | the gitignored `.env` file for that app | `devops/secrets.sh <ns> <secret> <env-file>` |
| Deployment config / images / env | `devops/values/<env>.yaml` | `helm upgrade gbv vlab -f values/<env>.yaml -n <ns>` |
| Database schema | a new `devops/migrations/NN-*.sql` | `devops/run-migration.sh <ns> <file>` |

If a fix requires touching live state and no file governs it yet, **create the
file first**, then apply from it.

Reading live state to diagnose (`kubectl logs`, `get`, `describe`) is always
fine — it's mutation that must go through the repo.

Secrets themselves live in **gitignored `.env` files** next to their app, with a
committed `.env-example` template. See `documentation/secrets.md` for the full
convention, including the `postgres://` vs `cockroachdb://` DSN gotcha.

**Restarting is part of the change**: pods do not reload secrets or configmaps.
After applying, `kubectl rollout restart deployment/<name> -n <ns>`.

### Docker Build Optimization
- **Use Docker cache by default** - leverage layer caching for faster builds
- **Only disable cache (`--no-cache`) when necessary** - broken layer cache, stale dependencies, or debugging
- **Order Dockerfile instructions from least to most frequently changing**
- **Use specific dependency versions** rather than `latest`

### Kubernetes & Helm Development
- **Push to Docker registry instead of `kind load`** - registry-based images are reproducible
- **Update Helm chart values** when changing image tags or versions
- **Avoid local shortcuts** that work once but fail on restart
- **Test full deployment cycle** - ensure images can be pulled and deployed fresh

### Infrastructure Debugging
- **Understand before fixing** - investigate root causes rather than symptoms
- **Use logs and metrics** as primary debugging tools
- **Document infrastructure changes** - capture why decisions were made
- **Version infrastructure code** - treat Helm, docker-compose, and k8s manifests like application code

## Emergency Procedures

### If Build Breaks
1. **Immediate rollback**: Revert to last working state
2. **Test rollback**: Verify system works
3. **Analyze root cause**: What went wrong?
4. **Fix properly**: Address cause, not just symptoms

### If Requirements Change Mid-Work
1. **Stop current work** and assess impact
2. **Clarify new requirements** with user
3. **Update plan** based on new direction
4. **Get agreement** before proceeding

### If Complexity Gets Out of Hand
1. **Step back** and reassess the real problem
2. **Simplify approach** to focus on core needs
3. **Break down** into smaller, manageable pieces
4. **Get fresh perspective** from Plan agent on architecture

## Key Success Factors

1. **Communication**: Clear questions, documented plans, user alignment
2. **Incremental progress**: Small steps, frequent testing, working software
3. **Quality focus**: Standards maintained, technical debt managed
4. **Adaptability**: Quick pivots when priorities or understanding changes

**Philosophy**: Build the right thing, the right way, one step at a time.
