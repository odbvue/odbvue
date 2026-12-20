# System health

`odbHealth` stores the latest result of five independent one-minute Scheduler jobs.
Install it after `odbScheduler`, `odbSettings`, `odbStorage`, `odbEmails`, and
the application authentication settings. The application bootstrap installs it.
The jobs need the same Scheduler, storage and network privileges as those capabilities.

The admin dashboard reads snapshots; loading it does not run the checks. The
admin-only endpoints are `GET /admin/health` (overall status and component
statuses) and `GET /admin/health/:component` (status, `lastRun` in UTC, and
diagnostic detail). A missing or over-three-minute-old snapshot is `unknown`.
Overall severity is critical, warning, unknown, then healthy. If the API or
database is unavailable, the dashboard cannot obtain fresh data. Use Refresh
to reload the dashboard. A failed summary request leaves the previous data in
place. Failed component requests are shown as unknown. The endpoints are read
separately, so their results are not an atomic snapshot.

| Component     | Check                                                                                                                                                                                                            |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Database      | Looks for an invalid object owned by the application schema. One invalid object is critical and its name is reported. The endpoint itself requires database connectivity.                                        |
| Scheduler     | Warns if a schema-owned job failed or stopped in the past 24 hours.                                                                                                                                              |
| Email         | Warns for an unsent or failed message older than 15 minutes; critical after one hour.                                                                                                                            |
| Configuration | Checks presence of authentication, public URL and SMTP settings, plus Google or LDAP settings when enabled. It does not validate values or reveal secrets.                                                       |
| Storage       | Writes and reads a one-byte database file inside a rolled-back transaction. When S3 is enabled, writes, reads, compares and deletes a one-byte object in the default bucket. Failed or uncertain transfers warn. |

S3 objects use the configured prefix followed by `.odbvue-health/` and a random
token. Reserve that path for the health job. The token and endpoint are stored
before the write; if a request or delete fails, the next run retries cleanup
before creating another object. An endpoint with a pending cleanup cannot be
removed until cleanup succeeds. S3 access denial, timeout, or failed cleanup is
a warning. Each request uses a five-second Oracle HTTP transfer timeout; network
name resolution and connection setup may have separate platform timeouts. S3
checks run independently of the other collectors. Otherwise healthy storage is
unknown when files exist on an S3 endpoint other than the one checked.

These are operational signals, not end-to-end proofs of email delivery or
every stored file's integrity. The S3 probe performs real writes and deletes
and may incur provider charges. Check diagnostics and Scheduler logs when a
check is unknown or stale; allow the first minute after deployment for jobs to
run.
