# Health checks

Neotoma exposes three public health routes. None needs sign-in. Each one proves less than its name suggests, so this page states what each proves and what it does not.

## What each check proves

| Route                | Status code decided by                                   | Proves                                                                                                                           | Does not prove                                                                                       |
| -------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `GET /health`        | Nothing (always 200 while the process answers)           | The process is up and serving HTTP.                                                                                              | Anything about the database or the disk. It answers 200 through a total read outage.                 |
| `GET /ready`         | The database read and rolled-back database write probes. | The ordinary read path completes a one-row query and the ordinary transactional writer accepts an update within their deadlines. | That heavier reads complete, that a full store commits, or that the database file on disk is intact. |
| `GET /ready/storage` | The storage write probe.                                 | The volume holding the database file has free space above the floor and accepts a small synced file write.                       | That the database itself accepts writes. See below.                                                  |

## Storage write probe

The probe runs in two steps:

1. It reads free space on the volume that holds the database file and compares it with `NEOTOMA_READY_MIN_FREE_MB`.
2. If free space is above the floor, it writes and fsyncs one small fixed-name file, `.neotoma_ready_write_probe`, in the same directory. Each probe overwrites the same file, so nothing accumulates.

This separate probe writes a file, not a database row. A passing storage probe does not prove the database accepts writes. It does catch a full or read-only data volume.

`GET /ready` also runs a database transaction through the ordinary writer connection. It updates at most one existing `sources` row to its current ID, then deliberately rolls the transaction back. A passing result means the writer lock and update path answered; no record remains. The write result is cached and concurrent requests share one probe. A timed-out operation is not repeated while it remains pending. A passing result cannot guarantee that a later full store operation commits.

`checks.database` and `checks.database_write` report `ok`, `slow`, or `failed`. Slow means the check answered after its warning threshold but before its deadline; it returns HTTP 200. Failure or timeout on either database path returns HTTP 503. `database_write_latency_ms` and `latency_ms` report probe durations; `database_write_reason` and `error` use fixed reason codes only. No data values, IDs, paths, or configuration values are returned.

`GET /ready` reports the probe result in its body as `checks.storage_write` (`ok`, `failed` or `skipped`), with a short `storage_write_reason` when the result is not `ok`. By default this does not change the status code. On a single-machine instance a failing traffic check removes the machine, which would also stop the reads that still work. Set `NEOTOMA_READY_REQUIRE_WRITE=1` to make a failed write also return 503 from `GET /ready`.

`GET /ready/storage` returns 503 when free space is below the floor, the free-space read fails, or the write fails or times out. It returns 200 otherwise, including when the probe is disabled (`skipped`). Use it for an alerting check that should not take the machine out of service.

Responses carry only a fixed reason code: `below_free_space_floor`, `free_space_check_failed`, `write_failed`, `write_timeout` or `disabled`. Paths, sizes and raw error text go to the server log.

## Load and caching

These routes are public, so the probe result is cached for `NEOTOMA_READY_WRITE_CACHE_MS`, and concurrent requests share one in-flight probe. Request volume cannot turn into write volume: at most one probe write happens per cache interval. Failures are cached too. If a previous probe write is still hung, a new probe reports `write_timeout` instead of starting another write.

## Configuration

| Variable                            | Default | Effect                                                                                                                     |
| ----------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------- |
| `NEOTOMA_READY_DB_TIMEOUT_MS`       | `20000` | Bound for the database read probe (floor 1000).                                                                            |
| `NEOTOMA_READY_DB_SLOW_MS`          | `5000`  | Warning threshold for an answering read (floor 1).                                                                         |
| `NEOTOMA_READY_DB_WRITE_TIMEOUT_MS` | `5000`  | Bound for the database transaction probe (floor 500).                                                                      |
| `NEOTOMA_READY_DB_WRITE_SLOW_MS`    | `1000`  | Warning threshold for an answering database write (floor 1).                                                               |
| `NEOTOMA_READY_DB_WRITE_CACHE_MS`   | `30000` | Cached database write result duration (floor 1000).                                                                        |
| `NEOTOMA_READY_MIN_FREE_MB`         | `64`    | Free-space floor for the storage probe. `0` disables the floor.                                                            |
| `NEOTOMA_READY_WRITE_TIMEOUT_MS`    | `5000`  | Bound for the storage probe (floor 500).                                                                                   |
| `NEOTOMA_READY_WRITE_CACHE_MS`      | `30000` | How long a storage probe result is reused (floor 1000).                                                                    |
| `NEOTOMA_READY_REQUIRE_WRITE`       | off     | When `1`, a failed storage probe also fails `GET /ready`.                                                                  |
| `NEOTOMA_READY_WRITE_PROBE`         | on      | When `0`, the probe writes nothing and reports `skipped`. Use it for deployments that must not write to their data volume. |

Neotoma has no built-in read-only mode today, so the probe runs in every mode, the hosted sandbox included, unless `NEOTOMA_READY_WRITE_PROBE=0` is set.

Point the platform HTTP health check at `GET /ready` and set its request timeout longer than the largest readiness deadline. Keep `GET /health` for liveness only. No deployment configuration is changed here.
