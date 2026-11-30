# Lab 3: Haystack Object Store 


## Team
Full name | University ID |  |
|---|---|---|
|  
Omar Mohamed Labib| 8758 | 
    Kirolos Morkos                                                                                    8622
Mazen Wael                                                                                         9057
Assem Ahmed                                                                                      8740|

## Design and host layout

NGINX is the public reverse proxy on port 8080. The API accepts PNG bytes, creates full and thumbnail WebP variants, writes each variant to both photo stores, and publishes metadata only after those writes complete. The directory owns photo metadata and store placement. Each photo store owns an append-only pack file and a JSONL index journal. Redis provides volatile caches; separate directory and store cache processes prevent a cache outage from removing the durable copy.

```mermaid
flowchart LR
  Client --> NGINX --> API
  API --> Directory
  Directory --> DirectoryCache[(Directory Redis)]
  API --> Store1[Store 1: pack + journal]
  API --> Store2[Store 2: pack + journal]
  Store1 --> StoreCache[(Store Redis)]
  Store2 --> StoreCache
```

### Write flow

1. The client sends PNG bytes to `POST /photos`.
2. The API validates and converts the image to full and thumbnail WebP variants.
3. Each variant is appended to both independent store volumes; each store appends an index event.
4. After both replicas acknowledge their writes, the API publishes the metadata in the directory.

### Read flow

1. The API looks up metadata in the directory and rejects unknown/deleted IDs.
2. It asks each configured store for the requested variant until one succeeds.
3. A store cache hit returns the bytes without accessing its pack file. On a miss the store opens its pack and reads the indexed byte range, then caches the bytes.
4. The API returns WebP bytes. `X-Cache` and `X-Disk-Ops` from the selected store feed the API's Prometheus metrics.

### Delete and recovery

The directory records a delete tombstone and invalidates its cached metadata. The API sends deletes to both stores; stores append tombstones, remove both variants from their in-memory indexes, and invalidate cache keys. A directory or store rebuilds its in-memory map by replaying its journal at startup. Redis data is disposable and is filled again on demand. Deleted pack bytes are not reclaimed automatically; reclaiming them requires an offline compaction that rewrites live records and their offsets.

## Design questions and tradeoffs

- **Copies and placement:** two copies of every full and thumbnail variant, on `store1` and `store2`. This tolerates one store being unavailable for reads. Writes require both stores, favoring consistent published replicas over write availability during a store outage.
- **Failure detection:** internal API-to-directory/store requests time out after 2.5 seconds. This bounds waits during a network cut and lets reads try the other replica; it trades off slower fallback against allowing more time for a slow but healthy store.
- **Store memory and read cost:** each store keeps the latest offset, header length, and byte length per `(photo ID, variant)` in memory. A cold store read performs one file open and one positional read (two reported disk operations); a Redis hit performs zero pack-file operations. The complete object bytes reside in Redis only until cache eviction/expiry.
- **Cache behavior on replacement/deletion:** a new store write invalidates that store's variant cache key; a delete invalidates both variants in both stores and the directory metadata. Tombstones prevent stale cached bytes from being returned through the API.
- **Restart rebuild:** the directory replays its JSONL journal; each store replays its index journal while the append-only pack remains on its named volume. The supplied checker restarts stores and verifies that recorded photos remain readable and deleted photos remain deleted. Because Redis is left running, this black-box check may serve warm bytes and does not isolate index replay from cache behavior.
- **Space reclamation:** pack files are append-only, including after deletes and replacements. This starter intentionally does not compact online; operational compaction would need a safe snapshot/rewrite/swap procedure and index replacement. Disk use must be monitored within the 20 GiB course budget.
- **Deployment limits:** Compose memory limits total 2.125 GiB, below 4 GiB. Every service has a separate named volume; only directory/store volumes hold durable application data, while Redis persistence is disabled so caches remain disposable. Compose's single-machine network is suitable for grading but does not demonstrate cross-host routing or real network partitions.

## Failure and performance results

Run the actual checks and save their output:

```sh
python3 haystack_check.py --base http://localhost:8080 --stores store1,store2 --cache store-cache --network haystack_net --json result.json
python3 make_metrics_graph.py --base http://localhost:8080 --output metrics.svg
```

**Measured result:** include the command output and state whether every check passed. The supplied script covers health, upload/variants, unknown IDs, 50 unique objects, 200 reads across 16 workers, cache hits, deleted warm-cache reads, store restart, one-store loss, cache loss, and one-store network isolation/recovery. The JSON file contains each check's status and detail; the concurrency check detail reports p50 and p99 latency.

| Measurement | Actual result from `result.json` |
|---|---:|
| Read latency p50 (ms) | _Run checker_ |
| Read latency p99 (ms) | _Run checker_ |
| Cache hits | _Run checker_ |
| Cache misses | _Run checker_ |
| Average disk operations per successful read | _Run checker_ |

The separate graph helper fetches the API's Prometheus metrics and writes `metrics.svg`. Include the generated chart with the final report and briefly interpret it using the actual workload and machine conditions.


**Measured failure results:** 
## Single machine versus multiple hosts

The grader's Compose setup places all services on one Docker network on one machine. Container isolation and network disconnection checks demonstrate service-level behavior, but not host failure, cross-laptop latency, real routing, or a physical network partition. In a multi-laptop deployment, containers need addresses reachable across the chosen Wi-Fi/hotspot/VPN, and firewall/routing rules must permit service traffic. A host outage can remove a store and its local volume; durability then depends on the remaining copy and restoring the failed host's persisted volume. Include the actual topology used for the demonstration.

## Challenges

