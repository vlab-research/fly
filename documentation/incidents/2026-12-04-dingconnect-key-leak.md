# Incident: DingConnect API key leaked through this public repository

**Date of loss:** 2026-12-04 · **Exposure:** 2026-08-11 to 2026-12-04 · **Status:** contained; follow-ups open

## Summary

A DingConnect API key was written in plain text into two planning documents,
which were committed to this repository on 2026-08-11. The repository is
public. On 2026-12-04, someone used the key to buy 504 gift cards (almost all
Amazon USA) through DingConnect's API, worth **$2,959.51**, over two and a
half hours. The spending set off **five automatic $500.00 card top-ups**.

Nothing in our systems was broken into. The key was simply readable by
anyone, for almost four months.

## Impact

- **Money:** 504 delivered gift cards, $2,959.51 of DingConnect balance. The
  balance was refilled by $2,500.00 of automatic top-ups on our card that
  morning; the rest came from the balance already there.
- **Recruitment payouts:** none were affected. World Bank studies pay through a
  different DingConnect key, and their transfers kept flowing throughout.
- **Participant data:** none involved. The key can send transfers and read
  transfer history; it gives no access to Fly or its data.

## What happened

The key was written into documents that an AI coding agent produced while
building Fly's DingConnect integration. Those documents were committed with a
batch of other planning files in `798976ea` ("docs(planning): commit the
accumulated planning documents"), 2026-08-11, straight to `main`.

The key itself lived in `dinersclub/.env-ding`, which **was** gitignored, as
intended. The agent copied it out of that file into its notes. In
`planning/dinersclub-env-setup-findings.md`, under the heading **"Security
Considerations"**, it wrote:

> 1. **`.env-ding` must never be committed** - Contains API key `<the key>`
>    - Gitignore rule prevents accidental commits
>    - Should be managed via: secrets manager, environment variables in CI/CD, or secure file sharing

and in `planning/dingconnect-implementation-complete.md`:

> - **File**: `.env` or `.env-ding` (loaded separately for security)
> - **Current Value** (in `.env-ding`): `<the key>`

That is: a warning never to commit the file because it contains the key,
followed by the key, in a document that was committed. The gitignore did
exactly what it was designed to do, and it did not matter.

## Timeline (UTC)

| When | What |
|---|---|
| 2026-08-11 23:52 | `798976ea` puts the key on public `main` in two planning documents. |
| 2026-08-11 → 12-04 | Key publicly readable. Nothing alerts: GitHub's secret scanning does not recognise DingConnect keys, and the repo ran no secret scanner. |
| 2026-12-04 08:58:31 | First transfer, reference `qa18346-amz5-…`, status "Test Successful" (no money moves). |
| 08:58:44 | Same reference with `real` appended (`qa18346-amz5real-…`): the first paid gift card. |
| 09:02 → 11:32 | Batches of up to 85 cards under references `qa18406-1…` to `qa19090-7…`, up to ten a minute. 18 fail. |
| 09:12 → 10:35 | Five automatic $500.00 top-ups refill the balance from our card. |
| 11:32:03 | Last transfer. The balance is nearly empty. |
| ~11:30 | DingConnect's transfer-history API starts returning HTTP 500 for every request. |
| ~11:40 | **Found by accident** while pulling DingConnect data for monthly reimbursable invoicing: 504 US gift cards on an account that only pays participants in Kenya, Morocco and Latin America. |
| ~11:44 | Every DingConnect API key revoked (the old key now answers 401), then rotated; DingConnect portal password changed. |
| by 12:01 | Reloadly API keys rotated; Fly dashboard password changed. |
| ~12:02 | Key found in the two planning documents on public `main`, by searching every local file and repository for its value. |
| 12:10 | Key and a second exposed value scrubbed, and secret scanning added ([#265](https://github.com/vlab-research/fly/pull/265)). |

## How we know it was the repository

- **No new API key was created** on the DingConnect account, and the portal
  cannot display an existing key. So whoever made the transfers already held a
  key, rather than logging in and taking one.
- The key on GitHub was the one Fly's DingConnect integration was set up with,
  and the transfers ran under the API user that integration uses.
- The transfers were made with free-form references and SKUs that no Fly
  survey has ever used, which fits someone calling DingConnect's API directly,
  not something going through Fly.

**Still to confirm:** we have asked DingConnect for the first characters of the
key the transfers were made with. If they match the leaked key, the cause is
settled.

## Cause

Every `.env` file was gitignored and our secrets were kept in `.env` files, as
intended. An agent wrote the contents of one of those `.env` files into a
planning document, and that planning document was committed.

## Done

- All DingConnect API keys revoked and rotated; portal password changed.
- Reloadly API keys rotated as a precaution (not found in any public
  repository); Fly dashboard password changed.
- The key, and a local-development MinIO password published in the same batch
  commit, replaced with placeholders ([#265](https://github.com/vlab-research/fly/pull/265)).
  **Both remain in git history and are treated as burned.** Rewriting history
  would not un-publish them.
- Secret scanning: gitleaks with a DingConnect rule (the default rules caught
  only one of the key's three occurrences), a pre-commit hook, and a CI job on
  every push and pull request ([#265](https://github.com/vlab-research/fly/pull/265)).
- DingConnect asked which key was used.

## Open

- [ ] DingConnect: confirm which key was used.
- [x] A full history scan of all 193 `vlab-research` and personal
      repositories (every commit on every branch), against gitleaks' rules and
      every real secret value held locally. It found other credentials exposed
      in older commits, mostly from 2015-2023. Rotating them is tracked
      privately.
- [ ] Check whether the production MinIO root credential is the same as the
      local-development one that was published, and rotate it if so.
- [ ] Turn off or cap automatic top-up on DingConnect and Reloadly; keep wallet
      balances small.
- [ ] Alert on payout activity outside what a study is configured to pay
      (country, product, rate).
- [ ] Replace the plaintext `.env` secrets model (below).
- [ ] Further hardening of how Fly stores and serves credentials. Tracked
      privately until done, because describing an unfixed weakness in a public
      repository invites its use.
- [ ] Decide how the $2,959.51 is booked.

## Lessons

- **A gitignored `.env` file does not keep a secret out of the repository.**
  An agent that can read the file can write its contents anywhere, including a
  file that gets committed. Secrets must live where agents cannot read them.
- **This repository is public. Scan every commit,** with a rule for any secret
  that has no recognisable prefix.
