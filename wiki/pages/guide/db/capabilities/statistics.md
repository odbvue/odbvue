# Statistics capability

The optional `odbStatistics` capability stores counter increments and gauge
observations in 15-minute UTC buckets. Install it and seed metric definitions
before recording values:

```ts
migration.install(odbStatistics).install(
  odbStatistics.seed({
    code: 'orders.created',
    kind: 'counter',
    unit: 'count',
    description: 'Committed orders',
  }),
)
```

`odb_statistics.increment('orders.created')` adds one by default. Supply
`p_value` for another nonnegative increment. For a separately registered gauge,
`odb_statistics.set_value('queue.depth', 8)` stores the latest observation in
the bucket, not a sum. Older observations do not overwrite newer ones. When
rolling up gauges use the value at the latest `observed_at`, not `SUM`.
Missing gauge observations are unknown. Both procedures accept `p_observed_at`
as a UTC `TIMESTAMP` (default: current UTC time). They retry an update after a
concurrent first insert and reject an unknown metric or mismatched kind.
Bucket writes request serial DML and conventional-path insertion to allow
subsequent writes in the same transaction, including in parallel-DML sessions.

Writes participate in the caller's transaction; let errors propagate so the
operation rolls back. Only set `p_autonomous => TRUE` for an independent event
that must survive a parent rollback. It cannot see uncommitted registrations
and must not touch a bucket locked by the parent. Neither the capability nor
the dashboard automatically purges history. Uninstalling a seed removes its data.

## Application dashboard

On a fresh deployment, bootstrap installs the capability and application-owned
row triggers before creating the administrator. These count users and sessions
at creation, emails at queue insertion, and only `ERROR` audit rows at event
time. The trigger runs inside the source insert, including the audit logger's
own autonomous transaction. Failure aborts the insert. Deleting source rows
later does not decrement the counters. There is no historical backfill.
Failed runs use [bounded Scheduler collection](./scheduler.md#admin-dashboard-statistics).

Admin-only `GET /admin/statistics` returns `items` with `metric`, `period`,
`bucketStart`, `bucketEnd`, `total` and `coverage`. Oracle groups counters into
half-open UTC intervals ending at the next quarter-hour. The current interval is
included as a partial count. History before recording began is not invented.

| Range       | Interval                                    |
| ----------- | ------------------------------------------- |
| Last hour   | 15 minutes                                  |
| Last day    | 1 hour                                      |
| Last week   | 1 day                                       |
| 30 days     | 7 days                                      |
| 90 days     | 30 days                                     |
| 365 days    | 30 days                                     |
| All history | Multiples of 365 days, at most 24 intervals |

These are fixed durations. The oldest interval is shortened to fit the range.
The application registers metrics after installing their triggers, so a missing
transactional count is zero only for the recorded part of an interval.
API coverage `covered` assumes uninterrupted instrumentation: manual disabling,
purging statistics or bypassing triggers can cause missing counts even when an
interval is marked `covered`. Keep those triggers enabled. `partial` means an incomplete
interval or a count since recording began; `unknown` returns a null total.
Scheduler intervals are always partial or
unknown. Chart labels show UTC starts and tooltips show both boundaries; the
current interval's end is in the future. Buckets are retained indefinitely
and aggregated on read; no persistent rollups or automatic purging are enabled.
