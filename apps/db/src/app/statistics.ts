import { odbStatistics, odbTable, type MigrationSqlArtifact } from '@odbvue/odb'

// The application opts into instrumentation. Source packages have no statistics dependency.
const sources = [
  ['users', 'odb_auth_users', 'created_at', 'Users created'],
  ['sessions', 'odb_auth_sessions', 'created_at', 'Sessions created'],
  ['errors', 'odb_audit_logs', 'event_timestamp', 'Audit errors'],
  ['emails', 'odb_emails_queue', 'created', 'Emails created'],
  ['jobs', 'app_scheduler_failures', 'started_at', 'Observed failed Scheduler runs'],
] as const

export const schedulerFailures = odbTable('app_scheduler_failures', (t) => ({
  logId: t.number().primaryKey(),
  startedAt: t.timestamp().notNull(),
}))

export const schedulerCollection = odbTable('app_scheduler_collection', (t) => ({
  id: t.number().primaryKey(),
  watermark: t.timestamp().notNull().defaultUtcTimestamp(),
  overlapMinutes: t.number().notNull().default(1440),
  possibleGapSince: t.timestamp(),
}))
  .check('app_sched_collect_id_ck', 'id = 1')
  .check(
    'app_sched_collect_overlap_ck',
    'overlap_minutes BETWEEN 1 AND 10080 AND overlap_minutes = TRUNC(overlap_minutes)',
  )

export const dashboardMetrics = odbStatistics.seed(
  ...sources.map(([code, , , description]) => ({
    code,
    kind: 'counter' as const,
    unit: 'count',
    description,
  })),
)

export const dashboardTriggers: MigrationSqlArtifact = {
  toSQLUp({ schema } = {}) {
    return sources
      .map(
        ([code, table, timestamp]) => `CREATE OR REPLACE TRIGGER ${schema}.app_stats_${code}
AFTER INSERT ON ${schema}.${table}
FOR EACH ROW
${code === 'errors' ? "WHEN (NEW.severity_text = 'ERROR')" : ''}
BEGIN
  ${schema}.odb_statistics.increment('${code}', p_observed_at => :NEW.${timestamp});
END;
/`,
      )
      .join('\n')
  },
  toSQLDown({ schema } = {}) {
    return sources.map(([code]) => `DROP TRIGGER ${schema}.app_stats_${code};`).join('\n')
  },
}

export const dashboard = odbTable('app_dashboard', (t) => ({
  metric: t.string(16).notNull(),
  period: t.string(16).notNull(),
  bucketStart: t.string(20).notNull(),
  bucketEnd: t.string(20).notNull(),
  total: t.number(),
  coverage: t.string(16).notNull(),
}))

// Widths and spans are in quarter-hours. Clip the oldest bin for non-divisible ranges.
const ranges = [
  ['hour', 4, 1],
  ['day', 96, 4],
  ['week', 7 * 96, 96],
  ['month', 30 * 96, 7 * 96],
  ['quarter', 90 * 96, 30 * 96],
  ['year', 365 * 96, 30 * 96],
] as const

export const dashboardView: MigrationSqlArtifact = {
  toSQLUp({ schema } = {}) {
    return `CREATE OR REPLACE VIEW ${schema}.app_dashboard AS
WITH metrics AS (
  SELECT code, started_at FROM ${schema}.odb_statistics_metrics
  WHERE code IN (${sources.map(([code]) => `'${code}'`).join(', ')}) AND kind = 'counter'
), clock_utc AS (
  SELECT SYS_EXTRACT_UTC(SYSTIMESTAMP) AS as_of FROM dual
), bounds AS (
  SELECT as_of, CAST(TRUNC(as_of, 'HH24') AS TIMESTAMP)
    + NUMTODSINTERVAL((FLOOR(EXTRACT(MINUTE FROM as_of) / 15) + 1) * 15, 'MINUTE') AS end_at
  FROM clock_utc
), history AS (
  SELECT GREATEST(1, CEIL((CAST(end_at AS DATE) - CAST(LEAST(
    (SELECT MIN(started_at) FROM metrics),
    COALESCE((SELECT MIN(v.bucket_start) FROM ${schema}.odb_statistics_values v
      JOIN metrics m ON m.code = v.metric), end_at)
  ) AS DATE)) * 96)) AS quarters FROM bounds
), periods (period, span, step_size) AS (
  ${ranges.map(([period, span, step]) => `SELECT '${period}', ${span}, ${step} FROM dual`).join('\n  UNION ALL ')}
  UNION ALL SELECT 'all', quarters, CEIL(quarters / (24 * 35040)) * 35040 FROM history
), bins AS (
  SELECT p.period,
    b.end_at - NUMTODSINTERVAL(LEAST(p.span, n.idx * p.step_size) * 15, 'MINUTE') AS start_at,
    b.end_at - NUMTODSINTERVAL((n.idx - 1) * p.step_size * 15, 'MINUTE') AS stop_at,
    b.as_of
  FROM periods p CROSS JOIN bounds b
  JOIN (SELECT LEVEL AS idx FROM dual CONNECT BY LEVEL <= 24) n
    ON (n.idx - 1) * p.step_size < p.span
), totals AS (
  SELECT m.code AS metric, m.started_at, b.period, b.start_at, b.stop_at, b.as_of, SUM(v.value) AS observed
  FROM metrics m CROSS JOIN bins b
  LEFT JOIN ${schema}.odb_statistics_values v ON v.metric = m.code
    AND v.bucket_start >= b.start_at AND v.bucket_start < b.stop_at
  GROUP BY m.code, m.started_at, b.period, b.start_at, b.stop_at, b.as_of
)
SELECT metric, period,
  TO_CHAR(start_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS bucket_start,
  TO_CHAR(stop_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS bucket_end,
  CASE WHEN metric <> 'jobs' AND started_at <= as_of AND stop_at > started_at THEN NVL(observed, 0)
       ELSE observed END AS total,
  CASE WHEN metric <> 'jobs' AND start_at >= started_at AND stop_at <= as_of THEN 'covered'
       WHEN metric <> 'jobs' AND started_at <= as_of AND stop_at > started_at THEN 'partial'
       WHEN observed IS NOT NULL THEN 'partial' ELSE 'unknown' END AS coverage
FROM totals;`
  },
  toSQLDown({ schema } = {}) {
    return `DROP VIEW ${schema}.app_dashboard;`
  },
}
