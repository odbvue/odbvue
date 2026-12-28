import {
  authUsers,
  auditLogs,
  cond,
  defineService,
  odbOracle,
  odbLiteral,
  odbQuery,
  odbTable,
  odbType,
  plsqlExpr,
  type Package,
} from '@odbvue/odb'
import { searchPageInputs, timestampRange, findUserId } from './shared.js'

export function registerAudit(pkg: Pick<Package, 'proc'>) {
  const listUserAudit = pkg.proc(
    'list_user_audit',
    {
      in: {
        id: odbType.guid(),
        ...searchPageInputs,
        severity: odbType.string(64),
        from: odbType.string(24),
        to: odbType.string(24),
        messageType: odbType.string(255),
      },
      out: { items: odbType.resultset() },
    },
    ({ params: { id, after, limit, search, severity, from, to, messageType, items }, body }) => {
      const { foundId, fromTimestamp, toTimestamp } = body.variables({
        foundId: authUsers.id,
        fromTimestamp: odbType.timestamp(),
        toTimestamp: odbType.timestamp(),
      })
      body.query(findUserId(id).into(foundId))
      body.ifThen(
        cond.and([
          cond.isNotNull(severity),
          cond.not(cond.regexpLike(severity, '^(ERROR|WARN|INFO)(,(ERROR|WARN|INFO))*$')),
        ]),
        (invalid) => invalid.invalid('ADMIN_AUDIT_SEVERITY_INVALID'),
      )
      body.block((dates) => {
        for (const [value, target] of [
          [from, fromTimestamp],
          [to, toTimestamp],
        ] as const) {
          dates.ifThen(
            cond.and([
              cond.isNotNull(value),
              cond.not(
                cond.regexpLike(
                  value,
                  '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$',
                ),
              ),
            ]),
            (invalid) => invalid.invalid('ADMIN_AUDIT_DATE_INVALID'),
          )
          dates.set(
            target,
            plsqlExpr.call(
              'TIMESTAMP',
              'TO_TIMESTAMP',
              value,
              odbLiteral('FXYYYY-MM-DD"T"HH24:MI:SS.FF3"Z"'),
            ),
          )
        }
        dates.whenOthers((invalid) => invalid.invalid('ADMIN_AUDIT_DATE_INVALID'))
      })
      body.ifThen(cond.gt(fromTimestamp, toTimestamp), (invalid) =>
        invalid.invalid('ADMIN_AUDIT_INTERVAL_INVALID'),
      )
      const term = odbOracle.lower(odbOracle.trim(search))
      const type = odbOracle.lower(odbOracle.trim(messageType))
      body.openFor(
        items,
        odbQuery()
          .selectFrom(auditLogs)
          .select([
            auditLogs.id,
            auditLogs.observedTimestamp,
            auditLogs.eventTimestamp,
            auditLogs.severityText,
            auditLogs.eventName,
            auditLogs.body,
            auditLogs.userId,
            auditLogs.targetUserId,
            auditLogs.attributes,
          ])
          .where(
            cond.and([
              cond.or([cond.eq(auditLogs.userId, id), cond.eq(auditLogs.targetUserId, id)]),
              cond.or([
                cond.isNull(severity),
                cond.gt(
                  odbOracle.instr(
                    plsqlExpr.concat(',', severity, ','),
                    plsqlExpr.concat(',', auditLogs.severityText, ','),
                  ),
                  0,
                ),
              ]),
              cond.or([
                cond.isNull(fromTimestamp),
                cond.gte(auditLogs.eventTimestamp, fromTimestamp),
              ]),
              cond.or([cond.isNull(toTimestamp), cond.lte(auditLogs.eventTimestamp, toTimestamp)]),
              cond.or([
                cond.isNull(type),
                cond.gt(odbOracle.instr(odbOracle.lower(auditLogs.eventName), type), 0),
              ]),
              cond.or([
                cond.isNull(term),
                cond.gt(odbOracle.instr(odbOracle.lower(auditLogs.body), term), 0),
              ]),
            ]),
          )
          .orderBy(auditLogs.observedTimestamp, 'desc')
          .orderBy(auditLogs.id, 'desc')
          .paginate({ cursor: after, limit }),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('ADMIN_USER_NOT_FOUND'))
    },
  )
  defineService(listUserAudit, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/users/:id/audit',
    summary: 'List activity by or affecting a user, filtered before cursor pagination',
    uri: { id: listUserAudit.parameters.id },
    query: {
      cursor: listUserAudit.parameters.after,
      limit: listUserAudit.parameters.limit,
      search: listUserAudit.parameters.search,
      severity: listUserAudit.parameters.severity,
      from: listUserAudit.parameters.from,
      to: listUserAudit.parameters.to,
      messageType: listUserAudit.parameters.messageType,
    },
    response: { items: listUserAudit.parameters.items },
  })

  // Describe the inline query's row shape for typed keyset pagination.
  const auditEvents = odbTable('audit_events', (t) => ({
    id: t.guid().primaryKey(),
    observedTimestamp: t.timestamp().notNull(),
    eventTimestamp: t.timestamp().notNull(),
    severityText: t.string(30).notNull(),
    eventName: t.string(255),
    body: t.string(2000).notNull(),
    userId: t.string(255),
    targetUserId: t.string(255),
    targetType: t.string(255),
    targetId: t.string(255),
    eventOutcome: t.string(255),
    attributes: t.json(),
    username: t.string(128),
    displayName: t.string(256),
  }))

  function auditEventsQuery() {
    const logs = auditLogs.as('logs')
    const actor = authUsers.as('actor')
    const target = authUsers.as('target')
    const hasActor = cond.isNotNull(actor.id)
    return odbQuery()
      .selectFrom(logs)
      .leftJoin(actor, cond.eq(actor.id, logs.userId))
      .leftJoin(target, cond.eq(target.id, logs.targetUserId))
      .select([
        logs.id,
        logs.observedTimestamp,
        logs.eventTimestamp,
        logs.severityText,
        logs.eventName,
        logs.body,
        logs.userId,
        logs.targetUserId,
        logs.targetType,
        logs.targetId,
        logs.eventOutcome,
        logs.attributes,
      ])
      .selectAs(
        odbOracle.caseWhen(hasActor, actor.username, target.username, 'VARCHAR2'),
        actor.username,
      )
      .selectAs(
        odbOracle.caseWhen(hasActor, actor.displayName, target.displayName, 'VARCHAR2'),
        actor.displayName,
      )
  }

  const listAudit = pkg.proc(
    'list_audit',
    {
      in: {
        after: odbType.json(),
        limit: odbType.integer(),
        search: odbType.string(256),
        severity: odbType.string(64),
        from: odbType.string(24),
        to: odbType.string(24),
        messageType: odbType.string(255),
        userId: odbType.guid(),
        actorId: odbType.guid(),
        targetType: odbType.string(255),
        targetId: odbType.string(255),
        outcome: odbType.string(30),
      },
      out: { items: odbType.resultset() },
    },
    ({
      params: {
        after,
        limit,
        userId,
        actorId,
        targetType,
        targetId,
        outcome,
        severity,
        from,
        to,
        messageType,
        search,
        items,
      },
      body,
    }) => {
      body.ifThen(
        cond.and([
          cond.isNotNull(severity),
          cond.not(cond.regexpLike(severity, '^(ERROR|WARN|INFO)(,(ERROR|WARN|INFO))*$')),
        ]),
        (invalid) => invalid.invalid('ADMIN_AUDIT_SEVERITY_INVALID'),
      )
      const { fromTimestamp, toTimestamp } = timestampRange(body, from, to, 'ADMIN_AUDIT')
      const term = odbOracle.lower(odbOracle.trim(search))
      const type = odbOracle.lower(odbOracle.trim(messageType))
      const page = odbQuery()
        .selectFromSubquery(auditEvents, auditEventsQuery())
        .where(
          cond.and([
            cond.or([
              cond.isNull(userId),
              cond.eq(auditEvents.userId, userId),
              cond.eq(auditEvents.targetUserId, userId),
            ]),
            cond.or([cond.isNull(actorId), cond.eq(auditEvents.userId, actorId)]),
            cond.or([cond.isNull(targetType), cond.eq(auditEvents.targetType, targetType)]),
            cond.or([cond.isNull(targetId), cond.eq(auditEvents.targetId, targetId)]),
            cond.or([cond.isNull(outcome), cond.eq(auditEvents.eventOutcome, outcome)]),
            cond.or([
              cond.isNull(severity),
              cond.gt(
                odbOracle.instr(
                  plsqlExpr.concat(',', severity, ','),
                  plsqlExpr.concat(',', auditEvents.severityText, ','),
                ),
                0,
              ),
            ]),
            cond.or([
              cond.isNull(fromTimestamp),
              cond.gte(auditEvents.eventTimestamp, fromTimestamp),
            ]),
            cond.or([cond.isNull(toTimestamp), cond.lte(auditEvents.eventTimestamp, toTimestamp)]),
            cond.or([
              cond.isNull(type),
              cond.gt(odbOracle.instr(odbOracle.lower(auditEvents.eventName), type), 0),
            ]),
            cond.or([
              cond.isNull(term),
              cond.gt(odbOracle.instr(odbOracle.lower(auditEvents.body), term), 0),
            ]),
          ]),
        )
        .orderBy(auditEvents.observedTimestamp, 'desc')
        .orderBy(auditEvents.id, 'desc')
        .paginate({ cursor: after, limit })
      body.openFor(items, page)
    },
  )
  defineService(listAudit, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/audit/events',
    summary: 'List global audit activity, optionally filtered by actor or affected user',
    query: {
      cursor: listAudit.parameters.after,
      limit: listAudit.parameters.limit,
      severity: listAudit.parameters.severity,
      search: listAudit.parameters.search,
      from: listAudit.parameters.from,
      to: listAudit.parameters.to,
      messageType: listAudit.parameters.messageType,
      userId: listAudit.parameters.userId,
      actorId: listAudit.parameters.actorId,
      targetType: listAudit.parameters.targetType,
      targetId: listAudit.parameters.targetId,
      outcome: listAudit.parameters.outcome,
    },
    response: { items: listAudit.parameters.items },
  })
}
