# Incident 2026-12-07: `gbv` upgraded with the vlab chart

**Status: resolved 12:00 UTC.** Follow-ups are at the end.

## Summary

An agent deploying the vlab platform ran `helm upgrade gbv` in `vprod` with the
**vlab repo's chart** (`vlab/devops/helm`, chart `vlab-0.1.0`). Release `gbv` is
the Fly platform, deployed from **this repo's** `devops/vlab` chart (`vlab-0.0.1`).
The two charts share a name, the namespace and a CockroachDB cluster, and
nothing stopped one being installed under the other's release.

The vlab chart renders none of Fly's resources, so Helm deleted all of them:
CockroachDB, Redis, replybot, hermes, the dashboard, scribble, every Fly
deployment, and the seven `vlab-prod-*` KafkaTopic resources. Deleting a
KafkaTopic makes the Kafka operator delete the topic itself, so all seven
production topics were dropped from Kafka with their history.

The Fly platform was down for about 7 minutes and lost its Kafka history. No
database data was lost: the CockroachDB and Redis PVCs outlive their
StatefulSets and were reattached.

## Timeline (UTC)

| time | event |
|---|---|
| 11:30:54 | `gbv` rev 715: `helm upgrade gbv` with the vlab chart. Fails on an ingress host conflict with `vlab-dashboard`, but leaves `gbv-vlab-dashboard` and `gbv-vlab-conf-dashboard` behind. |
| 11:34:35 | rev 716: `helm rollback gbv 714` fails with `metadata.resourceVersion: Invalid value: 0` on PDBs, KafkaTopics and ServiceMonitors. |
| 11:34:49 | **rev 717: the vlab chart is applied to `gbv` again and succeeds.** Helm deletes every rev-714 resource. Fly is down. |
| 11:35:14 | The Kafka operator deletes `vlab-prod-chat-events`, `-state`, `-response`, `-payment`, `-chat-log`, `-commands` and `vlab-exports`. |
| 11:37 | `vlab` rev 162 fails in its migration hook (unrelated; `vlab` stays on rev 161). |
| 11:41–11:42 | The agent re-creates the rev-714 objects with `kubectl apply` from the stored manifest. Pods come back, CockroachDB reattaches its PVCs, topics come back empty. Helm no longer owns any of it. |
| 11:50 | All 35 cronjobs in `vprod` suspended, so the nine duplicate `gbv-vlab-*` cronjobs rev 717 created (`swoosh`, `adopt-ads`, `adopt-audience`, …) cannot run alongside the real `vlab-*` ones. None had fired. |
| 11:53–11:57 | Read-only check: every consumer group attached with lag 0 on the new topics, CockroachDB 4/4 live in secure mode, no errors past startup. |
| 11:57:11 | **`gbv` rev 718: `helm upgrade gbv vlab -f values/production.yaml -n vprod --take-ownership` from `origin/main` (`6df037a4`).** Helm adopts the restored objects, deletes the nine duplicate cronjobs. No pod restarts. |
| 11:58 | The two rev-715 leftover dashboards and their Services deleted. |
| 12:00:35 | Cronjobs unsuspended; exodus, `dean-payments` and `dean-timeouts` run and succeed. |

## Impact

- **Fly platform down about 7 minutes** (11:34:49 to ~11:42), with a few more
  minutes of startup restarts while Redis, Kafka and CockroachDB became ready.
  The webhook ingress and hermes were deleted, so webhooks in that window were
  not received; Meta retries some of them.
- **Kafka history lost** on the seven topics: 31 days of `chat-events` and the
  rest. The topics only carry messages in flight, so this costs replay history,
  not data of record. Events produced but not yet consumed at 11:35 were lost.
- **Consumers recovered without intervention**: their committed offsets were
  past the new topics' end, and each group reset to the new log.
- **No database loss.** CockroachDB and Redis reattached their original PVCs.
- **No duplicate vlab cronjob ran.**

## Why the rollback failed

Not established. The `resourceVersion: Invalid value: 0` errors all came from
CRD-backed objects (KafkaTopic, ServiceMonitor) and one PDB. The nine objects
`--take-ownership` did not stamp with Helm's ownership annotations in rev 718
are the same seven KafkaTopics and two ServiceMonitors. They are in rev 718's
manifest, so Helm manages them.

A retry with `helm rollback --force` was proposed during the incident and
would have made things worse: `--force` deletes and recreates objects it
cannot patch, and deleting a KafkaTopic deletes the topic again.

## How it was restored, and why that way

The values deployed in rev 714 are identical to `devops/values/production.yaml`
on `origin/main`, and the chart there renders the same objects. So the restore
is an ordinary upgrade from `origin/main`. The objects re-created by
`kubectl apply` carried no Helm ownership metadata, which Helm refuses to
adopt ("invalid ownership metadata"); `--take-ownership` adopts them in the
same upgrade. A three-way, server-side `helm diff` beforehand showed no change
to any of the 70 objects, only the removal of the rev-717 cronjobs.

A local checkout of `main` was a month stale and lacked the CockroachDB
secure-mode values. Deploying from it would have taken CockroachDB out of
secure mode. Deploy from a fresh `origin/main`.

## What changed so this does not recur

- The vlab chart fails to render unless the release is `vlab`, so
  `helm upgrade gbv` with it aborts before touching the cluster
  (vlab repo, `devops/helm/templates/_release-guard.tpl`).
- Every KafkaTopic, and every Redis object, carries
  `helm.sh/resource-policy: keep`, so Helm never deletes them
  (`devops/vlab/templates/topics.yaml`, `devops/values/*.yaml`).
- The vlab repo's `devops/README.md` states its deploy command and that `gbv`
  is not its release.

## Follow-ups

- **GitOps** ([VIR-147](https://linear.app/vlab-research/issue/VIR-147)):
  deploys run from GitHub, not from laptops or agents.
- **CockroachDB StatefulSet has no `keep`**: chart 13.0.3 annotates its pods
  but not the StatefulSet. Options are a Helm post-renderer or a newer
  subchart. The PVCs already survive deletion, so the exposure is downtime.
- **`vlab` migration hook** still fails (rev 162). `vlab` is on rev 161.
- **Deploy the `keep` change** to `vprod`: merged to `main`, not yet applied.
