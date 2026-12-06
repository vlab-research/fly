# Channel alternatives / fallbacks if WhatsApp Business is unavailable (research, 2026-11-17)

Evidence quality: mostly vendor blogs and press; few primary sources. Items marked [UNVERIFIED] are single-source or promotional. Items marked [MY ESTIMATE] are not sourced.

## 1. Unofficial WhatsApp (Baileys, whatsmeow, WhatsApp Web automation, gateway vendors)
- Works by emulating WhatsApp Web; breaks WhatsApp ToS; Meta anti-fraud can ban the number with no appeal; bans are heuristic and unpredictable. Risk rises with a new number, high volume, cold outreach to people who never messaged first, identical bulk content. (https://pasqualepillitteri.it/en/news/12969/integrate-whatsapp-evolution-api-vs-cloud-api ; https://whatsapp.checkleaked.cc/blog/avoid-whatsapp-ban ; https://zylos.ai/zh/research/2026-01-26-whatsapp-api-automation) -- vendor sources, no Meta statement on Baileys found.
- Meta has litigated against distributors of unofficial WhatsApp apps (WhatsApp v. Rockey Tech HK, N.D. Cal. 4:22-cv-05711): https://www.docketalarm.com/cases/California_Northern_District_Court/4--22-cv-05711/WhatsApp_LLC_et_al_v._Rockey_Tech_HK_Ltd._et_al/1/ . Outcome not confirmed. I found no 2025-26 suit against users of unofficial clients.
- ToS clauses (third-party tracker, not official text): prohibit unauthorized access and non-personal use of the consumer service. https://conductatlas.com/platform/whatsapp/whatsapp-terms-of-service/provision/CA-P-030677/prohibition-on-unauthorized-service-access/
- Supply-chain risk: claims of credential-stealing npm Baileys forks ("lotusbail") [UNVERIFIED, single source].
- Research-institution view (my assessment, not sourced): deliberate ToS violation while recruiting participants via ads, handling PII, and paying incentives is hard to defend to an IRB or World Bank/funder compliance; a ban would also strand participants mid-survey and could implicate the consent/data-protection text. Also, banning the Business Platform account may be linked to the business portfolio/ID, so a evasion attempt could worsen standing with Meta Ads. Recommendation: do not use.
- Note: Meta's Oct 2025 WhatsApp Business Solution Terms change (effective 2026-01-15) bars general-purpose AI chatbots; irrelevant to surveys but shows policy tightening: https://techcrunch.com/2025/10/18/whatssapp-changes-its-terms-to-bar-general-purpose-chatbots-from-its-platform/

## 2. Other channels

### Facebook Messenger
- Nigeria: ~38.7M Messenger users (Aug 2026, NapoleonCat ad-audience estimate, 15.9% of pop.): https://stats.napoleoncat.com/messenger-users-in-nigeria/ . KPMG/Orange survey (Sept 2026, n=13,251 in 12 cities): WhatsApp on 95% of smartphones, Messenger 32%, Telegram 27%: https://brandspurng.com/2026/09/26/whatsapp-installed-on-95-of-nigerian-smartphones-study-finds/
- LatAm (NapoleonCat): Argentina ~29.7M (62% of pop., Jun 2025) https://napoleoncat.com/stats/messenger-users-in-argentina/2025/06 ; Honduras ~4.8M (Aug 2025) https://napoleoncat.com/stats/messenger-users-in-honduras/2025/08 ; Bolivia 8.3M/67.8% (undated) https://www.ooma.ca/blog/the-most-popular-messaging-apps-by-country/
- Already supported by Fly. Click-to-Messenger is a native Meta ad destination. Buttons/quick replies supported. Subject to Messenger Platform policy (bots must disclose automation; 24h window, extended up to 7 days after Click-to-Message ad per IG docs): https://developers.facebook.com/documentation/business-messaging/messenger-platform/policy
- Enforcement risk: shares Meta business portfolio/Page; a Page-level or portfolio-level penalty could hit both. Lower spam-report-driven risk than WhatsApp but not zero.
- Incentives: no native payment; airtel top-up via an external provider works same as WhatsApp.

### Instagram DMs
- Click-to-Instagram-Direct ad destination exists. 24h window, up to 7 days after click-to-direct ad's first message; rate limit around 200 automated DMs/hour [vendor-sourced, inconsistent]. https://developers.facebook.com/documentation/business-messaging/instagram-messaging/overview ; https://www.spurnow.com/en/blogs/instagram-messenger-ads-7-day-messaging-window ; https://creatorflow.so/blog/instagram-api-rate-limits-explained/
- Needs IG business account linked to a Page. Limited button UI (quick replies, generic templates). Audience skews young/urban; Nigeria IG figures not found. Same Meta enforcement surface.

### Telegram bots
- Nigeria ~8M users (secondary estimate, Check Point via press) https://guardian.ng/news/8m-nigerians-vulnerable-as-telegram-users-face-cyberattacks/ ; KPMG survey 27% of smartphones. Older claim of 54% of adults 16-64 [UNVERIFIED]: https://dev.fxleaders.com/?p=344299
- Bot API is free, open, no business approval, rich inline keyboards, low ban risk for bots (separate company; not tied to Meta). 
- But: Meta ads have no click-to-Telegram objective; you would use a click-to-website/link ad pointing to t.me link (loses in-app attribution; drop-off at install/open). No cost per message. Payments: only via external airtime API.
- India is Telegram's largest market (~104M) per Statista-based report: relevant if India is a market.

### SMS (2-way)
- Reach: near universal for phones, no data needed. Nigeria carrier rate cited ~NGN 6 per local SMS after NCC tariff increase [vendor]: https://www.sent.dm/en/resources/sms-pricing/nigeria-sms-pricing ; aggregator lists Termii from ~USD 0.0107/msg [aggregator, verify]: https://apis.io/plans/termii/termii-plans-pricing/ . Africa's Talking Nigeria rate not found.
- Sender ID: alphanumeric up to 11 chars must be registered (days); promotional SMS need consent, DND filtering, 08:00-20:00 WAT window; DND route higher price and generally limited to transactional: https://www.telerivet.com/blog/nigeria-sms-sender-id-dnd-compliance ; https://blog.termii.com/the-dnd-service-in-nigeria-everything-you-need-to-know
- Possible 2026 licensing change for international A2P termination (NGN10M five-year license) [UNVERIFIED, Monty Mobile]: https://montymobile.com/blogs/a2p-sms-monetization-for-nigerian-operators-under-the-new-ncc-licensing-framework/
- Cost per complete [MY ESTIMATE]: 40-question survey = ~40 outbound + 40 inbound; inbound often free to user but costs shortcode/long-number rental; outbound ~NGN 6-10 => ~USD 0.2-0.4 outbound only per complete, plus users paying for replies. Heavy 160-char limits, no buttons, text-only; low response (Colombia RCT: SMS started 33% vs WhatsApp 60%, IPA).
- Ad compatibility: no click-to-SMS ad objective on Meta (some markets have "call"/lead ad with phone). Would need a lead-form or web link to collect numbers first. Risk: regulator/spam filtering, silent failures.
- Evidence on modes in Nigeria: SMS 24% of CATI cost, IVR 43% but both biased vs. official stats (RTI/Survey Research Methods): https://ojs.ub.uni-konstanz.de/srm/article/view/7375

### USSD
- No internet or smartphone; session-based; hard for 20-60 questions (short session timeouts, text-only menus). End-user billing in Nigeria ~NGN 6.98 per 120 s session (NCC), paid by subscriber or by sponsor: https://nairametrics.com/2025/06/03/nigerian-banks-begin-deduction-of-ussd-transaction-charges-from-customer-airtime/ ; https://leadership.ng/ussd-stands-at-%e2%82%a66-98-per-120-seconds-as-end-user-billing-begins ; dedicated code needs per-MNO NCC shortcode approval (weeks-months) https://helloduty.com/blogs/choosing-the-right-ussd-platform-for-your-business
- Not ad-recruitable (user must know code). Good for short screeners only. Not recommended as primary.

### RCS Business Messaging
- Nigeria: MTN (2021), Airtel (2022), 9mobile (2020) launched RBM with Google/Dotgo; Google calls Nigeria an "RCS Gold Country": https://nairametrics.com/2021/12/24/nigerias-largest-telco-mtn-launches-rcs-business-messaging-with-google-and-dotgo/ ; https://www.siliconindia.com/news/general/airtel-partners-with-google-and-dotgoto-offer-upgraded-sms-experience-in-nigeria-nid-217190-cid-1.html . No 2026 usage data found; practical reach limited to Android with Google Messages and data; requires approved brand/agent via aggregator; cost unclear.
- LatAm: América Móvil, Telefónica, Oi, AT&T Mexico rollout; Argentina specifics not found: https://blog.google/products/rcs/upgrading-messaging-across-latin-america-america-movil-t-mexico-oi-and-telefonica ; https://mobileecosystemforum.com/2026/01/06/latin-america-messaging-in-2025-what-changed-and-what-it-means-for-2026/
- No Meta ad objective for RCS. Rich cards/buttons yes. Not a reliable hedge in 2026; monitor.

### Web survey link (mobile web form sent via chat or ad)
- Meta click-to-website/traffic ads are plain ad destination; no messaging account needed, therefore immune to messaging-account bans (but ad account still exposed). Lowest cost per complete and no per-message fees [MY ESTIMATE]. Downsides: no re-engagement/reminder channel (no phone/user id), drop-off, incentive delivery requires collecting phone number on form.
- Evidence: chatbot surveys beat web forms on response and data quality in a Philippines teacher RCT (IZA DP 15597): https://docs.iza.org/dp15597.pdf . WhatsApp vs SMS vs IVR (Colombia): WhatsApp 55% response, +27 pts vs SMS, +12 vs IVR: https://poverty-action.org/whatsapp-surveys-public-good-remote-low-cost-and-scalable-research ; Senegal/Guinea WhatsApp vs IVR: https://ideas.repec.org/p/osf/osfxxx/khd32.html
- Best fit as a degraded-mode fallback: web form (Typeform) is already the authoring layer.

## 3. Click-to-WhatsApp ads with fallback
- Meta supports multidestination click-to-message ads: one ad can open Messenger, Instagram, or WhatsApp "whichever the person is most likely to respond from"; ad set destination_type e.g. MESSAGING_INSTAGRAM_DIRECT_MESSENGER_WHATSAPP; creative uses asset_feed_spec with optimization_type DOF_MESSAGING_DESTINATION; requires WhatsApp number linked to the Page: https://developers.facebook.com/documentation/ads-commerce/marketing-api/ad-creative/messaging-ads/click-to-multidestination
- Caveat: Meta chooses destination per user, so you cannot weight it; and docs do not say whether destination_type can be edited after creation (assume new ad set required, losing learning). Docs say nothing about behavior when WhatsApp number is restricted/banned.
- Ad account vs WABA are separate assets; a WABA ban need not stop ad delivery but sends people to a dead number; ad account restriction stops delivery regardless (vendor sources, not Meta): https://bird.com/explained/whatsapp/why-can-a-whatsapp-business-account-or-number-stop-sending ; https://learn.doubletick.io/advanced-troubleshooting-and-pro-tips/meta-business-suite-advanced-verification-and-risk-mitigation-guide/common-ban-triggers-what-to-avoid
- Appeals are per asset, via Business Support Home / Account Quality.
- Practical swap: keep a pre-built, paused Click-to-Messenger (and web-form traffic) campaign per study mirror; flip with Marketing API (the vlab MCP/plan_study already reconciles ad sets by name).

## 4. What comparable orgs do
- GeoPoll: runs CATI, CAPI, app, mobile web, SMS and WhatsApp (5M+ surveys): https://www.geopoll.com/nigeria-market-research-panel/
- Viamo: IVR/USSD/SMS-based (3-2-1 service), surveys across Nigeria, Kenya, Tanzania; no WhatsApp confirmed: https://viamo.io/services/surveys/ ; https://www.rockefellerfoundation.org/wp-content/uploads/2020/05/Data-and-Feedback-from-the-Field.pdf
- U-Report (UNICEF): SMS-origin, now multi-channel (Facebook Messenger, Telegram, WhatsApp, etc. in various countries; Nigeria 2M+ registered by 2017): https://en.wikipedia.org/wiki/U-Report
- Turn.io (Praekelt-incubated): WhatsApp-centric; no documented channel fallback found: https://directory.civictech.guide/listing/turnio
- IPA / IDinsight: IPA published WhatsApp-survey public good with mode experiments vs IVR/SMS. IDinsight: nothing found.
- Pattern in vendor literature: resilience via a workflow/orchestration layer routing across WhatsApp, SMS, USSD: https://www.telerivet.com/blog/blind-spots-communication-multichannel
- Not found: Premise, specific Praekelt/Viamo/IDinsight failover post-mortems.

## Gaps
- No primary Meta statement on unofficial clients; no official Termii/Africa's Talking NGN rate cards; no Argentina RCS data; no Instagram Nigeria penetration; costs per complete are order-of-magnitude estimates.
