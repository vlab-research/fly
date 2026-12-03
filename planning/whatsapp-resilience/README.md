# WhatsApp resilience — avoid getting shut down (plan, 2026-11-17)

Status: DRAFT — research done, build not started. Inputs include the
2026-11-17 Mary White call (`~/Documents/vlab-research/sales/calls/`).
Next check-in with Mary: Thursday 2026-11-19, 14:00 GMT-3 — she wants a
summary of third-party providers and ballpark costs by then.

## Where we are

`get_whatsapp_health`, 2026-11-17: +1 541-920-2635 (`1203867182815254`) is
`status: BANNED`, WABA 1315376680419300 `141014 "The WABA is banned"`, quality
RED, `name_status: DECLINED`. Path there: RED → lock 131031 (2026-09-13) →
ban. Cause analysis: `planning/whatsapp-spam-flag-2026-09-11.md`.

Supporting research (sources and evidence quality in each file):

| file | question |
|---|---|
| `research-bsp.md` | Would Twilio / 360dialog / Infobip etc. protect us? |
| `research-turn.md` | Turn.io specifically: API fit, WABA ownership, pricing |
| `research-meta-enforcement.md` | How Meta rates, restricts, bans; appeals; multi-number |
| `research-channels.md` | Non-WhatsApp hedges (Messenger, Telegram, SMS, USSD, web) |
| `code-provider-seam.md` | Where a provider swap / failover would touch our code |

## State from the 2026-11-17 call

- The ban is **business-level**: the Digital Insights numbers (good quality
  ratings) went down with it. Earlier escalations were all "temporary
  restrictions"; this one was not. Green/yellow/red gave no warning.
- Mary requested review on 2026-11-10; dashboard still says "review requested";
  Meta support (AI and human) says the review is complete and the account
  disabled. Deadline agreed: if nothing by Thursday 11-19, move on.
- Mentality relaunches on **Messenger** meanwhile.
- Mary will check for a World Bank vendor / PO that could own a business
  account (not optimistic). Upswell has a verified business but runs its own
  surveys, so it is not isolated.

## The real constraint is a verified business, not the integration

Every WABA must belong to a verified Meta business portfolio, through Twilio,
360dialog, or our own Tech Provider Embedded Signup alike. Twilio-style ISVs
create the WABA in the customer's portfolio; they do not lend theirs. So a
third party would only buy convenience, and Tech Provider approval for the
Virtual Lab app gives the same thing: connect a WABA owned by any business.
Either way we still need a business to own it:

| owner | isolation | speed | note |
|---|---|---|---|
| World Bank / vendor PO | isolated | slow (procurement) | Mary checking |
| Upswell | shared with their surveys | fast | a ban hits them and us |
| New entity we create | isolated | ~1 week verification | no history; ramps fast in practice (20k/day in ~3 days this year); high evasion-optics risk if same admins/payment as the banned portfolio |

## Answer: a BSP does not buy reliability

- Meta enforces on the WABA/number regardless of who sends. 360dialog and Sinch
  say so in their own docs; BSPs cannot reverse a ban. Twilio WABAs are created
  in **our** portfolio via Embedded Signup, so a ban lands where it does today.
  Migrating a number carries its quality with it.
- No evidence BSPs win appeals more often (only their marketing says so).
- Cost: Twilio adds ~$0.005/msg each way ≈ +$6k for a 10k-participant study
  (1.2M messages); 360dialog ≈ €250/month flat. Code cost: Twilio L (4–6 wk,
  payload-incompatible); 360dialog M (1–2 wk, Cloud API-shaped).
- What would actually help from a BSP is a human escalation contact at Meta.
  That is a relationship, not an integration — get it without migrating.

Unverified, check against Meta's rate card before relying on it: since
2026-10-01 in-window service replies are free only for the first 1,000/number/
month; messages inside a click-to-WhatsApp free-entry-point window (up to 7 days)
stay free. If true, CTWA-sourced traffic matters more to cost than BSP choice.

## Why we were banned (enforcement model)

Two systems. Quality rating (soft, mostly template-driven) and **policy
enforcement**, which banned us: warning → template block → 5/7/30-day messaging
block → indefinite lock (131031) → disablement (141014). "Excessive negative
feedback from users" is a named trigger; scams can skip steps. Signals are
blocks and reports with reasons ("Didn't sign up", "Spam"). Do not assume
service replies are exempt (`RESTRICTED_CUSTOMER_INITIATED_MESSAGING` exists).

The behaviors that generated the reports are ours and survive any provider:
uncontrolled viral intake, mass block + silence, payment loops re-asking for a
phone number, validation loops (16% of outbound), unpaid participants.

## Plan

### Phase 0 — triage (human, this week)
1. One appeal via Business Support Home with a remediation list (below) and
   CTWA opt-in evidence. Expect "Unchanged"; do it anyway.
2. Finish the Tech Provider application for the Virtual Lab app (target:
   apply by 11-19). Not needed if a BSP is chosen, but cheaper than one.
3. Decide portfolio strategy: a new number in the same portfolio risks
   restriction spillover and looks like evasion; a separate portfolio sharing
   admins/payment is also risky. Get a Meta contact's view (via Tech Provider
   Direct Support or a partner like Turn.io/Praekelt) before rebuilding.

### Phase 1 — stop generating reports (build, both platforms) — highest impact
1. **Intake throttle**: per-account / per-survey cap on new conversations per
   hour; over cap → one polite "study full / try later" message, never silence.
2. **Re-prompt cap**: max 2 validation re-prompts per question, then accept /
   skip / end gracefully. Never re-ask for a phone number on provider failure.
3. **Payment honesty**: provider failures (InsufficientBalance, RateLimited,
   ProviderError) → one "we'll retry, nothing to do" message + Dean retry; no
   loop. (Spam-flag doc action 2.)
4. **No silent mass blocks**: `block_user` sends a closing message first.
5. **Opt-out — currently missing.** Nothing in replybot recognises STOP /
   "para" / "parar" / "cancelar". `USER_BLOCKED` is only reached via the
   `block_user` synthetic event (Dean's `spammers` query, `dean/queries.go:330`,
   or a manual post). A participant who types STOP gets "please use the
   buttons" and the question again — exactly the pattern that ends in a
   report. Add keyword opt-out (multilingual, both platforms) → one
   confirmation message → `USER_BLOCKED`; make Dean skip them.
6. **Opening identity message**: org + study + why you're hearing from us.
7. Answer-change bug from the 2026-10-29 Mary call (old button press
   recorded as answer to the current question) — fix with a "please answer the
   current question" message, which also counts as a loop: cap it too.

### Phase 2 — see it coming (build)
1. hermes: stop dropping `change.field`; route `account_update`,
   `phone_number_quality_update`, `account_alerts` to events + alerts.
2. Scheduled health poll (quality, `can_send_message`, status) → Prometheus
   metric → AlertManager. Today we learn from Meta's email.
3. Map 131031 / 131026 / 131047 explicitly: account-level failure codes must
   page, not quietly BLOCK participants.
4. Negative-sentiment signal per number/day ("scam", "fraud", "estafa") as a
   leading indicator; alert on block-rate estimate.

### Phase 3 — hedge (build, after 1–2)
1. **Messenger fallback** per study: pre-built paused click-to-Messenger ad set;
   evaluate Meta multidestination ads. No new engineering beyond ops runbook.
2. **Web-survey path** behind a traffic ad for resilience to any messaging ban.
3. Only if needed: Telegram bot (L), BSP adapter (360dialog M) — neither is
   justified by ban risk alone.

Rejected: unofficial WhatsApp (Baileys/whatsmeow/gateways) — ToS violation,
unappealable bans, indefensible to IRB/World Bank. Multi-number failover as a
ban hedge — conversations are keyed on `(userid, pageid)`, so a failover
number is a stranger messaging the participant, which invites more reports and
reads as evasion.

## Open questions for a human
- Portfolio/number strategy for the rebuild (Phase 0.3).
- Intake cap values per study size.
- Whether to keep paying Meta fees on in-window replies vs restructuring for
  CTWA free-entry windows (after the pricing claim is verified).
