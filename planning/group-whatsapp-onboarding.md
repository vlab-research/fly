# Onboarding a research group's own WhatsApp number (plan, 2026-12-02)

Status: PLAN. Agreed in outline with Nandan. Each group connects as a
360dialog direct client (route A in `planning/360dialog-integration.md`,
chosen 2026-12-03); the domain route (D1 or D2 below) is chosen per group.
Depends on the 360dialog integration.

## Model

The WhatsApp number belongs to the group running the survey, not Virtual Lab.
Each group has its own Meta business, so a ban on one group cannot spread to
Virtual Lab or to another group. Our Tech Provider approval has stalled, so
each group connects through its own 360dialog account (360dialog "direct
client", route A). As a 360dialog partner, we could only onboard 3 numbers
without Tech Provider status, so we have no partner account. Each group has
its own Fly user and owns the `credentials` row that holds its key.

| piece | owner | why |
|---|---|---|
| Phone number | **us** (Telnyx, about $1/mo) | Meta never sees the carrier account. We catch the verification code by webhook. |
| Meta business | group (always) | Only the business's own admin may create it, run Embedded Signup or verify it. |
| 360dialog account | group | Their card and prepaid balance. They give us the API key. |
| Facebook Page | group, shared with Virtual Lab's business as a partner with ad permission | Our ad account runs CTWA ads from it. Untested on a partner-shared Page; run one test ad first. |
| Domain, site, email forwarding | group by default; us as a fallback | Public identity; see "Domain routes" |

Messenger caveat: Messenger template messages (`pages_utility_messaging`) work
only on Pages in the business that owns our Meta app, until we get Advanced
Access (`documentation/utility-messages.md`, the `#10` error). A WhatsApp-only
survey does not need this. If a group later needs Messenger, move its Page into
Virtual Lab's business.

The group gives us at most two keys: a 360dialog API key and, on route D1, a
Cloudflare API token. Either can be revoked by the group, and a revoked key
stops sends, so it needs to raise an alert (see the 360dialog plan).

## Order (the website must be live before Meta sees the business)

1. **Us:**
   - buy a Telnyx number;
   - point its inbound SMS at a webhook so we catch Meta's code;
   - if Meta's SMS doesn't arrive at the number, use the voice option, with
     Telnyx recording or transcribing the call.
2. **Domain + site + forwarding**, by route D1 or D2 below:
   - domain at Cloudflare Registrar (API);
   - one-page https site on Cloudflare Pages: who runs the research, what it
     is, contact and opt-out;
   - Email Routing `hello@` → the group's inbox.
3. **Group:**
   - create a Meta business with themselves as admin;
   - fill in Business Info: legal name, address, phone, the website from
     step 2.
   - No Virtual Lab people as admins: shared admins link businesses.
4. **Group:**
   - create a 360dialog account, with their card and a prepaid balance;
   - run Embedded Signup for the number (we relay the code);
   - if the number was already registered elsewhere, switch "Conversation
     routing" to 360dialog in Business Suite;
   - generate the API key and send it to us (email is acceptable).
5. **Us:**
   - add Meta's domain-verification TXT record (helps business verification
     later);
   - connect the number in Fly with the 360dialog key.
6. **Later, group:** business verification, needed to raise messaging limits.

## Domain routes

**D1, default: the group owns the Cloudflare account.**
- The group creates it, adds a card, and makes an API token scoped to the
  account with Registrar, DNS, Pages and Email Routing permissions.
- We do everything else through the API.
- The group is the registrant from the start.
- Its name servers are not shared with other groups.

**D2, fallback: we operate the domain.** For a group that will not create an
account.
- Use a separate Cloudflare account per group, not one shared account: domains
  in one account share a public name-server pair, which links them.
- Register through the API. The registration API is in beta, and it uses the
  account's default contact.
- Change the registrant to the group in the dashboard. Both emails approve;
  tick "Do not apply 60 day transfer lock".
- When the group leaves, move the domain to their Cloudflare account. New
  registrations are locked for 60 days.

## Open

- Cloudflare Registrar API (beta) covers popular TLDs only. Renewals are not in
  the API; leave auto-renew on.
- Local numbers vs US numbers: US by default. Local numbers usually need ID
  documents.
- Write the step-1 SMS-capture webhook. It doesn't exist yet.

## First group: Dante (Plainly Asked / Open Panel Research)

- Number: +1-646-631-2705 (Telnyx).
- Sent 2026-11-30: two emails. The first asked for the pages and WhatsApp
  account in the Virtual Lab Business Manager. The second gave 360dialog steps
  that included disabling 2FA.
- Correction sent 2026-12-02: everything, Pages included, goes in a new
  business of his own; share the Page with Virtual Lab as a partner for ads;
  we send the website link first; no 2FA step; switch conversation routing; add
  a prepaid balance.
- Still to decide: domain route D1 (his Cloudflare token) or D2 (we operate
  it).
- Brand name still to choose.
