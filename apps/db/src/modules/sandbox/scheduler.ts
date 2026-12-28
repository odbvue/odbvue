import {
  cond,
  defineService,
  odbAudit,
  odbAuditPackage,
  auditLogs,
  odbQuery,
  odbScheduler,
  odbLiteral,
  odbType,
  type Package,
} from '@odbvue/odb'

export function registerScheduler(pkg: Pick<Package, 'proc'>) {
  pkg.proc('scheduler_tick', {}, ({ body }) => {
    body.call(
      odbAudit.info(
        odbLiteral('Sandbox scheduled job'),
        odbAuditPackage.attributes(
          odbLiteral('event.name'),
          odbLiteral('sandbox.scheduler.tick'),
          odbLiteral('job.name'),
          odbLiteral('SANDBOX_AUDIT_JOB'),
        ),
      ),
    )
  })

  const readScheduler = pkg.proc(
    'read_scheduler',
    { out: { enabled: odbType.string(5), state: odbType.string(30) } },
    ({ params: { enabled, state }, body }) => {
      body.call(odbScheduler.read(odbLiteral('SANDBOX_AUDIT_JOB'), enabled, state))
    },
  )
  defineService(readScheduler, {
    auth: { roles: ['admin'] },
    method: 'GET',
    path: '/scheduler',
    summary: 'Read the sandbox audit job status',
    response: { enabled: readScheduler.parameters.enabled, state: readScheduler.parameters.state },
  })

  const listSchedulerAudit = pkg.proc(
    'list_scheduler_audit',
    {
      in: { after: odbType.json(), limit: odbType.integer() },
      out: { items: odbType.resultset() },
    },
    ({ params: { after, limit, items }, body }) => {
      body.openFor(
        items,
        odbQuery()
          .selectFrom(auditLogs)
          .select([
            auditLogs.id,
            auditLogs.observedTimestamp,
            auditLogs.eventTimestamp,
            auditLogs.severityText,
            auditLogs.body,
            auditLogs.attributes,
          ])
          .where(cond.eq(auditLogs.eventName, odbLiteral('sandbox.scheduler.tick')))
          .orderBy(auditLogs.observedTimestamp, 'desc')
          .orderBy(auditLogs.id, 'desc')
          .paginate({ cursor: after, limit }),
      )
    },
  )
  defineService(listSchedulerAudit, {
    auth: { roles: ['admin'] },
    method: 'GET',
    path: '/scheduler/audit',
    summary: 'List audit events written by the sandbox job',
    query: {
      cursor: listSchedulerAudit.parameters.after,
      limit: listSchedulerAudit.parameters.limit,
    },
    response: { items: listSchedulerAudit.parameters.items },
  })

  for (const action of ['enable', 'disable'] as const) {
    const operation = pkg.proc(`scheduler_${action}`, {}, ({ body }) => {
      body.call(odbScheduler[action](odbLiteral('SANDBOX_AUDIT_JOB')))
    })
    defineService(operation, {
      auth: { roles: ['admin'] },
      method: 'POST',
      path: `/scheduler/${action}`,
      summary: `${action} the sandbox audit job`,
    })
  }
}
