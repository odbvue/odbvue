import {
  authRolePermissions,
  authRoles,
  authUserRoles,
  cond,
  defineMigration,
  odbAuth,
  odbEnv,
  odbLiteral,
  odbOracle,
  odbPackage,
  odbQuery,
  odbType,
  type Package,
  type PlsqlRenderable,
  type PlsqlStatement,
} from '@odbvue/odb'

export const roleUpgrade: Package<Record<never, never>> & {
  copy: (source: PlsqlRenderable, target: PlsqlRenderable) => PlsqlStatement
  move: (source: PlsqlRenderable, target: PlsqlRenderable) => PlsqlStatement
} = odbPackage('knb_search_role_upgrade', (pkg) => {
  const copy = pkg.proc(
    'copy_grants',
    { in: { source: odbType.string(200), target: odbType.string(200) } },
    ({ params: { source, target }, body }) => {
      const old = authUserRoles.as('old_user_roles')
      const current = authUserRoles.as('current_user_roles')
      const oldPermissions = authRolePermissions.as('old_permissions')
      const currentPermissions = authRolePermissions.as('current_permissions')
      const { conflicts } = body.variables({ conflicts: odbType.integer() })
      body.query(
        odbQuery()
          .selectFrom(old)
          .join(
            current,
            cond.and([cond.eq(current.userId, old.userId), cond.eq(current.role, target)]),
          )
          .select(odbOracle.count())
          .into(conflicts)
          .where(cond.eq(old.role, source))
          .where(
            cond.or([
              cond.ne(old.validFrom, current.validFrom),
              cond.and([cond.isNull(old.validTo), cond.isNotNull(current.validTo)]),
              cond.and([cond.isNotNull(old.validTo), cond.isNull(current.validTo)]),
              cond.and([
                cond.isNotNull(old.validTo),
                cond.isNotNull(current.validTo),
                cond.ne(old.validTo, current.validTo),
              ]),
            ]),
          ),
      )
      body.ifThen(cond.gt(conflicts, 0), (invalid) =>
        invalid.raiseApplicationError(-20001, odbLiteral('Conflicting Knoba search role grants')),
      )
      body.query(
        odbQuery()
          .insertInto(authUserRoles)
          .fromSelect(
            ['userId', 'role', 'validFrom', 'validTo'],
            odbQuery()
              .selectFrom(old)
              .select([old.userId, target, old.validFrom, old.validTo])
              .where(cond.eq(old.role, source))
              .where(
                cond.not(
                  cond.exists(
                    odbQuery()
                      .selectFrom(current)
                      .select(current.userId)
                      .where(cond.eq(current.userId, old.userId))
                      .where(cond.eq(current.role, target)),
                  ),
                ),
              ),
          ),
      )
      body.query(
        odbQuery()
          .insertInto(authRolePermissions)
          .fromSelect(
            ['role', 'permission'],
            odbQuery()
              .selectFrom(oldPermissions)
              .select([target, oldPermissions.permission])
              .where(cond.eq(oldPermissions.role, source))
              .where(
                cond.not(
                  cond.exists(
                    odbQuery()
                      .selectFrom(currentPermissions)
                      .select(currentPermissions.permission)
                      .where(cond.eq(currentPermissions.role, target))
                      .where(cond.eq(currentPermissions.permission, oldPermissions.permission)),
                  ),
                ),
              ),
          ),
      )
    },
  )
  const move = pkg.proc(
    'move_grants',
    { in: { source: odbType.string(200), target: odbType.string(200) } },
    ({ params: { source, target }, body }) => {
      body.call(copy.invoke(source, target))
      body.query(odbQuery().deleteFrom(authRoles).where(cond.eq(authRoles.role, source)))
    },
  )
  return { copy, move }
})

export const migration = defineMigration('00000000000005_knoba_search_role', {
  schema: odbEnv.schemaUsername,
})
  .install(odbAuth.role.seed({ name: 'knowledge-search', description: 'Search knowledge' }))
  .install(roleUpgrade)
  .upCall(roleUpgrade.copy(odbLiteral('knowledge-chat'), odbLiteral('knowledge-search')))
