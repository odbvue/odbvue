import { defineService, odbAcl, odbType, type Package } from '@odbvue/odb'

export function registerAcl(pkg: Pick<Package, 'proc'>) {
  const listAcl = pkg.proc(
    'list_acl',
    { out: { items: odbType.resultset() } },
    ({ params: { items }, body }) => body.call(odbAcl.list(items)),
  )
  defineService(listAcl, {
    auth: { roles: ['admin'] },
    method: 'GET',
    path: '/acl',
    summary: 'List application HTTP and SMTP host grants',
    response: { items: listAcl.parameters.items },
  })
  for (const protocol of ['http', 'smtp', 'ldap'] as const) {
    for (const action of ['add', 'remove'] as const) {
      const operation = pkg.proc(
        `${action}_${protocol}_acl`,
        { in: { host: odbAcl.types.host, port: odbAcl.types.port } },
        ({ params: { host, port }, body }) => {
          const call =
            protocol === 'http'
              ? action === 'add'
                ? odbAcl.addHttp
                : odbAcl.removeHttp
              : protocol === 'smtp'
                ? action === 'add'
                  ? odbAcl.addSmtp
                  : odbAcl.removeSmtp
                : action === 'add'
                  ? odbAcl.addLdap
                  : odbAcl.removeLdap
          body.call(call(host, port))
        },
      )
      defineService(operation, {
        auth: { roles: ['admin'] },
        method: action === 'add' ? 'PUT' : 'DELETE',
        path: `/acl/${protocol}/:host`,
        summary: `${action === 'add' ? 'Grant' : 'Remove'} application ${protocol.toUpperCase()} host access`,
        uri: { host: operation.parameters.host },
        query: { port: operation.parameters.port },
      })
    }
  }
}
