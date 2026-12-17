import { odbTable } from '../../schema/table.js'

export const statisticsMetrics = odbTable('odb_statistics_metrics', (t) => ({
  code: t.string(128).primaryKey(),
  kind: t.string(7).notNull(),
  unit: t.string(32).notNull(),
  description: t.string(1000).notNull(),
  startedAt: t.timestamp().notNull().defaultUtcTimestamp(),
})).check('odb_stats_metric_kind_ck', "kind IN ('counter', 'gauge')")

export const statisticsValues = odbTable('odb_statistics_values', (t) => ({
  metric: t.string(128).primaryKey(),
  bucketStart: t.timestamp().primaryKey(),
  value: t.number().notNull(),
  observedAt: t.timestamp().notNull(),
}))
  .foreignKey(
    'odb_stats_value_metric_fk',
    (c) => [c.metric],
    statisticsMetrics,
    (c) => [c.code],
  )
  .index('odb_stats_value_time_ix', (c) => [c.bucketStart])
