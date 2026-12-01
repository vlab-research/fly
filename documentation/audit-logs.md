# Audit Logs

Audit logs record who changed what in GCP project `toixotoixo` and in the GKE
cluster `toixo`. They are kept separately from application logs, which live in
Loki (`devops/LOGGING.md`).

## Where they are kept

| Store | What | History | Cost |
|---|---|---|---|
| Cloud Logging `_Required` bucket | Admin Activity, System Event and Access Transparency audit logs, for GCP and the Kubernetes API | **400 days**, locked by Google, queryable in Logs Explorer | Free |
| `gs://vlab-research-audit-logs` | The same logs plus any Data Access and Policy Denied audit logs, minus Kubernetes lease renewals | **3 years**: Standard for 30 days, then Archive | ~$1–2/month |

The archive is written by sink `audit-logs-archive`, and its bucket, sink and
IAM are in `infra/envs/prod/audit.tf`. The sink writes hourly batches of JSON
files under `cloudaudit.googleapis.com/<log>/<YYYY>/<MM>/<DD>/`.

The bucket has a **3-year retention policy**, so no object can be deleted or
overwritten before it is 3 years old, not even by a project owner. The policy is
**not locked**: it can still be shortened or removed. Locking makes it
permanent (it can then never be shortened, and the bucket cannot be deleted
until every object has aged out). Lock it when an auditor needs the archive to
be tamper-proof:

```bash
gcloud storage buckets update gs://vlab-research-audit-logs --lock-retention-period
```

### What is filtered out, and why

`io.k8s.coordination.v1.leases.update` is dropped from the archive. Every
Kubernetes controller rewrites its leader-election lease every few seconds; it
is most of the Kubernetes audit volume and records nothing a person or workload
did. `_Required` still has it for 400 days.

## Volume (measured 2026-12-01)

Kubernetes API audit logs are ~1.85 GiB/day; GCP-service audit logs are a few
MiB/day. Of the Kubernetes volume, most is lease renewals (filtered out of the
archive) and the Job controller retrying `gbv-cockroachdb-rotate-self-signer-client`
pods in `vprod` and `vstag` (see below).

## Gaps (as of 2026-12-01)

Not fixed; recorded so certification work starts from an honest list.

1. **CockroachDB runs `--insecure` in production.** No TLS between clients and
   the database or between nodes, and no SQL authentication: any pod in the
   cluster can connect as `root`. This is the largest gap.
2. **The CockroachDB cert-rotation CronJob has never succeeded.** The chart
   renders `gbv-cockroachdb-rotate-self-signer-client` in `vprod` and `vstag`,
   but its service account does not exist because TLS is off. ~176 Jobs are
   stuck retrying, which fills the Kubernetes audit log. Disable the self-signer
   rotation in `devops/values/<env>.yaml` (or turn TLS on, which fixes both).
3. **Data Access audit logs are off** (the GCP default). Reads of the CRDB
   backup bucket, the media buckets and IAM are not recorded. They are switched
   on per service for the whole project, and they are billed as ingestion. For
   IAM and Resource Manager the volume is tiny. For Cloud Storage it includes
   every object the nightly backup writes, so measure before enabling it.
4. **Nothing alerts on audit events.** Typical first alerts: IAM policy changes,
   new service-account keys, firewall changes, and `kubectl exec` into
   production pods.
5. **The cluster and node pool are not in Terraform**, so their security
   settings (Workload Identity, shielded nodes, network policy) are not
   reviewable in a diff.
