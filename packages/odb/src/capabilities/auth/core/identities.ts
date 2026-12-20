import { type PackageImpl, odbType } from '../../../schema/package.js'
import { cond, odbLiteral, plsqlExpr } from '../../../schema/attribute.js'
import { odbQuery } from '../../../query/index.js'
import { odbOracle } from '../../../oracle/index.js'
import { authUsers } from './tables/users.js'
import { authIdentities } from './tables/identities.js'
import { authSessions } from './tables/sessions.js'
import type { defineAuthPolicy } from './policy.js'

export function defineAuthIdentities(
  pkg: PackageImpl,
  featureEnabled: ReturnType<typeof defineAuthPolicy>['featureEnabled'],
) {
  const readPasswordHash = pkg.privateFunc('read_password_hash', odbType.string(512), (fn) => {
    const { userId } = fn.parameters({ in: { userId: authUsers.id } })
    fn.body((body) => {
      const { passwordHash } = body.variables({ passwordHash: authIdentities.passwordHash })
      body.query(
        odbQuery()
          .selectFrom(authIdentities)
          .select(authIdentities.passwordHash)
          .into(passwordHash)
          .where(
            cond.and([
              cond.eq(authIdentities.userId, userId),
              cond.eq(authIdentities.issuer, 'password'),
            ]),
          ),
      )
      body.return(passwordHash)
      body.when('NO_DATA_FOUND', (handler) => handler.return(null))
    })
  })

  const unlinkIdentity = pkg.proc(
    'unlink_identity',
    { in: { userId: authUsers.id, identityId: authIdentities.id } },
    ({ params: { userId, identityId }, body }) => {
      const { foundId, issuer, usable, count } = body.variables({
        foundId: authUsers.id,
        issuer: authIdentities.issuer,
        usable: odbType.integer(),
        count: odbType.integer(),
      })
      body.query(
        odbQuery()
          .selectFrom(authUsers)
          .select(authUsers.id)
          .into(foundId)
          .where(cond.eq(authUsers.id, userId))
          .forUpdate(),
      )
      body.query(
        odbQuery()
          .selectFrom(authIdentities)
          .select(authIdentities.issuer)
          .into(issuer)
          .where(
            cond.and([
              cond.eq(authIdentities.id, identityId),
              cond.eq(authIdentities.userId, userId),
            ]),
          ),
      )
      body.ifThen(
        cond.and([
          cond.ne(issuer, 'password'),
          cond.ne(issuer, 'ldap'),
          cond.ne(issuer, 'https://accounts.google.com'),
        ]),
        (unsupported) => unsupported.invalid('AUTH_IDENTITY_UNSUPPORTED'),
      )
      body.set(usable, 0)
      for (const [provider, identityIssuer] of [
        ['password', 'password'],
        ['ldap', 'ldap'],
        ['google', 'https://accounts.google.com'],
      ] as const) {
        body.ifThen(cond.eq(featureEnabled.invoke(odbLiteral(provider)), true), (enabled) => {
          enabled.query(
            odbQuery()
              .selectFrom(authIdentities)
              .select('COUNT(*)')
              .into(count)
              .where(
                cond.and([
                  cond.eq(authIdentities.userId, userId),
                  cond.ne(authIdentities.id, identityId),
                  cond.eq(authIdentities.issuer, identityIssuer),
                ]),
              ),
          )
          enabled.set(usable, plsqlExpr.add(usable, count))
        })
      }
      body.ifThen(cond.eq(usable, 0), (last) => last.conflict('AUTH_LAST_IDENTITY'))
      body.query(
        odbQuery()
          .deleteFrom(authIdentities)
          .where(
            cond.and([
              cond.eq(authIdentities.id, identityId),
              cond.eq(authIdentities.userId, userId),
            ]),
          ),
      )
      body.query(
        odbQuery()
          .updateTable(authUsers)
          .set({ tokenVersion: plsqlExpr.add(authUsers.tokenVersion, 1) })
          .where(cond.eq(authUsers.id, userId)),
      )
      body.query(
        odbQuery()
          .updateTable(authSessions)
          .set({ revokedAt: odbOracle.utcNow() })
          .where(
            cond.and([cond.eq(authSessions.userId, userId), cond.isNull(authSessions.revokedAt)]),
          ),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('AUTH_IDENTITY_NOT_FOUND'))
    },
  )

  return { readPasswordHash, unlinkIdentity }
}
