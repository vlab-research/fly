/*
 * Migration 37: compress SSTable data blocks with zstd instead of snappy.
 *
 * Background and measurements: documentation/cockroachdb-storage.md,
 * "SSTable compression", and planning/cockroachdb-memory-and-topology-plan.md,
 * priority row 4c.
 *
 * WHY. Disk is the largest cost line that does not need an upgrade to move.
 * Each production store holds ~316-331 GiB of logical live bytes in ~101-108
 * GiB on disk with snappy (~3:1). The data is mostly text and JSON (messages
 * content, responses, state_json), which zstd compresses noticeably better
 * than snappy. The gain on this data has not been measured; 20-35% smaller
 * than snappy is the usual range for text/JSON, not a promise.
 *
 * On v24.1 this is the only compression setting. The backup_storage and
 * backup_transport variants exist only from v24.2.
 *
 * CPU. zstd costs more CPU than snappy to compress and somewhat more to
 * decompress. Compression happens in flushes and compactions, which run in
 * the background; decompression happens on block-cache misses. Production
 * pods use ~0.3-0.4 cores of a 4-vCPU node and have no CPU limit, so this
 * cost is accepted. Watch CPU per pod for a few days (VERIFY below).
 *
 * EFFECT IS GRADUAL. The setting applies only to SSTables written after it
 * commits. Existing files keep snappy until a compaction rewrites them. Hot,
 * frequently rewritten data converts within days; cold data in the bottom
 * level can stay snappy for a long time. Track the physical/logical ratio
 * over days rather than expecting a step.
 *
 * Smaller stores save money only when the PVCs are re-provisioned smaller.
 * GCE persistent disks cannot shrink in place; that happens during the
 * operator migration (plan row 6).
 *
 * ROLLBACK: SET CLUSTER SETTING storage.sstable.compression_algorithm = 'snappy';
 * Files already written with zstd stay readable (compression is per block and
 * recorded in the file) and convert back as compactions rewrite them.
 *
 * APPLY with kubectl exec, not devops/run-migration.sh, whose client can report
 * failure over SQL that committed:
 *   kubectl exec -i -n <ns> gbv-cockroachdb-0 -- ./cockroach sql --insecure \
 *     --database=chatroach < devops/migrations/37-zstd-compression.sql
 * Start with zero under-replicated and unavailable ranges.
 */

SET CLUSTER SETTING storage.sstable.compression_algorithm = 'zstd';

/*
 * VERIFY right after:
 *   SHOW CLUSTER SETTING storage.sstable.compression_algorithm;   -- zstd
 *
 * VERIFY over the following days (the payoff): physical bytes per store
 * against logical live bytes. The ratio should rise from ~3:1.
 *   SELECT node_id, store_id,
 *          round((metrics->>'capacity.used')::float/1024/1024/1024, 1) AS used_gib,
 *          round((metrics->>'livebytes')::float/1024/1024/1024, 1) AS live_gib,
 *          round((metrics->>'livebytes')::float
 *                / (metrics->>'capacity.used')::float, 2) AS live_per_disk
 *     FROM crdb_internal.kv_store_status ORDER BY node_id;
 * livebytes moves with the data itself, so compare the ratio, not used_gib
 * alone.
 *
 * CPU, from a workstation:
 *   kubectl top pods -n <ns> -l app.kubernetes.io/name=cockroachdb
 */
