import {
  cond,
  defineService,
  authRoles,
  authRolePermissions,
  authUserRoles,
  authUsers,
  odbAuth,
  odbLiteral,
  odbOracle,
  odbQuery,
  resultField,
  odbType,
  plsqlExpr,
  type Package,
  type PlsqlRenderable,
} from '@odbvue/odb'
import {
  generalCollectionId,
  collectionPermissionPrefix,
  knbCollections,
  knbDocumentCollections,
} from './schema.js'

export function collectionAccess(
  actor: PlsqlRenderable,
  collectionId: PlsqlRenderable,
): ReturnType<typeof cond.exists> {
  const grants = authUserRoles.as('collection_grants')
  const users = authUsers.as('collection_users')
  const permissions = authRolePermissions.as('collection_permissions')
  const active = [
    cond.eq(grants.userId, actor),
    cond.eq(users.enabled, true),
    cond.lte(grants.validFrom, odbOracle.utcNow()),
    cond.or([cond.isNull(grants.validTo), cond.gt(grants.validTo, odbOracle.utcNow())]),
  ]
  const global = odbQuery()
    .selectFrom(grants)
    .join(users, cond.eq(users.id, grants.userId))
    .select(grants.role)
    .where(cond.and(active))
    .where(
      cond.or([
        cond.eq(grants.role, 'admin'),
        cond.eq(grants.role, 'knowledge-admin'),
        cond.eq(grants.role, 'knowledge-read-all'),
      ]),
    )
  const specific = odbQuery()
    .selectFrom(grants)
    .join(users, cond.eq(users.id, grants.userId))
    .join(permissions, cond.eq(permissions.role, grants.role))
    .select(grants.role)
    .where(cond.and(active))
    .where(
      cond.eq(
        permissions.permission,
        plsqlExpr.concat(odbLiteral(collectionPermissionPrefix), collectionId),
      ),
    )
  return cond.or([cond.exists(global), cond.exists(specific)])
}

export function readableDocumentCollections(
  documentId: PlsqlRenderable,
  actor: PlsqlRenderable,
  collectionId?: { toSQL(): string },
  first = false,
) {
  const membership = knbDocumentCollections.as('read_membership')
  const collection = knbCollections.as('read_collection')
  let query = odbQuery()
    .selectFrom(membership)
    .join(collection, cond.eq(collection.id, membership.collectionId))
    .select(collection.id)
    .where(cond.eq(membership.documentId, documentId))
    .where(cond.eq(collection.active, true))
    .where(collectionAccess(actor, collection.id))
  if (collectionId) {
    query = query.where(cond.or([cond.isNull(collectionId), cond.eq(collection.id, collectionId)]))
  }
  if (first) query = query.orderBy(collection.id).limit(1)
  return query
}

export function registerCollections(pkg: Pick<Package, 'proc'>) {
  const listCollections = pkg.proc(
    'list_collections',
    {
      in: {
        actorId: odbType.guid(),
        after: odbType.json(),
        limit: odbType.integer(),
        search: odbType.string(200),
        activeOnly: odbType.integer(),
      },
      out: { items: odbType.resultset() },
    },
    ({ params: { actorId, after, limit, search, activeOnly, items }, body }) => {
      const outerCollection = knbCollections.as('knb_collections')
      const { adminFlag } = body.variables({ adminFlag: odbType.integer() })
      body.set(adminFlag, 0)
      body.ifThen(
        cond.or([
          cond.eq(odbAuth.role.has(actorId, odbLiteral('admin')), true),
          cond.eq(odbAuth.role.has(actorId, odbLiteral('knowledge-admin')), true),
        ]),
        (admin) => admin.set(adminFlag, 1),
      )
      const term = odbOracle.lower(odbOracle.trim(search))
      body.openFor(
        items,
        odbQuery()
          .selectFrom(knbCollections)
          .select([
            knbCollections.id,
            knbCollections.collectionName,
            knbCollections.description,
            knbCollections.ownerId,
            knbCollections.active,
            knbCollections.createdAt,
            knbCollections.updatedAt,
          ])
          .where(collectionAccess(actorId, outerCollection.id))
          .where(cond.or([cond.eq(knbCollections.active, true), cond.eq(adminFlag, 1)]))
          .where(
            cond.or([
              cond.isNull(activeOnly),
              cond.eq(activeOnly, 0),
              cond.eq(knbCollections.active, true),
            ]),
          )
          .where(
            cond.or([
              cond.isNull(term),
              cond.gt(odbOracle.instr(odbOracle.lower(knbCollections.collectionName), term), 0),
            ]),
          )
          .orderBy(knbCollections.id)
          .paginate({ cursor: after, limit }),
      )
    },
  )
  defineService(listCollections, {
    auth: {
      match: 'any',
      roles: ['knowledge-search', 'knowledge-read-all', 'knowledge-admin', 'admin'],
    },
    method: 'GET',
    path: '/collections',
    module: 'knoba',
    basePath: '/knoba',
    context: { userId: listCollections.parameters.actorId },
    query: {
      cursor: listCollections.parameters.after,
      limit: listCollections.parameters.limit,
      search: listCollections.parameters.search,
      activeOnly: listCollections.parameters.activeOnly,
    },
    response: { items: listCollections.parameters.items },
  })

  const createCollection = pkg.proc(
    'create_collection',
    {
      in: { actorId: odbType.guid(), name: odbType.string(200), description: odbType.string(2000) },
      out: { id: odbType.guid() },
    },
    ({ params: { actorId, name, description, id }, body }) => {
      body.ifThen(cond.isNull(odbOracle.trim(name)), (invalid) =>
        invalid.invalid('KNOBA_COLLECTION_NAME_REQUIRED'),
      )
      body.set(id, odbOracle.lower(odbOracle.rawToHex(odbOracle.sysGuid())))
      body.insertInto(knbCollections, {
        id,
        collectionName: odbOracle.trim(name),
        description,
        ownerId: actorId,
        active: true,
      })
      body.when('DUP_VAL_ON_INDEX', (duplicate) =>
        duplicate.invalid('KNOBA_COLLECTION_NAME_EXISTS'),
      )
    },
  )
  defineService(createCollection, {
    auth: { match: 'any', roles: ['knowledge-admin', 'admin'] },
    method: 'POST',
    path: '/collections',
    module: 'knoba',
    basePath: '/knoba',
    context: { userId: createCollection.parameters.actorId },
    body: {
      name: createCollection.parameters.name,
      description: createCollection.parameters.description,
    },
    response: { id: createCollection.parameters.id },
  })

  const updateCollection = pkg.proc(
    'update_collection',
    {
      in: {
        id: odbType.guid(),
        name: odbType.string(200),
        description: odbType.string(2000),
        active: odbType.boolean(),
      },
    },
    ({ params: { id, name, description, active }, body }) => {
      const { found, activeFlag } = body.variables({
        found: odbType.guid(),
        activeFlag: odbType.integer(),
      })
      body.ifThen(cond.or([cond.isNull(odbOracle.trim(name)), cond.isNull(active)]), (invalid) =>
        invalid.invalid('KNOBA_COLLECTION_INVALID'),
      )
      body.ifThen(cond.and([cond.eq(id, generalCollectionId), cond.eq(active, false)]), (invalid) =>
        invalid.invalid('KNOBA_GENERAL_REQUIRED'),
      )
      body.set(activeFlag, 0)
      body.ifThen(cond.eq(active, true), (enabled) => enabled.set(activeFlag, 1))
      body.query(
        odbQuery()
          .selectFrom(knbCollections)
          .select(knbCollections.id)
          .into(found)
          .where(cond.eq(knbCollections.id, id))
          .forUpdate(),
      )
      body.query(
        odbQuery()
          .updateTable(knbCollections)
          .set({
            collectionName: odbOracle.trim(name),
            description,
            active: activeFlag,
            updatedAt: odbOracle.utcNow(),
          })
          .where(cond.eq(knbCollections.id, id)),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('KNOBA_COLLECTION_NOT_FOUND'))
      body.when('DUP_VAL_ON_INDEX', (duplicate) =>
        duplicate.invalid('KNOBA_COLLECTION_NAME_EXISTS'),
      )
    },
  )
  defineService(updateCollection, {
    auth: { match: 'any', roles: ['knowledge-admin', 'admin'] },
    method: 'PUT',
    path: '/collections/:id',
    module: 'knoba',
    basePath: '/knoba',
    uri: { id: updateCollection.parameters.id },
    body: {
      name: updateCollection.parameters.name,
      description: updateCollection.parameters.description,
      active: updateCollection.parameters.active,
    },
    responseStatus: 204,
  })

  const deleteCollection = pkg.proc(
    'delete_collection',
    { in: { id: odbType.guid() } },
    ({ params: { id }, body }) => {
      const { found, count } = body.variables({ found: odbType.guid(), count: odbType.integer() })
      body.ifThen(cond.eq(id, generalCollectionId), (invalid) =>
        invalid.invalid('KNOBA_GENERAL_REQUIRED'),
      )
      body.query(
        odbQuery()
          .selectFrom(knbCollections)
          .select(knbCollections.id)
          .into(found)
          .where(cond.eq(knbCollections.id, id))
          .forUpdate(),
      )
      body.query(
        odbQuery()
          .selectFrom(knbDocumentCollections)
          .select(odbOracle.count())
          .into(count)
          .where(cond.eq(knbDocumentCollections.collectionId, id)),
      )
      body.ifThen(cond.gt(count, 0), (invalid) => invalid.invalid('KNOBA_COLLECTION_NOT_EMPTY'))
      body.query(
        odbQuery()
          .deleteFrom(authRolePermissions)
          .where(
            cond.eq(
              authRolePermissions.permission,
              plsqlExpr.concat(odbLiteral(collectionPermissionPrefix), id),
            ),
          ),
      )
      body.query(odbQuery().deleteFrom(knbCollections).where(cond.eq(knbCollections.id, id)))
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('KNOBA_COLLECTION_NOT_FOUND'))
    },
  )
  defineService(deleteCollection, {
    auth: { match: 'any', roles: ['knowledge-admin', 'admin'] },
    method: 'DELETE',
    path: '/collections/:id',
    module: 'knoba',
    basePath: '/knoba',
    uri: { id: deleteCollection.parameters.id },
    responseStatus: 204,
  })

  const listCollectionRoles = pkg.proc(
    'list_collection_roles',
    {
      in: {
        id: odbType.guid(),
        after: odbType.json(),
        limit: odbType.integer(),
        search: odbType.string(200),
      },
      out: { items: odbType.resultset() },
    },
    ({ params: { id, after, limit, search, items }, body }) => {
      const { found } = body.variables({ found: odbType.guid() })
      body.query(
        odbQuery()
          .selectFrom(knbCollections)
          .select(knbCollections.id)
          .into(found)
          .where(cond.eq(knbCollections.id, id)),
      )
      const permissions = authRolePermissions.as('collection_role_permissions')
      const outerRole = authRoles.as('odb_auth_roles')
      const matching = odbQuery()
        .selectFrom(permissions)
        .select(permissions.role)
        .where(cond.eq(permissions.role, outerRole.role))
        .where(
          cond.eq(
            permissions.permission,
            plsqlExpr.concat(odbLiteral(collectionPermissionPrefix), id),
          ),
        )
      const term = odbOracle.lower(odbOracle.trim(search))
      body.openFor(
        items,
        odbQuery()
          .selectFrom(authRoles)
          .select([authRoles.role, authRoles.description])
          .selectAs(
            odbOracle.caseWhen(cond.exists(matching), odbLiteral(1), odbLiteral(0), 'NUMBER'),
            resultField('assigned', 'number', { nullable: false }),
          )
          .where(
            cond.or([
              cond.isNull(term),
              cond.gt(odbOracle.instr(odbOracle.lower(authRoles.role), term), 0),
            ]),
          )
          .orderBy(authRoles.role)
          .paginate({ cursor: after, limit }),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('KNOBA_COLLECTION_NOT_FOUND'))
    },
  )
  defineService(listCollectionRoles, {
    auth: { match: 'any', roles: ['knowledge-admin', 'admin'] },
    method: 'GET',
    path: '/collections/:id/roles',
    module: 'knoba',
    basePath: '/knoba',
    uri: { id: listCollectionRoles.parameters.id },
    query: {
      cursor: listCollectionRoles.parameters.after,
      limit: listCollectionRoles.parameters.limit,
      search: listCollectionRoles.parameters.search,
    },
    response: { items: listCollectionRoles.parameters.items },
  })

  const setCollectionRole = pkg.proc(
    'set_collection_role',
    { in: { id: odbType.guid(), role: authRoles.role, assigned: odbType.boolean() } },
    ({ params: { id, role, assigned }, body }) => {
      const { found, count } = body.variables({ found: odbType.guid(), count: odbType.integer() })
      body.ifThen(cond.or([cond.isNull(odbOracle.trim(role)), cond.isNull(assigned)]), (invalid) =>
        invalid.invalid('KNOBA_COLLECTION_ROLE_INVALID'),
      )
      body.query(
        odbQuery()
          .selectFrom(knbCollections)
          .select(knbCollections.id)
          .into(found)
          .where(cond.eq(knbCollections.id, id))
          .forUpdate(),
      )
      body.query(
        odbQuery()
          .selectFrom(authRoles)
          .select(odbOracle.count())
          .into(count)
          .where(cond.eq(authRoles.role, role)),
      )
      body.ifThen(cond.eq(count, 0), (missing) => missing.notFound('KNOBA_ROLE_NOT_FOUND'))
      const permission = plsqlExpr.concat(odbLiteral(collectionPermissionPrefix), id)
      body.ifThen(
        cond.eq(assigned, true),
        (grant) => grant.call(odbAuth.permission.grant(role, permission)),
        (revoke) => revoke.call(odbAuth.permission.revoke(role, permission)),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('KNOBA_COLLECTION_NOT_FOUND'))
    },
  )
  defineService(setCollectionRole, {
    auth: { match: 'any', roles: ['knowledge-admin', 'admin'] },
    method: 'PUT',
    path: '/collections/:id/roles',
    module: 'knoba',
    basePath: '/knoba',
    uri: { id: setCollectionRole.parameters.id },
    body: {
      role: setCollectionRole.parameters.role,
      assigned: setCollectionRole.parameters.assigned,
    },
    responseStatus: 204,
  })
}
