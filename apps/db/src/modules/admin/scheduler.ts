import {
  cond,
  defineService,
  odbAuth,
  odbAudit,
  odbOracle,
  odbLiteral,
  odbQuery,
  odbScheduler,
  odbTable,
  odbType,
  plsqlExpr,
  PlsqlExpression,
  type Package,
} from '@odbvue/odb'
import { searchPageInputs } from './shared.js'
import { schedulerCollection, schedulerFailures } from '../../app/statistics.js'

const schedulerJobs = odbTable('user_scheduler_jobs', (t) => ({
  jobName: t.string(128).primaryKey(),
  jobSubname: t.string(128),
  enabled: t.string(5),
  state: t.string(30),
  scheduleName: t.string(128),
  repeatInterval: t.string(4000),
  comments: t.string(4000),
}))

const schedulerRuns = odbTable('user_scheduler_job_run_details', (t) => ({
  logId: t.number().primaryKey(),
  logDate: t.timestamp(),
  jobName: t.string(261),
  status: t.string(30),
  actualStartDate: t.timestamp(),
  runDuration: t.string(128),
  errors: t.string(4000),
  output: t.string(4000),
}))

export function registerSchedulerCollector(pkg: Pick<Package, 'proc'>) {
  pkg.proc('collect_scheduler_failures', {}, ({ body }) => {
    const { watermark, overlapMinutes, asOf, endAt } = body.variables({
      watermark: odbType.timestamp(),
      overlapMinutes: odbType.number(),
      asOf: odbType.timestamp(),
      endAt: odbType.timestamp(),
    })
    body.savepoint('scheduler_collection_start')
    body.query(
      odbQuery()
        .selectFrom(schedulerCollection)
        .select([schedulerCollection.watermark, schedulerCollection.overlapMinutes])
        .into(watermark, overlapMinutes)
        .where(cond.eq(schedulerCollection.id, 1))
        .forUpdate(),
    )
    body.set(asOf, odbOracle.utcNow())
    body.set(
      endAt,
      new PlsqlExpression(
        'TIMESTAMP',
        `GREATEST(${watermark.toSQL()}, LEAST(${asOf.toSQL()}, ${watermark.toSQL()} + INTERVAL '1' DAY))`,
      ),
    )

    const runs = schedulerRuns.as('r')
    const seen = schedulerFailures.as('f')
    body.forQuery(
      'failed_run',
      odbQuery()
        .selectFrom(runs)
        .leftJoin(seen, cond.eq(seen.logId, runs.logId))
        .select([runs.logId, runs.actualStartDate])
        .where(cond.isNull(seen.logId))
        .where(cond.eq(runs.status, 'FAILED'))
        .where(cond.isNotNull(runs.actualStartDate))
        .where(
          cond.gte(
            runs.logDate,
            new PlsqlExpression(
              'TIMESTAMP',
              `FROM_TZ(${watermark.toSQL()} - NUMTODSINTERVAL(${overlapMinutes.toSQL()}, 'MINUTE'), 'UTC')`,
            ),
          ),
        )
        .where(
          cond.lt(
            runs.logDate,
            new PlsqlExpression('TIMESTAMP', `FROM_TZ(${endAt.toSQL()}, 'UTC')`),
          ),
        )
        .orderBy(runs.logId),
      (run, loop) => {
        loop.insertInto(schedulerFailures, {
          logId: run.column('log_id'),
          startedAt: plsqlExpr.call(
            'TIMESTAMP',
            'SYS_EXTRACT_UTC',
            run.column('actual_start_date'),
          ),
        })
      },
    )
    body.query(
      odbQuery()
        .updateTable(schedulerCollection)
        .set({
          watermark: endAt,
          possibleGapSince: odbOracle.caseWhen(
            cond.and([
              cond.isNull(schedulerCollection.possibleGapSince),
              cond.lt(
                watermark,
                new PlsqlExpression('TIMESTAMP', `${asOf.toSQL()} - INTERVAL '1' DAY`),
              ),
            ]),
            watermark,
            schedulerCollection.possibleGapSince,
            'TIMESTAMP',
          ),
        })
        .where(cond.eq(schedulerCollection.id, 1)),
    )
    body.commit()
    body.whenOthers((failed) => {
      failed.rollback('scheduler_collection_start')
      failed.raise()
    })
  })
}

export function registerSchedulerServices(pkg: Pick<Package, 'proc'>) {
  const listJobs = pkg.proc(
    'list_jobs',
    { in: searchPageInputs, out: { items: odbType.resultset() } },
    ({ params: { after, limit, search, items }, body }) => {
      const term = odbOracle.lower(odbOracle.trim(search))
      body.openFor(
        items,
        odbQuery()
          .selectFrom(schedulerJobs)
          .select([
            schedulerJobs.jobName,
            schedulerJobs.enabled,
            schedulerJobs.state,
            schedulerJobs.scheduleName,
            schedulerJobs.repeatInterval,
            schedulerJobs.comments,
          ])
          .where(
            cond.and([
              cond.isNull(schedulerJobs.jobSubname),
              cond.or([
                cond.isNull(term),
                cond.gt(odbOracle.instr(odbOracle.lower(schedulerJobs.jobName), term), 0),
              ]),
            ]),
          )
          .orderBy(schedulerJobs.jobName)
          .paginate({ cursor: after, limit }),
      )
    },
  )
  defineService(listJobs, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/jobs',
    summary: 'List schema-owned Scheduler jobs',
    query: {
      cursor: listJobs.parameters.after,
      limit: listJobs.parameters.limit,
      search: listJobs.parameters.search,
    },
    response: { items: listJobs.parameters.items },
  })

  const listJobHistory = pkg.proc(
    'list_job_history',
    {
      in: { name: odbType.string(128), after: odbType.json(), limit: odbType.integer() },
      out: { items: odbType.resultset() },
    },
    ({ params: { name, after, limit, items }, body }) => {
      body.openFor(
        items,
        odbQuery()
          .selectFrom(schedulerRuns)
          .select([
            schedulerRuns.logId,
            schedulerRuns.jobName,
            schedulerRuns.status,
            schedulerRuns.errors,
            schedulerRuns.output,
          ])
          .selectAs(
            plsqlExpr.call('TIMESTAMP', 'SYS_EXTRACT_UTC', schedulerRuns.actualStartDate),
            schedulerRuns.actualStartDate,
          )
          .selectAs(
            plsqlExpr.call('VARCHAR2', 'TO_CHAR', schedulerRuns.runDuration),
            schedulerRuns.runDuration,
          )
          .where(cond.eq(schedulerRuns.jobName, name))
          .orderBy(schedulerRuns.logId, 'desc')
          .paginate({ cursor: after, limit }),
      )
    },
  )
  defineService(listJobHistory, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/jobs/:name/history',
    summary: 'List Scheduler runs for one schema-owned job',
    uri: { name: listJobHistory.parameters.name },
    query: { cursor: listJobHistory.parameters.after, limit: listJobHistory.parameters.limit },
    response: { items: listJobHistory.parameters.items },
  })

  for (const action of ['enable', 'disable', 'run'] as const) {
    const operation = pkg.proc(
      `${action}_job`,
      {
        in: { name: odbType.string(128), actorId: odbAuth.types.userId },
        out: { auditRecorded: odbType.integer() },
      },
      ({ params: { name, actorId, auditRecorded }, body }) => {
        const { found } = body.variables({ found: odbType.string(128) })
        body.ifThen(
          cond.or([cond.isNull(name), cond.not(cond.regexpLike(name, '^[A-Z][A-Z0-9_$#]*$'))]),
          (invalid) => invalid.invalid('ADMIN_JOB_NAME_INVALID'),
        )
        body.query(
          odbQuery()
            .selectFrom(schedulerJobs)
            .select(schedulerJobs.jobName)
            .into(found)
            .where(
              cond.and([
                cond.eq(schedulerJobs.jobName, name),
                cond.isNull(schedulerJobs.jobSubname),
              ]),
            ),
        )
        body.call(odbScheduler[action](name))
        body.set(auditRecorded, 1)
        body.block((audit) => {
          audit.call(
            odbAudit.privilegedAttempt(
              actorId,
              odbLiteral(`admin.job.${action}`),
              odbLiteral('job'),
              name,
              odbLiteral('success'),
            ),
          )
          audit.whenOthers((failed) => {
            failed.set(auditRecorded, 0)
          })
        })
        body.when('NO_DATA_FOUND', (missing) => missing.notFound('ADMIN_JOB_NOT_FOUND'))
      },
    )
    defineService(operation, {
      auth: { roles: ['admin'] },
      auditAuthorization: {
        action: `admin.job.${action}`,
        targetType: 'job',
        targetParameter: 'name',
      },
      module: 'admin',
      basePath: '/admin',
      method: 'POST',
      path: `/jobs/:name/${action}`,
      summary: `${action} a schema-owned Scheduler job`,
      uri: { name: operation.parameters.name },
      context: { userId: operation.parameters.actorId },
      response: { auditRecorded: operation.parameters.auditRecorded },
    })
  }
}
