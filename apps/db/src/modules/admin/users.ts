import {
  authUsers,
  authSessions,
  authIdentities,
  authRoles,
  authUserRoles,
  cond,
  defineService,
  odbAuth,
  odbOracle,
  odbLiteral,
  odbQuery,
  odbType,
  plsqlExpr,
  resultField,
  type Package,
} from '@odbvue/odb'
import { searchPageInputs, findUserId, requiredAudit, userQuery } from './shared.js'
import type { AdminProcedure } from './services.js'

export function registerUsers(pkg: Pick<Package, 'proc'>): { protectLastAdmin: AdminProcedure } {
  const listUsers = pkg.proc(
    'list_users',
    {
      in: {
        after: odbType.json(),
        limit: odbType.integer(),
        search: odbType.string(256),
      },
      out: { items: odbType.resultset() },
    },
    ({ params: { after, limit, search, items }, body }) => {
      const term = odbOracle.lower(odbOracle.trim(search))
      body.openFor(
        items,
        userQuery()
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
    },
  )
  defineService(listUsers, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/users',
    summary: 'List users with case-insensitive username or display name search',
    query: {
      cursor: listUsers.parameters.after,
      limit: listUsers.parameters.limit,
      search: listUsers.parameters.search,
    },
    response: { items: listUsers.parameters.items },
  })

  const getUser = pkg.proc(
    'get_user',
    {
      in: { id: odbType.guid() },
      out: { items: odbType.resultset() },
    },
    ({ params: { id, items }, body }) => {
      const { foundId } = body.variables({ foundId: odbType.guid() })
      body.query(
        odbQuery()
          .selectFrom(authUsers)
          .select(authUsers.id)
          .into(foundId)
          .where(cond.eq(authUsers.id, id)),
      )
      body.openFor(items, userQuery().where(cond.eq(authUsers.id, id)))
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('ADMIN_USER_NOT_FOUND'))
    },
  )
  defineService(getUser, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/users/:id',
    summary: 'Read one user without credentials or authentication secrets',
    uri: { id: getUser.parameters.id },
    response: { items: getUser.parameters.items },
  })

  const listUserSessions = pkg.proc(
    'list_user_sessions',
    { in: { id: odbType.guid(), ...searchPageInputs }, out: { items: odbType.resultset() } },
    ({ params: { id, after, limit, search, items }, body }) => {
      const { foundId } = body.variables({ foundId: authUsers.id })
      const term = odbOracle.lower(odbOracle.trim(search))
      body.query(findUserId(id).into(foundId))
      body.openFor(
        items,
        odbAuth
          .listSessions(id)
          .where(
            cond.or([
              cond.isNull(term),
              cond.gt(odbOracle.instr(odbOracle.lower(authSessions.id), term), 0),
              cond.gt(odbOracle.instr(odbOracle.lower(authSessions.userAgent), term), 0),
              cond.gt(odbOracle.instr(odbOracle.lower(authSessions.ipAddress), term), 0),
            ]),
          )
          .orderBy(authSessions.id)
          .paginate({ cursor: after, limit }),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('ADMIN_USER_NOT_FOUND'))
    },
  )
  defineService(listUserSessions, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/users/:id/sessions',
    summary: 'List session metadata without refresh tokens',
    uri: { id: listUserSessions.parameters.id },
    query: {
      cursor: listUserSessions.parameters.after,
      limit: listUserSessions.parameters.limit,
      search: listUserSessions.parameters.search,
    },
    response: { items: listUserSessions.parameters.items },
  })

  const revokeUserSession = pkg.proc(
    'revoke_user_session',
    { in: { id: odbType.guid(), sessionId: odbType.guid(), actorId: odbType.guid() } },
    ({ params: { id, sessionId, actorId }, body }) => {
      body.savepoint('admin_mutation')
      body.ifThen(cond.isNull(sessionId), (invalid) => invalid.invalid('AUTH_SESSION_ID_REQUIRED'))
      body.call(odbAuth.revokeSessions(id, sessionId))
      requiredAudit(body, actorId, 'admin.user.sessions.revoke', 'user', id, 'session', sessionId)
    },
  )
  defineService(revokeUserSession, {
    auth: { roles: ['admin'] },
    auditAuthorization: {
      action: 'admin.user.sessions.revoke',
      targetType: 'user',
      targetParameter: 'id',
    },
    module: 'admin',
    basePath: '/admin',
    method: 'DELETE',
    path: '/users/:id/sessions/:sessionId',
    summary: 'Revoke one session belonging to a user',
    uri: { id: revokeUserSession.parameters.id, sessionId: revokeUserSession.parameters.sessionId },
    context: { userId: revokeUserSession.parameters.actorId },
    responseStatus: 204,
  })
  const revokeAllUserSessions = pkg.proc(
    'revoke_all_user_sessions',
    { in: { id: odbType.guid(), actorId: odbType.guid() } },
    ({ params: { id, actorId }, body }) => {
      body.savepoint('admin_mutation')
      body.call(odbAuth.revokeSessions(id, odbOracle.null()))
      requiredAudit(body, actorId, 'admin.user.sessions.revoke_all', 'user', id)
    },
  )
  defineService(revokeAllUserSessions, {
    auth: { roles: ['admin'] },
    auditAuthorization: {
      action: 'admin.user.sessions.revoke_all',
      targetType: 'user',
      targetParameter: 'id',
    },
    module: 'admin',
    basePath: '/admin',
    method: 'DELETE',
    path: '/users/:id/sessions',
    summary: 'Revoke all sessions belonging to a user',
    uri: { id: revokeAllUserSessions.parameters.id },
    context: { userId: revokeAllUserSessions.parameters.actorId },
    responseStatus: 204,
  })

  const listUserIdentities = pkg.proc(
    'list_user_identities',
    { in: { id: odbType.guid(), ...searchPageInputs }, out: { items: odbType.resultset() } },
    ({ params: { id, after, limit, search, items }, body }) => {
      const { foundId } = body.variables({ foundId: authUsers.id })
      const term = odbOracle.lower(odbOracle.trim(search))
      body.query(findUserId(id).into(foundId))
      body.openFor(
        items,
        odbQuery()
          .selectFrom(authIdentities)
          .select([
            authIdentities.id,
            authIdentities.issuer,
            authIdentities.subject,
            authIdentities.createdAt,
          ])
          .selectAs(
            odbOracle.caseWhen(
              cond.eq(authIdentities.issuer, 'https://accounts.google.com'),
              odbLiteral('google'),
              authIdentities.issuer,
              'VARCHAR2',
            ),
            resultField('provider', 'string', { nullable: false }),
          )
          .selectAs(odbLiteral('linked'), resultField('linkStatus', 'string', { nullable: false }))
          .where(cond.eq(authIdentities.userId, id))
          .where(
            cond.or([
              cond.isNull(term),
              cond.gt(odbOracle.instr(odbOracle.lower(authIdentities.issuer), term), 0),
              cond.gt(odbOracle.instr(odbOracle.lower(authIdentities.subject), term), 0),
            ]),
          )
          .orderBy(authIdentities.id)
          .paginate({ cursor: after, limit }),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('ADMIN_USER_NOT_FOUND'))
    },
  )
  defineService(listUserIdentities, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/users/:id/identities',
    summary: 'List linked authentication identities without credentials',
    uri: { id: listUserIdentities.parameters.id },
    query: {
      cursor: listUserIdentities.parameters.after,
      limit: listUserIdentities.parameters.limit,
      search: listUserIdentities.parameters.search,
    },
    response: { items: listUserIdentities.parameters.items },
  })
  const unlinkUserIdentity = pkg.proc(
    'unlink_user_identity',
    { in: { id: odbType.guid(), identityId: odbType.guid(), actorId: odbType.guid() } },
    ({ params: { id, identityId, actorId }, body }) => {
      body.savepoint('admin_mutation')
      body.call(odbAuth.unlinkIdentity(id, identityId))
      requiredAudit(body, actorId, 'admin.user.identity.unlink', 'user', id, 'identity', identityId)
    },
  )
  defineService(unlinkUserIdentity, {
    auth: { roles: ['admin'] },
    auditAuthorization: {
      action: 'admin.user.identity.unlink',
      targetType: 'user',
      targetParameter: 'id',
    },
    module: 'admin',
    basePath: '/admin',
    method: 'DELETE',
    path: '/users/:id/identities/:identityId',
    summary: 'Unlink an identity while preserving a usable authentication method',
    uri: {
      id: unlinkUserIdentity.parameters.id,
      identityId: unlinkUserIdentity.parameters.identityId,
    },
    context: { userId: unlinkUserIdentity.parameters.actorId },
    responseStatus: 204,
  })

  const protectLastAdmin = pkg.proc(
    'protect_last_admin',
    { in: { id: odbType.guid() } },
    ({ params: { id }, body }) => {
      const { lockedRole, targetCount, otherCount } = body.variables({
        lockedRole: authRoles.role,
        targetCount: odbType.integer(),
        otherCount: odbType.integer(),
      })
      const users = authUsers.as('u')
      const grants = authUserRoles.as('ur')
      const startedAdmins = () =>
        odbQuery()
          .selectFrom(grants)
          .join(users, cond.eq(users.id, grants.userId))
          .select('COUNT(*)')
          .where(
            cond.and([
              cond.eq(grants.role, 'admin'),
              cond.eq(users.enabled, true),
              cond.lte(grants.validFrom, odbOracle.utcNow()),
            ]),
          )

      body.query(
        odbQuery()
          .selectFrom(authRoles)
          .select(authRoles.role)
          .into(lockedRole)
          .where(cond.eq(authRoles.role, 'admin'))
          .forUpdate(),
      )
      body.query(
        startedAdmins()
          .into(targetCount)
          .where(cond.eq(users.id, id))
          .where(
            cond.or([cond.isNull(grants.validTo), cond.gt(grants.validTo, odbOracle.utcNow())]),
          ),
      )
      body.ifThen(cond.gt(targetCount, 0), (target) => {
        target.query(
          startedAdmins()
            .into(otherCount)
            .where(cond.ne(users.id, id))
            .where(cond.isNull(grants.validTo)),
        )
        target.ifThen(cond.eq(otherCount, 0), (last) => last.conflict('ADMIN_LAST_ADMIN'))
      })
    },
  )

  const setUserEnabled = pkg.proc(
    'set_user_enabled',
    {
      in: { id: odbType.guid(), actorId: odbType.guid(), enabled: odbType.boolean() },
      out: { items: odbType.resultset() },
    },
    ({ params: { id, actorId, enabled, items }, body }) => {
      const { currentEnabled, requestedEnabled } = body.variables({
        currentEnabled: authUsers.enabled,
        requestedEnabled: odbType.number(),
      })
      body.savepoint('admin_mutation')
      body.ifThen(cond.isNull(enabled), (invalid) => invalid.invalid('ADMIN_USER_STATUS_INVALID'))
      body.ifThen(cond.and([cond.eq(id, actorId), cond.eq(enabled, false)]), (forbidden) =>
        forbidden.forbidden('ADMIN_SELF_DISABLE_FORBIDDEN'),
      )
      body.ifThen(cond.eq(enabled, false), (disable) => disable.call(protectLastAdmin.invoke(id)))
      body.ifThen(
        cond.eq(enabled, true),
        (enable) => enable.set(requestedEnabled, 1),
        (disable) => disable.set(requestedEnabled, 0),
      )
      body.query(
        odbQuery()
          .selectFrom(authUsers)
          .select(authUsers.enabled)
          .into(currentEnabled)
          .where(cond.eq(authUsers.id, id))
          .forUpdate(),
      )
      body.ifThen(cond.ne(currentEnabled, requestedEnabled), (changed) => {
        changed.query(
          odbQuery()
            .updateTable(authUsers)
            .set({ enabled: requestedEnabled, updatedAt: odbOracle.utcNow() })
            .where(cond.eq(authUsers.id, id)),
        )
        changed.ifThen(cond.eq(enabled, false), (disabled) => {
          disabled.query(
            odbQuery()
              .updateTable(authUsers)
              .set({ tokenVersion: plsqlExpr.add(authUsers.tokenVersion, 1) })
              .where(cond.eq(authUsers.id, id)),
          )
          disabled.query(
            odbQuery()
              .updateTable(authSessions)
              .set({ revokedAt: odbOracle.utcNow() })
              .where(
                cond.and([cond.eq(authSessions.userId, id), cond.isNull(authSessions.revokedAt)]),
              ),
          )
        })
        changed.ifThen(
          cond.eq(enabled, true),
          (enable) =>
            requiredAudit(
              enable,
              actorId,
              'admin.user.status',
              'user',
              id,
              'status',
              odbLiteral('enabled'),
            ),
          (disable) =>
            requiredAudit(
              disable,
              actorId,
              'admin.user.status',
              'user',
              id,
              'status',
              odbLiteral('disabled'),
            ),
        )
      })
      body.openFor(items, userQuery().where(cond.eq(authUsers.id, id)))
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('ADMIN_USER_NOT_FOUND'))
    },
  )
  defineService(setUserEnabled, {
    auth: { roles: ['admin'] },
    auditAuthorization: { action: 'admin.user.status', targetType: 'user', targetParameter: 'id' },
    module: 'admin',
    basePath: '/admin',
    method: 'PUT',
    path: '/users/:id/status',
    summary: 'Enable or disable a user; disabling revokes sessions and cannot target yourself',
    uri: { id: setUserEnabled.parameters.id },
    context: { userId: setUserEnabled.parameters.actorId },
    body: { enabled: setUserEnabled.parameters.enabled },
    response: { items: setUserEnabled.parameters.items },
  })

  return { protectLastAdmin }
}
