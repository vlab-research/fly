# Prod-only migrations

Migrations in this directory require resources that don't exist in dev/test
environments — e.g., a real GCS bucket, GKE Workload Identity, an Enterprise
license, or another live external dependency.

Bulk dev runners (`Makefile` `test-db` target, `scripts/bootstrap-fly.sh`) glob
`migrations/*.sql` and skip subdirectories, so anything here is automatically
excluded from the dev migration run.

To apply one of these against prod:

```bash
./devops/run-prod-migration.sh devops/migrations/prod/<file>.sql
```

The runner takes an explicit path, so it doesn't care about the subdirectory.

## When to put a migration here vs. at the top level

- Top-level `migrations/`: pure schema changes (CREATE TABLE, ALTER, INDEX, etc.)
  that work on any CRDB cluster.
- `migrations/prod/`: anything that fails without external prod-only resources.
  Typical examples: `CREATE SCHEDULE FOR BACKUP` pointing at GCS, license-gated
  features, statements referencing prod-specific cluster settings.
