# Scheduler

`odbScheduler` installs the `odb_scheduler` package for schema-owned Oracle
Scheduler jobs. Bootstrap grants only `CREATE JOB` and
`EXECUTE ON SYS.DBMS_SCHEDULER` for this capability. `MANAGE SCHEDULER` and
`CREATE ANY JOB` are not granted. The explicit package execution grant is kept
so compilation does not depend on role-based access or a deployment retaining
public execution grants. It does not authorize creating jobs in other schemas.

```ts
import { defineMigration, odbScheduler } from '@odbvue/odb'

export const migration = defineMigration('scheduler', { schema: 'APP' }).install(odbScheduler)
```

For a job managed by a migration, install it after the package containing its
target procedure:

```ts
export const migration = defineMigration('reports', { schema: 'APP' })
  .install(reportsPackage)
  .install(
    odbScheduler.seed({
      name: 'REPORT_JOB',
      action: 'REPORTS.REFRESH',
      schedule: 'FREQ=DAILY;BYHOUR=2;BYMINUTE=0;BYSECOND=0',
      description: 'Refresh reports',
    }),
  )
```

`seed` creates a missing job disabled and removes it on rollback, even if it is
running. On retry it validates an existing job's type, action, arguments,
schedule, description, auto-drop setting, style, class, and end date. A mismatch
raises `SCHEDULER_JOB_DRIFT` without replacing the job. A matching job keeps its
enabled state and start date; missing run logging and output capture are repaired,
while `RUNS` or `FULL` logging is preserved. It accepts ordinary unquoted identifiers and a procedure or
package-procedure in the migration schema. Seed and rollback lookups use
`USER_SCHEDULER_JOBS` inside the schema-owned, definer-rights `odb_scheduler`
package, so they inspect the application schema even when migrations run as
ADMIN. The migration executor needs permission to execute that package, not
access to DBA Scheduler views. Keep the capability installed until seeded jobs
have been removed on rollback.

Use the typed calls in an ODB package body. `create(name, action, schedule,
description)` creates a disabled, persistent `STORED_PROCEDURE` job without
arguments, using Oracle calendaring syntax. `enable`, `disable`, `run`, `stop`
and `remove` take the exact job name. `run` submits asynchronously; `disable`
prevents future runs but allows a running instance to finish. `stop` interrupts
an active run separately. Scheduler operations can commit independently of
application transactions; do not treat them as rollback-safe.

For example, inside an ODB procedure body:

```ts
body.call(
  odbScheduler.create(
    odbLiteral('REPORT_JOB'),
    odbLiteral('REPORTS.REFRESH'),
    odbLiteral('FREQ=DAILY;BYHOUR=2;BYMINUTE=0;BYSECOND=0'),
    odbLiteral('Refresh reports'),
  ),
)
body.call(odbScheduler.enable(odbLiteral('REPORT_JOB')))
```

The target procedure must already exist and be accessible to the job owner.
Creation and logging/output configuration are separate Scheduler operations: if the
latter fails, the disabled job may remain. Retry `seed` to validate the definition
and finish configuring logging. Direct `create` calls still reject existing jobs.

## Admin action audit policy

Scheduler actions and audit writes cannot be made atomic. Admin enable, disable,
and run endpoints therefore use **best-effort completion auditing**: Scheduler
errors propagate normally; after a successful action, an audit-write failure is
reported as `auditRecorded: 0` rather than a failed mutation. Successful audit
writes return `auditRecorded: 1`. The flag explicitly surfaces the audit failure;
no secondary logging operation is allowed to turn it back into a failed mutation.

The UI warns that the action completed without a confirmed audit record and
refreshes the jobs list. Do not repeat the action to repair auditing, especially
for manual runs. For run requests, completion means asynchronous submission,
not successful execution of the target procedure.

Jobs created by this capability record runs (`LOGGING_RUNS`) and capture
`DBMS_OUTPUT` (`store_output = TRUE`), subject to Oracle Scheduler log retention
and database configuration. Creation, seeding, and manual run requests configure
capture without reducing `FULL` logging. `captureOutput(name)` repairs capture
and logging for an existing database job; pass `odbLiteral(null)` to repair all
schema-owned `STORED_PROCEDURE` and `PLSQL_BLOCK` jobs (excluding child jobs).
The admin jobs and history pages show schema-owned jobs, run details, errors,
and captured output. Capture applies to future runs, not historical runs.
Oracle's `OUTPUT` column exposes at most 4,000 characters; this is not an
unbounded application log. Do not write document contents, credentials, or
private URLs to job output. Open **Jobs** from the admin
landing page to access them. Admin actions accept ordinary
unquoted uppercase Oracle identifiers only; no SQL actions are accepted from
the browser. Open **Scheduler** from the sandbox capability catalog to start or
stop the demo job. The page shows its enabled status and a cursor-paged list of
its audit events. Use Refresh to load the latest status and events; successful
Start/Stop actions also refresh them. It is installed disabled and writes an
audit entry each minute when enabled. Its down migration removes the job.

The database must have Scheduler enabled and sufficient job worker capacity.
Review privileges and log retention for your deployment. Existing installations
require an appropriate migration; editing bootstrap alone does not update them.
See [Oracle DBMS_SCHEDULER](https://docs.oracle.com/en/database/oracle/oracle-database/19/arpls/DBMS_SCHEDULER.html).

## Knoba model installations

`KNOBA_MODEL_INSTALL_JOB` processes queued models under a schema-scoped lock
that survives per-installation commits. Before marking a model `INSTALLED`,
the worker requires a non-empty embedding array and compares its actual
dimensions with the Knoba catalog entry. Custom models without catalog
metadata still require a valid, non-empty embedding.

The Knoba indexing worker requires an active, installed ONNX model before it
expands a reindex batch or extracts a document. Resumed document jobs also
require their saved model to remain installed. If a model is unavailable, the
job records a model-specific failure; install and select a model, then retry.

On failure, Knoba drops an ONNX model only if the loader returned successfully
in that attempt, confirming that the attempt created it. Removal is not forced.
Models that existed before the attempt, or were left behind by an interrupted
or failed loader, are retained because ownership cannot be established safely.
A model-removal error is appended to the installation error; the row remains
`FAILED` and other queued installs continue.

Retry accepts an existing ONNX model only for a `FAILED` installation row.
It loads from the submitted source when the model is absent; otherwise it
revalidates the retained model without replacing it or using the new source.
To replace a retained model, an administrator must remove it explicitly before
retrying. Untracked, successfully installed, and non-ONNX name collisions
remain conflicts. Failed models stay unavailable for selection until validation
succeeds, and their catalog entries remain marked `FAILED` even after cleanup.
Custom retries must resubmit their URI because temporary source settings are
removed on success and failure.

An individual model failure commits its `FAILED` status, cleans up its temporary
embedding and custom source setting, and allows later queued models to run in
the same invocation. Installation errors and job output use bounded, sanitized
diagnostics rather than database error text that could expose private URLs.
The worker retains at most the last 4,000 bytes of failure output for the run;
each installation's status and error remain available separately.
If any model failed, the worker releases the lock before raising an aggregate
error so Scheduler records the run as failed without undoing completed installs.
Infrastructure failures, including failure-status persistence or temporary
resource cleanup errors, still propagate immediately.

## Admin dashboard statistics

The admin migration enables `ADMIN_SCHEDULER_FAILURES_JOB` every five minutes.
The collector stores a UTC `LOG_DATE` watermark in `app_scheduler_collection`.
Each run advances it by at most one day, replaying an overlap before the
watermark. The default overlap is 1,440 minutes (24 hours); an administrator
can update `overlap_minutes` on the single row to an integer from 1 to 10,080.
The initial watermark is the installation time, so the first collection
includes the preceding 24 hours with the default overlap. Backlogs older than
24 hours are processed over multiple runs; the overlap is scanned again on
every run.

The collector retains only `FAILED` runs with a known `ACTUAL_START_DATE`.
The unique `LOG_ID` prevents replay from counting a run again. A row lock
serializes collectors, and the IDs, [statistics](./statistics.md) increments,
and watermark commit together. On failure, collection changes are rolled back
and the error propagates. A long run can update a much earlier interval because
its count uses the **UTC actual start**, not the log time.

Monitor the collection state along with **Admin → Jobs**:

```sql
SELECT watermark, overlap_minutes, possible_gap_since,
       SYS_EXTRACT_UTC(SYSTIMESTAMP) AS now_utc
FROM app_scheduler_collection WHERE id = 1;
```

An old watermark indicates collection lag, including while the job is stopped
or failing. When a successful run finds the watermark more than one day behind,
it records the old watermark in `possible_gap_since` until an administrator
clears it. This is a conservative warning, not proof of a purge. Compare it
with Scheduler retention and operational records, investigate, and reset the
field to `NULL` after acknowledging the warning. A purge can also occur before
this threshold, so a null field does not prove completeness.

These are lower bounds, never guaranteed complete counts. Missing logs, early
purges, logging settings, or visibility delayed beyond the overlap can leave
permanent gaps. A watermark cannot recover logs already purged, and the absence
of logs does not prove they were purged. A run without a start cannot be
assigned to a bucket. No observation means **unknown**, not zero.
The chart still shows interval labels when all observations are unknown, but
does not draw zero-valued bars for them.
The dashboard does not scan Scheduler history when an administrator opens it.
