import {
  cond,
  defineService,
  odbAudit,
  odbAuditPackage,
  odbAuth,
  odbLiteral,
  odbType,
  PlsqlStatement,
  type Package,
} from '@odbvue/odb'

export function registerAudit(pkg: Pick<Package, 'proc'>) {
  const listAudit = pkg.proc(
    'list_audit',
    {
      in: {
        after: odbType.json(),
        limit: odbType.integer(),
      },
      out: { items: odbType.resultset() },
    },
    ({ params: { after, limit, items }, body }) => {
      body.call(odbAudit.list(after, limit, items))
    },
  )
  defineService(listAudit, {
    auth: { roles: ['admin'] },
    method: 'GET',
    path: '/audit',
    summary: 'List audit logs',
    query: { cursor: listAudit.parameters.after, limit: listAudit.parameters.limit },
    response: { items: listAudit.parameters.items },
  })

  for (const severity of ['info', 'warn', 'error'] as const) {
    const writeAudit = pkg.proc(
      `audit_${severity}`,
      { in: { message: odbAudit.types.body, userId: odbAuth.types.userId } },
      ({ params: { message, userId }, body }) => {
        const attributes = odbAuditPackage.attributes(
          odbLiteral('user.id'),
          userId,
          odbLiteral('event.name'),
          odbLiteral(`sandbox.audit.${severity}`),
        )
        body.ifThen(cond.isNull(message), (then) => then.invalid('AUDIT_MESSAGE_REQUIRED'))
        if (severity === 'error') {
          body.block((inner) => {
            inner.invalid('SANDBOX_AUDIT_ERROR')
            inner.whenOthers((handler) => {
              handler.call(odbAudit.error(message, attributes))
              handler.call(new PlsqlStatement('RAISE'))
            })
          })
        } else {
          body.call(odbAudit[severity](message, attributes))
        }
      },
    )
    defineService(writeAudit, {
      auth: { roles: ['admin'] },
      method: 'POST',
      path: `/audit/${severity}`,
      summary:
        severity === 'error'
          ? 'Raise and audit a sandbox error'
          : `Write an audit ${severity} entry`,
      body: { message: writeAudit.parameters.message },
      context: { userId: writeAudit.parameters.userId },
    })
  }
}
