import { cond, odbLiteral, plsqlExpr, PlsqlExpression } from '../../schema/attribute.js'
import { odbQuery } from '../../query/index.js'
import { odbOracle } from '../../oracle/index.js'
import { odbPackage, odbType } from '../../schema/package.js'
import { statisticsMetrics, statisticsValues } from './tables.js'

export const odbStatisticsPackage = odbPackage('odb_statistics', (pkg) => {
  const record = pkg.privateProc('record_value', (proc) => {
    const { metric, value, kind, observedAt } = proc.parameters({
      in: {
        metric: odbType.string(128),
        value: odbType.number(),
        kind: odbType.string(7),
        observedAt: odbType.timestamp(),
      },
    })
    proc.body((body) => {
      const { actualKind, bucket } = body.variables({
        actualKind: odbType.string(7),
        bucket: odbType.timestamp(),
      })
      body.ifThen(cond.isNull(value), (invalid) => invalid.invalid('STATISTICS_VALUE_REQUIRED'))
      body.ifThen(cond.isNull(observedAt), (invalid) => invalid.invalid('STATISTICS_TIME_REQUIRED'))
      body.ifThen(cond.and([cond.eq(kind, 'counter'), cond.lt(value, 0)]), (invalid) =>
        invalid.invalid('STATISTICS_NEGATIVE_INCREMENT'),
      )
      body.query(
        odbQuery()
          .selectFrom(statisticsMetrics)
          .select(statisticsMetrics.kind)
          .into(actualKind)
          .where(cond.eq(statisticsMetrics.code, metric)),
      )
      body.ifThen(cond.ne(actualKind, kind), (invalid) =>
        invalid.invalid('STATISTICS_METRIC_KIND_INVALID'),
      )
      body.set(
        bucket,
        new PlsqlExpression(
          'TIMESTAMP',
          `CAST(TRUNC(CAST(${observedAt.toSQL()} AS DATE), 'HH24') AS TIMESTAMP) + NUMTODSINTERVAL(FLOOR(EXTRACT(MINUTE FROM ${observedAt.toSQL()}) / 15) * 15, 'MINUTE')`,
        ),
      )
      const update = () =>
        odbQuery()
          .updateTable(statisticsValues)
          .serialDml()
          .set({
            value: odbOracle.caseWhen(
              cond.eq(kind, 'counter'),
              odbOracle.plus(statisticsValues.value, value),
              value,
              'NUMBER',
            ),
            observedAt: plsqlExpr.call(
              'TIMESTAMP',
              'GREATEST',
              statisticsValues.observedAt,
              observedAt,
            ),
          })
          .where(cond.eq(statisticsValues.metric, metric))
          .where(cond.eq(statisticsValues.bucketStart, bucket))
          .where(
            cond.or([cond.eq(kind, 'counter'), cond.lte(statisticsValues.observedAt, observedAt)]),
          )
      body.query(update())
      body.ifThen(cond.eq(new PlsqlExpression('NUMBER', 'SQL%ROWCOUNT'), 0), (missing) => {
        missing.block((insert) => {
          insert.query(
            odbQuery()
              .insertInto(statisticsValues)
              .serialDml()
              .values({ metric, bucketStart: bucket, value, observedAt }),
          )
          insert.when('DUP_VAL_ON_INDEX', (raced) => raced.query(update()))
        })
      })
      body.when('NO_DATA_FOUND', (missing) => missing.invalid('STATISTICS_METRIC_NOT_FOUND'))
    })
  })

  const recordAutonomous = pkg.privateProc('record_autonomous', (proc) => {
    const { metric, value, kind, observedAt } = proc.parameters({
      in: {
        metric: odbType.string(128),
        value: odbType.number(),
        kind: odbType.string(7),
        observedAt: odbType.timestamp(),
      },
    })
    proc.body((body) => {
      body.call(record.invoke(metric, value, kind, observedAt))
      body.commit()
      body.whenOthers((failed) => {
        failed.rollback()
        failed.raise()
      })
    })
    proc.autonomous()
  })
  const writer = (name: string, kind: 'counter' | 'gauge') =>
    pkg.proc(
      name,
      {
        in: {
          metric: odbType.string(128),
          value: kind === 'counter' ? { ...odbType.number(), default: 1 } : odbType.number(),
          autonomous: { ...odbType.boolean(), default: false },
          observedAt: { ...odbType.timestamp(), default: 'SYS_EXTRACT_UTC(SYSTIMESTAMP)' },
        },
      },
      ({ params, body }) => {
        const args = [params.metric, params.value, odbLiteral(kind), params.observedAt] as const
        body.ifThen(
          cond.eq(params.autonomous, true),
          (autonomous) => autonomous.call(recordAutonomous.invoke(...args)),
          (transaction) => transaction.call(record.invoke(...args)),
        )
      },
    )
  const increment = writer('increment', 'counter')
  const setValue = writer('set_value', 'gauge')
  return { increment, setValue }
})
