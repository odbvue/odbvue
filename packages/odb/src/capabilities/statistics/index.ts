import { odbStatisticsPackage } from './package.js'
import { statisticsMetrics, statisticsValues } from './tables.js'
import { odbLiteral } from '../../schema/attribute.js'
import { plsqlBlock, qualify } from '../../schema/ddl.js'

export { odbStatisticsPackage } from './package.js'
export { statisticsMetrics, statisticsValues } from './tables.js'

export interface StatisticsMetric {
  code: string
  kind: 'counter' | 'gauge'
  unit: string
  description: string
}

/** Optional storage and PL/SQL API for 15-minute UTC statistics buckets. */
export const odbStatistics = {
  toSQLUp(options: { schema?: string } = {}): string {
    return [
      statisticsMetrics.toSQLUp(options),
      statisticsValues.toSQLUp(options),
      odbStatisticsPackage.toSQLUp(options),
    ].join('\n')
  },
  toSQLDown(options: { schema?: string } = {}): string {
    return [
      odbStatisticsPackage.toSQLDown(options),
      statisticsValues.toSQLDown(options),
      statisticsMetrics.toSQLDown(options),
    ].join('\n')
  },
  seed(...metrics: StatisticsMetric[]) {
    if (!metrics.length) throw new Error('odbStatistics.seed(): at least one metric is required.')
    for (const metric of metrics) {
      if (!/^[a-z][a-z0-9._-]{0,127}$/.test(metric.code)) {
        throw new Error('odbStatistics.seed(): invalid metric code.')
      }
      if (!['counter', 'gauge'].includes(metric.kind) || !metric.unit || !metric.description) {
        throw new Error('odbStatistics.seed(): invalid metric definition.')
      }
      if (metric.unit.length > 32 || metric.description.length > 1000) {
        throw new Error('odbStatistics.seed(): metric definition is too long.')
      }
    }
    return {
      toSQLUp({ schema }: { schema?: string } = {}): string {
        return metrics
          .map((metric) =>
            plsqlBlock(
              `INSERT INTO ${qualify('odb_statistics_metrics', schema)} (code, kind, unit, description) VALUES (${[metric.code, metric.kind, metric.unit, metric.description].map((value) => odbLiteral(value).toSQL()).join(', ')})`,
            ),
          )
          .join('\n')
      },
      toSQLDown({ schema }: { schema?: string } = {}): string {
        return metrics
          .toReversed()
          .flatMap((metric) => {
            const code = odbLiteral(metric.code).toSQL()
            return [
              plsqlBlock(
                `DELETE FROM ${qualify('odb_statistics_values', schema)} WHERE metric = ${code}`,
              ),
              plsqlBlock(
                `DELETE FROM ${qualify('odb_statistics_metrics', schema)} WHERE code = ${code}`,
              ),
            ]
          })
          .join('\n')
      },
    }
  },
  increment: odbStatisticsPackage.increment,
  setValue: odbStatisticsPackage.setValue,
}
