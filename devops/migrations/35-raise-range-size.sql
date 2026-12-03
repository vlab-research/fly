/*
 * Migration 35: raise the range size to CockroachDB's stock 512 MiB.
 *
 * Supersedes migration 30 for chatroach.messages. Background and measurements:
 * planning/cockroachdb-memory-and-topology-plan.md, Part 2.
 *
 * WHY. This cluster still carries the pre-v21.1 defaults (64 MiB max, 16 MiB
 * min) in RANGE default. Zone configs are stored data, so upgrades never
 * changed them. Ranges sit near the 64 MiB ceiling, which leaves production at
 * ~15,000 replicas per node on 4 vCPU machines. Every replica costs Go heap and
 * Raft tick CPU, and replica count is the part of CockroachDB's memory we can
 * lower without an upgrade. On production this cut replicas per node ~4x.
 *
 * WHY messages IS SET EXPLICITLY. messages holds ~85% of the ranges. Wherever
 * migration 30 was applied, its table-level zone shields messages from a
 * RANGE default change, so leaving it out would forfeit most of the win. Migration 30 kept 64 MiB
 * because staging rows are wide (avg 34.8 KB, max 351 KB). Range size bounds
 * bytes, not rows: a 512 MiB range is the same size whatever its row width,
 * and 512 MiB is the stock size CockroachDB runs every table at. Production
 * rows average ~1.1-1.5 KB.
 *
 * Both zones are updated with USING, not DISCARD, so every other field keeps
 * its current or inherited value. In particular gc.ttlseconds (90000 on
 * production, set on RANGE default) must not change: backups rely on that
 * window. Where migration 30 was never applied, the messages statement creates
 * a table zone that sets only these two fields.
 *
 * System zones (meta, liveness, system, timeseries) carry their own explicit
 * 64 MiB values and are deliberately left alone: they are small, run at
 * num_replicas = 5, and hold the cluster's own metadata.
 *
 * EFFECT IS GRADUAL. Nothing is rewritten when this commits. The merge queue
 * then folds adjacent ranges together in the background over hours to days.
 * It merges a pair only when both are under range_min_bytes, so ranges settle
 * between 128 and ~256 MiB, not near 512 MiB.
 * Apply outside a traffic peak and watch read amplification and p99 latency in
 * the DB Console. Merges re-replicate data, so start with zero
 * under-replicated ranges.
 *
 * ROLLBACK: re-run the two statements with range_min_bytes = 16777216,
 * range_max_bytes = 67108864. Ranges already merged split again only as they
 * grow or under load, so the replica count does not drop back at once.
 *
 * APPLY with kubectl exec, not devops/run-migration.sh, whose client can report
 * failure over SQL that committed:
 *   kubectl exec -i -n <ns> gbv-cockroachdb-0 -- ./cockroach sql --insecure \
 *     --database=chatroach < devops/migrations/35-raise-range-size.sql
 */

ALTER RANGE default CONFIGURE ZONE USING
  range_min_bytes = 134217728,  -- 128 MiB
  range_max_bytes = 536870912;  -- 512 MiB

ALTER TABLE chatroach.public.messages CONFIGURE ZONE USING
  range_min_bytes = 134217728,
  range_max_bytes = 536870912;

/*
 * VERIFY right after (config):
 *   SHOW ZONE CONFIGURATION FOR RANGE default;
 *   SHOW ZONE CONFIGURATION FOR TABLE chatroach.public.messages;
 *     -- gc.ttlseconds must be unchanged on both (90000 on production)
 *   SELECT target, raw_config_sql FROM crdb_internal.zones
 *    WHERE target LIKE 'TABLE chatroach.%' OR target LIKE 'INDEX chatroach.%';
 *     -- any other chatroach object pinned to 64 MiB is not covered here
 *
 * VERIFY over the following days (the payoff):
 *   SELECT count(*) AS ranges FROM [SHOW RANGES FROM DATABASE chatroach];
 *   SELECT node_id, round((metrics->>'replicas')::float, 0) AS replicas
 *     FROM crdb_internal.kv_store_status ORDER BY node_id;
 *   SELECT node_id,
 *          round((metrics->>'sys.go.allocbytes')::float/1024/1024/1024, 2) AS go_heap_gib
 *     FROM crdb_internal.kv_node_status ORDER BY node_id;
 * Ranges and replicas should fall steadily, then level off.
 */
