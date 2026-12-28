import {
  authUsers,
  authRoles,
  authUserRoles,
  cond,
  defineService,
  odbAuth,
  odbOracle,
  odbLiteral,
  odbQuery,
  odbType,
  resultField,
  type Package,
  type PlsqlRenderable,
} from '@odbvue/odb'
import { searchPageInputs, findUserId, requiredAudit } from './shared.js'
import type { AdminProcedure } from './services.js'

export function registerRoles(pkg: Pick<Package, 'proc'>, protectLastAdmin: AdminProcedure) {
  const listRoles = pkg.proc(
    'list_roles',
    {
      in: searchPageInputs,
      out: { items: odbType.resultset() },
    },
    ({ params: { after, limit, search, items }, body }) => {
      const term = odbOracle.lower(odbOracle.trim(search))
      body.openFor(
        items,
        odbQuery()
          .selectFrom(authRoles)
          .select([authRoles.role, authRoles.description])
          .where(
            cond.or([
              cond.isNull(term),
              cond.gt(odbOracle.instr(odbOracle.lower(authRoles.role), term), 0),
              cond.gt(odbOracle.instr(odbOracle.lower(authRoles.description), term), 0),
            ]),
          )
          .orderBy(authRoles.role)
          .paginate({ cursor: after, limit }),
      )
    },
  )
  defineService(listRoles, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/roles',
    summary: 'List roles with case-insensitive role name or description search',
    query: {
      cursor: listRoles.parameters.after,
      limit: listRoles.parameters.limit,
      search: listRoles.parameters.search,
    },
    response: { items: listRoles.parameters.items },
  })

  const getRole = pkg.proc(
    'get_role',
    { in: { role: authRoles.role }, out: { items: odbType.resultset() } },
    ({ params: { role, items }, body }) => {
      const { foundRole } = body.variables({ foundRole: authRoles.role })
      body.query(
        odbQuery()
          .selectFrom(authRoles)
          .select(authRoles.role)
          .into(foundRole)
          .where(cond.eq(authRoles.role, role)),
      )
      body.openFor(
        items,
        odbQuery()
          .selectFrom(authRoles)
          .select([authRoles.role, authRoles.description])
          .where(cond.eq(authRoles.role, role)),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('ADMIN_ROLE_NOT_FOUND'))
    },
  )
  defineService(getRole, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/roles/:role',
    summary: 'Read a role definition',
    uri: { role: getRole.parameters.role },
    response: { items: getRole.parameters.items },
  })

  const listRoleUsers = pkg.proc(
    'list_role_users',
    { in: { role: authRoles.role, ...searchPageInputs }, out: { items: odbType.resultset() } },
    ({ params: { role, after, limit, search, items }, body }) => {
      const { foundRole } = body.variables({ foundRole: authRoles.role })
      body.query(
        odbQuery()
          .selectFrom(authRoles)
          .select(authRoles.role)
          .into(foundRole)
          .where(cond.eq(authRoles.role, role)),
      )
      const grants = authUserRoles.as('ur')
      const catalogUser = { toSQL: () => `${authUsers.name}.${authUsers.id.name}` }
      const grantQuery = () =>
        odbQuery()
          .selectFrom(grants)
          .where(cond.and([cond.eq(grants.userId, catalogUser), cond.eq(grants.role, role)]))
      const grantValue = (value: PlsqlRenderable) => ({
        toSQL: () => `(${grantQuery().select(value).toSQL()})`,
      })
      const term = odbOracle.lower(odbOracle.trim(search))
      const status = odbOracle.caseWhen(
        cond.gt(grants.validFrom, odbOracle.utcNow()),
        odbLiteral('scheduled'),
        odbOracle.caseWhen(
          cond.and([cond.isNotNull(grants.validTo), cond.lte(grants.validTo, odbOracle.utcNow())]),
          odbLiteral('expired'),
          odbLiteral('active'),
          'VARCHAR2',
        ),
        'VARCHAR2',
      )
      body.openFor(
        items,
        odbQuery()
          .selectFrom(authUsers)
          .select([authUsers.id, authUsers.username, authUsers.displayName])
          .selectAs(
            grantValue(grants.validFrom),
            resultField('validFrom', 'timestamp', { nullable: false }),
          )
          .selectAs(grantValue(grants.validTo), resultField('validTo', 'timestamp'))
          .selectAs(
            grantValue(status),
            resultField('assignmentStatus', 'string', { nullable: false }),
          )
          .where(cond.eq(authUsers.enabled, true))
          .where({ toSQL: () => `EXISTS (${grantQuery().select('1').toSQL()})` })
          .where(
            cond.or([
              cond.isNull(term),
              cond.gt(odbOracle.instr(odbOracle.lower(authUsers.username), term), 0),
              cond.gt(odbOracle.instr(odbOracle.lower(authUsers.displayName), term), 0),
            ]),
          )
          .orderBy(authUsers.id)
          .paginate({ cursor: after, limit }),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('ADMIN_ROLE_NOT_FOUND'))
    },
  )
  defineService(listRoleUsers, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/roles/:role/users',
    summary: 'List enabled users assigned to a role, including inactive assignments',
    uri: { role: listRoleUsers.parameters.role },
    query: {
      cursor: listRoleUsers.parameters.after,
      limit: listRoleUsers.parameters.limit,
      search: listRoleUsers.parameters.search,
    },
    response: { items: listRoleUsers.parameters.items },
  })

  const listAvailableRoleUsers = pkg.proc(
    'list_available_role_users',
    { in: { role: authRoles.role, ...searchPageInputs }, out: { items: odbType.resultset() } },
    ({ params: { role, after, limit, search, items }, body }) => {
      const { foundRole } = body.variables({ foundRole: authRoles.role })
      body.query(
        odbQuery()
          .selectFrom(authRoles)
          .select(authRoles.role)
          .into(foundRole)
          .where(cond.eq(authRoles.role, role)),
      )
      const term = odbOracle.lower(odbOracle.trim(search))
      const grants = authUserRoles.as('ur')
      const catalogUser = { toSQL: () => `${authUsers.name}.${authUsers.id.name}` }
      const existing = odbQuery()
        .selectFrom(grants)
        .select('1')
        .where(cond.and([cond.eq(grants.userId, catalogUser), cond.eq(grants.role, role)]))
      body.openFor(
        items,
        odbQuery()
          .selectFrom(authUsers)
          .select([authUsers.id, authUsers.username, authUsers.displayName])
          .where(cond.eq(authUsers.enabled, true))
          .where({ toSQL: () => `NOT EXISTS (${existing.toSQL()})` })
          .where(
            cond.or([
              cond.isNull(term),
              cond.gt(odbOracle.instr(odbOracle.lower(authUsers.username), term), 0),
              cond.gt(odbOracle.instr(odbOracle.lower(authUsers.displayName), term), 0),
            ]),
          )
          .orderBy(authUsers.id)
          .paginate({ cursor: after, limit }),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('ADMIN_ROLE_NOT_FOUND'))
    },
  )
  defineService(listAvailableRoleUsers, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/roles/:role/users/available',
    summary: 'Search enabled users without an assignment to this role',
    uri: { role: listAvailableRoleUsers.parameters.role },
    query: {
      cursor: listAvailableRoleUsers.parameters.after,
      limit: listAvailableRoleUsers.parameters.limit,
      search: listAvailableRoleUsers.parameters.search,
    },
    response: { items: listAvailableRoleUsers.parameters.items },
  })

  const listUserRoles = pkg.proc(
    'list_user_roles',
    { in: { id: odbType.guid(), ...searchPageInputs }, out: { items: odbType.resultset() } },
    ({ params: { id, after, limit, search, items }, body }) => {
      const { foundId } = body.variables({ foundId: authUsers.id })
      body.query(findUserId(id).into(foundId))
      const term = odbOracle.lower(odbOracle.trim(search))
      body.openFor(
        items,
        odbQuery()
          .selectFrom(authUserRoles)
          .select([
            authUserRoles.userId,
            authUserRoles.role,
            authUserRoles.validFrom,
            authUserRoles.validTo,
          ])
          .where(
            cond.and([
              cond.eq(authUserRoles.userId, id),
              cond.or([
                cond.isNull(term),
                cond.gt(odbOracle.instr(odbOracle.lower(authUserRoles.role), term), 0),
              ]),
            ]),
          )
          .orderBy(authUserRoles.userId)
          .orderBy(authUserRoles.role)
          .paginate({ cursor: after, limit }),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('ADMIN_USER_NOT_FOUND'))
    },
  )
  defineService(listUserRoles, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/users/:id/roles',
    summary: 'List a user’s role assignments and their validity dates',
    uri: { id: listUserRoles.parameters.id },
    query: {
      cursor: listUserRoles.parameters.after,
      limit: listUserRoles.parameters.limit,
      search: listUserRoles.parameters.search,
    },
    response: { items: listUserRoles.parameters.items },
  })

  const listAvailableUserRoles = pkg.proc(
    'list_available_user_roles',
    { in: { id: odbType.guid(), ...searchPageInputs }, out: { items: odbType.resultset() } },
    ({ params: { id, after, limit, search, items }, body }) => {
      const { foundId } = body.variables({ foundId: authUsers.id })
      body.query(findUserId(id).into(foundId))
      const term = odbOracle.lower(odbOracle.trim(search))
      const grants = authUserRoles.as('ur')
      const catalogRole = { toSQL: () => `${authRoles.name}.${authRoles.role.name}` }
      const existing = odbQuery()
        .selectFrom(grants)
        .select('1')
        .where(cond.and([cond.eq(grants.userId, id), cond.eq(grants.role, catalogRole)]))
      body.openFor(
        items,
        odbQuery()
          .selectFrom(authRoles)
          .select([authRoles.role, authRoles.description])
          .where({ toSQL: () => `NOT EXISTS (${existing.toSQL()})` })
          .where(
            cond.or([
              cond.isNull(term),
              cond.gt(odbOracle.instr(odbOracle.lower(authRoles.role), term), 0),
              cond.gt(odbOracle.instr(odbOracle.lower(authRoles.description), term), 0),
            ]),
          )
          .orderBy(authRoles.role)
          .paginate({ cursor: after, limit }),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('ADMIN_USER_NOT_FOUND'))
    },
  )
  defineService(listAvailableUserRoles, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/users/:id/roles/available',
    summary: 'Search for roles not already assigned to this user',
    uri: { id: listAvailableUserRoles.parameters.id },
    query: {
      cursor: listAvailableUserRoles.parameters.after,
      limit: listAvailableUserRoles.parameters.limit,
      search: listAvailableUserRoles.parameters.search,
    },
    response: { items: listAvailableUserRoles.parameters.items },
  })

  const setUserRole = pkg.proc(
    'set_user_role',
    {
      in: {
        id: odbType.guid(),
        actorId: odbType.guid(),
        role: authRoles.role,
        assigned: odbType.boolean(),
      },
    },
    ({ params: { id, actorId, role, assigned }, body }) => {
      const { foundId, roleCount } = body.variables({
        foundId: authUsers.id,
        roleCount: odbType.integer(),
      })
      body.savepoint('admin_mutation')
      body.ifThen(cond.or([cond.isNull(odbOracle.trim(role)), cond.isNull(assigned)]), (invalid) =>
        invalid.invalid('ADMIN_USER_ROLE_INVALID'),
      )
      body.ifThen(
        cond.and([cond.eq(id, actorId), cond.eq(role, 'admin'), cond.eq(assigned, false)]),
        (forbidden) => forbidden.forbidden('ADMIN_SELF_ROLE_REMOVAL_FORBIDDEN'),
      )
      body.ifThen(cond.and([cond.eq(role, 'admin'), cond.eq(assigned, false)]), (remove) =>
        remove.call(protectLastAdmin.invoke(id)),
      )
      body.query(findUserId(id).into(foundId).forUpdate())
      body.ifThen(
        cond.eq(assigned, true),
        (add) => {
          add.query(
            odbQuery()
              .selectFrom(authRoles)
              .select('COUNT(*)')
              .into(roleCount)
              .where(cond.eq(authRoles.role, role)),
          )
          add.ifThen(cond.eq(roleCount, 0), (missing) => missing.notFound('ADMIN_ROLE_NOT_FOUND'))
          add.query(
            odbQuery()
              .mergeInto(authUserRoles.as('target'))
              .using({ userId: id, role }, 'source')
              .on((target, source) =>
                cond.and([
                  cond.eq(target.userId, source.userId),
                  cond.eq(target.role, source.role),
                ]),
              )
              .whenNotMatched({ userId: id, role }),
          )
        },
        (remove) => remove.call(odbAuth.role.revoke(id, role)),
      )
      body.ifThen(
        cond.eq(assigned, true),
        (added) =>
          requiredAudit(added, actorId, 'admin.user.role', 'user', id, 'role.assign', role),
        (removed) =>
          requiredAudit(removed, actorId, 'admin.user.role', 'user', id, 'role.remove', role),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('ADMIN_USER_NOT_FOUND'))
    },
  )
  defineService(setUserRole, {
    auth: { roles: ['admin'] },
    auditAuthorization: { action: 'admin.user.role', targetType: 'user', targetParameter: 'id' },
    module: 'admin',
    basePath: '/admin',
    method: 'PUT',
    path: '/users/:id/roles',
    summary: 'Add or remove a role assignment without changing existing validity dates',
    uri: { id: setUserRole.parameters.id },
    context: { userId: setUserRole.parameters.actorId },
    body: { role: setUserRole.parameters.role, assigned: setUserRole.parameters.assigned },
    responseStatus: 204,
  })
}
