# Adapter benchmarks (`for-nano`)

Opt-in benchmark harness for the CouchDB/Nano adapter, SAA-5402 / plan P1-9a.
Compares decaf `NanoRepository` operations against direct `nano` client calls
on the same uniquely named CouchDB database: single CRUD, 100-row bulk CRUD,
and filtered aggregates / group-by. Scripts, fixtures, and documentation
only — no runtime or default test-run changes.

## Commands

Run from this package root after building (`npm run build`), with a CouchDB
instance available:

```sh
COUCHDB_BENCH_URL=http://user:pass@host:5984 npm run bench:adapter
COUCHDB_BENCH_URL=http://... npm run bench:adapter:check
COUCHDB_BENCH_URL=http://... npm run bench:adapter:update
```

Alternatively set `NANO_BENCH_HOST` (host[:port]) plus `NANO_ADMIN_USER` /
`NANO_ADMIN_PASSWORD` (defaults mirror the test helpers: `couchdb.admin`).
Without any of these the script prints a skip message and exits 0 — it never
touches the network by default. The runner creates
`bench_nano_<pid>`, seeds the dataset through the direct `nano` client, and
deletes the database at exit. Optional tuning: `NANO_BENCH_ROWS` (default
10000) and `NANO_BENCH_BULK` (default 100). The benchmark is never part of
`test`, `test:all`, or CI.

## Files

- `bench/run-adapter-bench.mjs` — benchmark harness (model with
  `@uses(NanoFlavour)` and `@groupBy()/@count()/@sum()` metadata, decaf vs
  direct `nano` workloads, self-checks, snapshot/check logic).

The committed baseline `tests/fixtures/bench/nano-couchdb-baseline.json` is
generated on the first `--update` run with CouchDB configured (it is not
committed when no CouchDB is reachable, so no fabricated metrics are
recorded).

## What is measured

Same workload matrix as `for-pouch`: `crud.create/read/update/delete`,
`bulk.createAll/readAll/updateAll/deleteAll.100`,
`aggregate.count/sum/avg.filtered`, and `aggregate.groupBy`, each reporting
`decaf`, `direct`, p50/p95/p99, ops/sec, and the decaf/direct `ratio`. Filtered
aggregates pass an explicit large `limit` on both sides twice: CouchDB Mango
defaults to 25 rows per query. Every timed operation validates its result; a
mismatch aborts the run.

## Thresholds and budgets

- `latencyRegressionRatio: 2.5` per variant vs the snapshot baseline.
- `targetMemoryCrudOverheadRatio: 2.0` / `targetRemoteCrudOverheadRatio: 1.15`
  recorded plan targets (evidence only; `--check` gates regressions).
- Baselines are machine-dependent; `--check` is opt-in and intended for the
  same machine/runner as the snapshot.

## Plan P1-6 / P2-9 consumption

P1-6 (`SAA-5412`, CouchDB server-side aggregation) and P2-9 index-lifecycle
work use these workloads (together with `for-pouch` and the `for-couchdb`
query-translation bench) for before/after evidence.
