import {
  authUsers,
  cond,
  odbAudit,
  odbLiteral,
  odbQuery,
  odbType,
  plsqlExpr,
  type PlsqlValue,
  type PlsqlRenderable,
  type ProcedureBody,
} from '@odbvue/odb'

export const searchPageInputs: {
  after: ReturnType<typeof odbType.json>
  limit: ReturnType<typeof odbType.integer>
  search: ReturnType<typeof odbType.string>
} = {
  after: odbType.json(),
  limit: odbType.integer(),
  search: odbType.string(256),
}

export function timestampRange(
  body: ProcedureBody,
  from: PlsqlValue<'VARCHAR2'>,
  to: PlsqlValue<'VARCHAR2'>,
  errorPrefix: string,
  variablePrefix = 'l',
) {
  const { fromTimestamp, toTimestamp } = body.variables(
    {
      fromTimestamp: odbType.timestamp(),
      toTimestamp: odbType.timestamp(),
    },
    { prefix: variablePrefix },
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
        (invalid) => invalid.invalid(`${errorPrefix}_DATE_INVALID`),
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
    dates.whenOthers((invalid) => invalid.invalid(`${errorPrefix}_DATE_INVALID`))
  })
  body.ifThen(cond.gt(fromTimestamp, toTimestamp), (invalid) =>
    invalid.invalid(`${errorPrefix}_INTERVAL_INVALID`),
  )
  return { fromTimestamp, toTimestamp }
}

export const findUserId = (id: Parameters<typeof cond.eq>[1]) =>
  odbQuery().selectFrom(authUsers).select(authUsers.id).where(cond.eq(authUsers.id, id))

export function requiredAudit(
  body: ProcedureBody,
  actorId: PlsqlRenderable,
  action: string,
  targetType: string,
  targetId: PlsqlRenderable,
  detailType?: string,
  detailId?: PlsqlRenderable,
) {
  body.block((audit) => {
    audit.call(
      odbAudit.privileged(
        actorId,
        odbLiteral(action),
        odbLiteral(targetType),
        targetId,
        odbLiteral('success'),
        detailType === undefined ? undefined : odbLiteral(detailType),
        detailId,
      ),
    )
    audit.whenOthers((failed) => {
      failed.rollback('admin_mutation')
      failed.raise()
    })
  })
}

export const userQuery = () =>
  odbQuery()
    .selectFrom(authUsers)
    .select([
      authUsers.id,
      authUsers.username,
      authUsers.displayName,
      authUsers.enabled,
      authUsers.createdAt,
      authUsers.updatedAt,
    ])
