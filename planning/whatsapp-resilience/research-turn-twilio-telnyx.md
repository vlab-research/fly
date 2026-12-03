# Turn vs Twilio vs Telnyx (2026-11-30)

Question: if we take on a provider, which one? Twilio and Telnyx also carry SMS.
Sources are vendor docs read on 2026-11-30 unless marked. Turn detail is in
`research-turn.md`, Twilio detail is in `research-bsp.md`. Baseline volume: 1.2M
messages for a 10k-participant study.

## Summary

| | Turn | Twilio | Telnyx |
|---|---|---|---|
| World Bank number usable as-is | **yes**, already on Turn | no: number must leave Turn (disable 2FA, re-register) | no: same migration |
| Connect a WABA owned by another business | Turn-managed | yes; WABA stays in the customer's portfolio; 1 WABA per Twilio (sub)account | yes; Telnyx is added as a partner with full control; BYON supported |
| Outbound body vs Meta Cloud API | Cloud body minus `messaging_product` | **different**: form-encoded `To/From/Body/MediaUrl`; buttons and lists only through pre-created Content Templates (`ContentSid`) | Cloud-like `whatsapp_message{type,…}` inside a Telnyx `from/to` wrapper |
| Inbound webhook | on-prem WhatsApp shape, HMAC-SHA256 | form params (`ButtonPayload`, `Referral*`, `ReferralCtwaClid`), HMAC-SHA1 `X-Twilio-Signature` | Telnyx envelope (`data.event_type`, normalized `payload`), Ed25519; CTWA referral **not documented** |
| Media | `/v1/media` upload, permanent ids | by URL | by URL or Meta id |
| Templates via API | Graph mirror | Content API (Twilio's own model) | yes, `/v2/whatsapp/message_templates` |
| Quality rating via API | no | yes, Senders API `quality_rating`, polled | template quality only; number `status` |
| Provider fee | 5% on Meta fees + per-MAU quote (World Bank already pays) | $0.005/msg, both directions, about $6k/study | $0.004/msg; whether inbound is billed is unclear, so $2.4k–4.8k/study |
| SMS | no evidence | yes, same Messages API | yes |
| Our build cost | **done** (VIR-124 branch, 67/67 e2e) | **L**: new payload model, buttons need a Content Template per question | **M**: outbound wrapper is small; inbound needs a translator like `hermes/src/turn.rs` |
| Protects against bans | no | no | no |

## What this means

1. **For the World Bank number, Turn is the only route that adds nothing.**
   Moving that number to Twilio or Telnyx takes it off Turn for the World Bank
   too. They would have to agree to that.
2. **The selling point of Twilio and Telnyx is connecting businesses easily,
   not reliability.** Both let us onboard WABAs owned by other businesses. Our
   own Tech Provider approval gives us the same thing, and the ban model is
   unchanged (`research-bsp.md`).
3. **Telnyx is the cheaper and closer fit if we want a second provider.** Its
   message body is close to Cloud's, so message-worker changes are small. The
   inbound translator is about the size of the Turn one. Before relying on it,
   verify that CTWA `referral` arrives, since our surveys start from it.
4. **Twilio is the poorest fit for our surveys.** Every survey question renders
   its own buttons. On Twilio, interactive messages go through Content
   Templates created ahead of time, so we would need to generate and sync a
   template per question.

## SMS

Both Twilio and Telnyx put SMS on the same API as WhatsApp. That would make SMS
a parallel channel to WhatsApp in message-worker, rather than a separate system
to run. Limits:

- **Price**: Twilio lists Nigeria at about $0.39 and Kenya at about $0.31 per
  segment (twilio.com/sms/pricing). Running a survey over SMS would cost
  roughly 60–80× WhatsApp. I found no official Telnyx rate card for these
  countries; get a quote.
- **Sender registration is per country**: India needs DLT entity and template
  registration; Kenya requires sender-ID registration with the Communications
  Authority (about KES 8,700). Telnyx notes that its country rules change and
  should be confirmed with support before launch.
- **No buttons**: replybot would need a text rendering of choices ("reply 1, 2
  or 3"). We have nothing like that today.
- **No ad entry point**: there is no click-to-SMS ad that carries a referral, so
  SMS cannot replace CTWA recruitment.

So SMS fits small, high-value messages: payment confirmations, reminders, and
a "we've moved, continue here" notice to existing participants if a WhatsApp
number goes down. It is not a fit for full surveys at scale. That makes it a
hedge alongside Phase 3, not a reason to choose a WhatsApp provider.

## Recommendation

- Go live on Turn with the World Bank number as planned.
- If we want SMS, add it through **Telnyx** as a separate small channel for
  notices and payments, and price it per country first. This doesn't need to
  change our WhatsApp provider.
- If we later need a second WhatsApp provider and Tech Provider approval
  stalls, choose Telnyx over Twilio.

## Throughput (Mary, 2026-11-24)

Turn (whatsapp.turn.io/docs/api/rate_limiting):
- The default is "60 calls every 60 seconds", "per number, not per account".
- Separate buckets for `text`, `media` and `general`.
- Raising it: "please get in touch with us". The page mentions no penalty.
- Over the limit, Turn holds the request open, then returns 429 with
  `Retry-After`.

Direct Cloud API, Twilio and 360dialog default to 80 messages/second, about
4,800× Turn's default. Meta raises numbers of medium quality or better to
1,000/s at no charge. At 60/min, each survey reply waits behind other people's.
We retry Turn's 429s with jittered backoff (no pacer since 2026-12-03), so a
short burst is a slowdown; a sustained one ends some sends BLOCKED (130429)
until dean's sweep retries them. Around 1,000 participants/day spread evenly is roughly the ceiling.
A CTWA launch burst would build a backlog lasting minutes to hours. Turn must
raise the limit before a real launch.

## For customers other than the World Bank

Turn does not suit them as a default:
- pricing is per monthly active user (MAU) on a quote;
- 60/min default;
- no quality API;
- no SMS;
- each customer contracts with Turn.

In order of preference:
1. **Tech Provider, direct Cloud API.** No provider fee, 80–1,000/s, our
   existing send path. Each customer brings their own verified business through
   Embedded Signup.
2. **360dialog**, if Tech Provider approval stalls. Its API passes the Cloud API
   through, so it is nearly a base-URL and header change (M in
   `research-bsp.md`). Flat fee per number, 80/s, with a paid upgrade to
   1,000/s.
3. **Telnyx**, only if we want SMS from the same vendor.

## Open, verify before committing

- Telnyx: does inbound include CTWA `referral` (`ctwa_clid`, source id)? Is
  inbound billed? What are the SMS rates for our countries? What throughput
  does a standard number get?
- Twilio: is there any free-form interactive send outside Content Templates?
  Read the migration guide before assuming a number can move.
- Turn: SMS was not found in its docs. Ask the World Bank if it matters.

Sources: twilio.com/docs/whatsapp/api, /self-sign-up, /isv/register-senders,
/messaging/guides/webhook-request, twilio.com/en-us/whatsapp/pricing,
twilio.com/en-us/sms/pricing/ng and /ke; developers.telnyx.com/docs/messaging/
whatsapp/send-messages, /embedded-signup, /embedded-signup/tech-provider,
/messages/receiving-webhooks, /messages/international-sms-compliance;
telnyx.com/products/whatsapp-business-api (pricing).
