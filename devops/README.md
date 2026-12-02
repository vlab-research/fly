# FLY Deployment

## Setting up dev environment

You will need to install [kind][1] as well as [MkCert][2] in order to run the full development setup

Once installed you can simply run:

```bash
make dev
```
> This takes quite a while, you can watch the pods starting by running `kubectl get pods` in another terminal

Once this is done you can run the integration tests by running:

```bash
make dev-integration-tests
```

This will create a test runner which you can follow by running

```bash
kubectl logs -f -l app=testrunner --tail -1
```

## Testing a migration's query plans locally

`make test-db` builds a schema from `migrations/*.sql`. That schema is not
production's. Production has extra legacy indexes and lacks some columns; the
list is in `documentation/cockroachdb-storage.md`, under "How everything except
`messages` is read".

To make the local optimizer choose the plans production chooses, without
copying production data:

1. On production (read-only), dump each table's statistics:
   `SHOW STATISTICS USING JSON FOR TABLE <t>`.
2. Locally, turn off automatic collection:
   `SET CLUSTER SETTING sql.stats.automatic_collection.enabled = false`.
3. Locally, load the statistics: `ALTER TABLE <t> INJECT STATISTICS '<json>'`.
4. Load some synthetic rows, so `EXPLAIN ANALYZE` has real reads to report.

CockroachDB pauses an index backfill when less than 5% of the store's disk is
free (`kv.bulk_io_write.min_capacity_remaining_fraction`). A local build on a
nearly full laptop disk fails in that way. Check free space on every production
node before applying a `CREATE INDEX` migration.

## Running Integration Tests
**NOTE:** this is a resource intensive process that takes a fair amount of time
please be patient

In order to run integration tests you will need to have access to a kubernetes
cluster. All the dependencies will be created in a single namespace

```bash
make integration-tests
```

## Updating Helm Charts

We use the OCI registry to configure helm charts therefore you should do the
following to update a helm chart

1. You will need to configure authentication for the OCI registry

```bash
gcloud auth login
gcloud auth configure-docker us-west1-docker.pkg.dev
```
> NOTE the following commands will only work if you have access to the OCI
registry and the `toixotoixo` project

2. Go to the application directory you want to update the chart for

```bash
cd ../${application}
```

3. Update the chart there, remember to update the version in the `Chart.yaml` file

4. Build the chart with the following command (requires Helm 3)

```bash
helm package chart
```

5. push the built chart to the repository

```bash
helm push ${application}-${version}.tgz  oci://us-west1-docker.pkg.dev/toixotoixo/vlab-research/charts
```

**NOTE:** Tags are immutable, you will not be able to overwrite a tag that is
already created in the OCI registry

6. Update the chart version in the main charts [Chart.yaml](./vlab/Chart.yaml)

7. Update the main charts dependencies

```bash
cd vlab/
helm dependency update
```

## Troubleshooting OCI Registry Access

If you encounter a 403 Forbidden error when trying to access the OCI registry:

1. **Check your authentication:**
   ```bash
   gcloud auth list
   ```

2. **Verify you have access to the project:**
   ```bash
   gcloud projects list --filter="projectId:toixotoixo"
   ```

3. **Reconfigure Docker authentication if needed:**
   ```bash
   gcloud auth configure-docker us-west1-docker.pkg.dev
   ```

4. **Test access by pulling a chart:**
   ```bash
   helm pull oci://us-west1-docker.pkg.dev/toixotoixo/vlab-research/charts/replybot --version 0.0.1
   ```

[1]: https://kind.sigs.k8s.io/docs/user/quick-start/
[2]: https://github.com/FiloSottile/mkcert#installation 
