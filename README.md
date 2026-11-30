# Haystack Object Store

A small replicated photo service implementing the Lab 3 HTTP contract. The API accepts PNG uploads, produces full and thumbnail WebP variants, and writes each variant to two independent append-only photo stores.

## Start

Requirements: Docker Desktop / Docker Engine with Compose, and Python 3.9+ for the course checker. The Compose memory limits add up to 2.125 GiB, under the required 4 GiB. Each component has a separate named volume; the directory and two photo-store volumes contain durable data, while cache persistence is disabled. Keep generated data below the course's 20 GiB disk budget.

From this directory, run:

```sh
docker compose up -d --build --wait
```

The service is available at `http://localhost:8080`. Only NGINX publishes a host port. Stop it with `docker compose down`; omit `-v` to preserve photo data. `docker compose down -v` deletes all persisted photo and directory data.

## Required configuration and checker

`haystack.env` defines the grader-facing settings:
```t
BASE_URL=http://localhost:8080
STORE_CONTAINERS=store1,store2
CACHE_CONTAINER=store-cache
NETWORK=haystack_net
```

Run the included standard-library-only checker with the values from that file:

```sh
python3 haystack_check.py --base http://localhost:8080 --stores store1,store2 --cache store-cache --network haystack_net --json result.json
```

The supplied checker covers health, upload, both variants, unknown IDs, 50 unique uploads read back twice, concurrent reads, cache counters, delete-after-cache, store restart, one-store failure and recovery, cache failure, and a one-store network partition and recovery. Docker-dependent checks run only when their corresponding flags are supplied. It exits nonzero if any check fails. `result.json` contains the per-check outcomes; the concurrent-read p50/p99 values are printed and saved as that check's detail.

After the checker completes, fetch the service's own Prometheus metrics and create the report graph:

```sh
python3 make_metrics_graph.py --base http://localhost:8080 --output metrics.svg
```

## HTTP contract

- `POST /photos`: non-empty PNG body with `Content-Type: image/png`; returns `201` and `{"id":"..."}`.
- `GET /photos/{id}?size=full|thumb`: returns WebP bytes. The default size is `full`; unknown sizes return `400`, unknown or deleted IDs return `404`.
- `DELETE /photos/{id}`: returns `204`. Subsequent reads return `404` even after the data was cached.
- `GET /healthz`: returns `200` when the directory and at least one store are reachable.
- `GET /metrics`: Prometheus text metrics for cache hits/misses, successful read latency p50/p99, and disk operations.

## Design

```mermaid
flowchart LR
  Client --> NGINX --> API
  API --> Directory
  Directory --> DirCache[(Directory Redis cache)]
  API --> Store1[Store 1: append-only pack + index]
  API --> Store2[Store 2: append-only pack + index]
  Store1 --> StoreCache[(Store Redis cache)]
  Store2 --> StoreCache
```

Each photo variant is stored on both store volumes before the directory publishes its metadata. Reads consult the directory, then request the variant from each store in turn; the store cache serves hot bytes and a cache miss reads one pack-file record. A miss currently takes one `open` and one positional `read` call (reported as two disk operations); a cache hit takes zero pack-file operations. The directory and store indexes are in memory and rebuilt from append-only JSONL journals at startup. Deletion appends tombstones and invalidates cache keys. Pack files are append-only, so reclaiming deleted bytes requires an offline compaction procedure; compaction is not automated in this starter.

Each photo has two copies, on `store1` and `store2`. The Compose services have separate containers and network namespaces; the directory and stores have separate persistent volumes. Redis caches are deliberately volatile and can be rebuilt by normal reads. Read fallback survives one unavailable store, and the write path requires both replicas before publishing a new directory entry.

Compose is the required single-machine grader setup. For a multi-laptop demonstration, place containers on separate machines and connect them with a private network such as a mesh VPN. A single-machine Docker network test does not prove multi-host behavior; the report should explain that a real partition can delay/fail requests differently and requires reachable service addresses, firewall rules, and network routing across hosts.


