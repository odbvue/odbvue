import { type PackageImpl } from '../../../schema/package.js'
import { cond, odbLiteral } from '../../../schema/attribute.js'
import { odbQuery } from '../../../query/index.js'
import { odbOracle } from '../../../oracle/index.js'
import { REFRESH_TOKEN_BYTES, REFRESH_TOKEN_DAYS } from '../constants.js'
import { odbAuthCrypto } from './crypto.js'
import { odbAuthJwt } from './tokens.js'
import { authTypes } from './types.js'
import { authUsers } from './tables/users.js'
import { authSessions } from './tables/sessions.js'

export function defineAuthSessions(pkg: PackageImpl) {
  const openSession = pkg.privateProc('open_session', (proc) => {
    const { userId, accessToken, refreshToken } = proc.parameters({
      in: { userId: authTypes.userId },
      out: { accessToken: authTypes.accessToken, refreshToken: authTypes.refreshToken },
    })
    proc.body((body) => {
      const { tokenVersion, sessionId, newRefreshToken } = body.variables({
        tokenVersion: authUsers.tokenVersion,
        sessionId: authSessions.id,
        newRefreshToken: authTypes.refreshToken,
      })
      body.query(
        odbQuery()
          .selectFrom(authUsers)
          .select(authUsers.tokenVersion)
          .into(tokenVersion)
          .where(cond.and([cond.eq(authUsers.id, userId), cond.eq(authUsers.enabled, true)]))
          .forUpdate(),
      )
      body.set(sessionId, odbOracle.lower(odbOracle.rawToHex(odbOracle.sysGuid())))
      body.set(newRefreshToken, odbAuthCrypto.randomToken(odbLiteral(REFRESH_TOKEN_BYTES)))
      body.insertInto(authSessions, {
        id: sessionId,
        userId,
        refreshTokenHash: odbAuthCrypto.hashToken(newRefreshToken),
        expiresAt: odbOracle.plus(odbOracle.utcNow(), odbOracle.interval.days(REFRESH_TOKEN_DAYS)),
      })
      body.set(accessToken, odbAuthJwt.createAccessToken(userId, sessionId, tokenVersion))
      body.set(refreshToken, newRefreshToken)
      body.auditEvent('Signed in', {
        'user.id': userId,
        'event.name': odbLiteral('auth.login'),
        'event.outcome': odbLiteral('success'),
      })
      body.when('NO_DATA_FOUND', (handler) => handler.unauthorized())
    })
  })

  const refresh = pkg.proc(
    'refresh',
    {
      in: { refreshToken: authTypes.refreshToken },
      out: { accessToken: authTypes.accessToken, nextRefreshToken: authTypes.refreshToken },
    },
    ({ params: { refreshToken, accessToken, nextRefreshToken }, body: statements }) => {
      const {
        sessionId,
        userId,
        tokenVersion,
        previousRefreshTokenHash,
        presentedRefreshTokenHash,
      } = statements.variables({
        sessionId: authSessions.id,
        userId: authUsers.id,
        tokenVersion: authUsers.tokenVersion,
        previousRefreshTokenHash: authSessions.previousRefreshTokenHash,
        presentedRefreshTokenHash: authSessions.refreshTokenHash,
      })
      const { newRefreshToken } = statements.variables({ newRefreshToken: authTypes.refreshToken })
      statements.ifThen(
        cond.or([
          cond.isNull(refreshToken),
          cond.not(cond.regexpLike(refreshToken, '^[[:xdigit:]]{128}$')),
        ]),
        (then) => then.unauthorized(),
      )
      statements.set(presentedRefreshTokenHash, odbAuthCrypto.hashToken(refreshToken))
      const sessions = authSessions.as('s')
      statements.query(
        odbQuery()
          .selectFrom(sessions)
          .select([sessions.id, sessions.userId, sessions.previousRefreshTokenHash])
          .into(sessionId, userId, previousRefreshTokenHash)
          .where(
            cond.and([
              cond.or([
                cond.eq(sessions.refreshTokenHash, presentedRefreshTokenHash),
                cond.eq(sessions.previousRefreshTokenHash, presentedRefreshTokenHash),
              ]),
              cond.isNull(sessions.revokedAt),
              cond.gt(sessions.expiresAt, odbOracle.utcNow()),
            ]),
          )
          .forUpdate(),
      )
      statements.query(
        odbQuery()
          .selectFrom(authUsers)
          .select(authUsers.tokenVersion)
          .into(tokenVersion)
          .where(cond.and([cond.eq(authUsers.id, userId), cond.eq(authUsers.enabled, true)])),
      )
      statements.ifThen(cond.eq(presentedRefreshTokenHash, previousRefreshTokenHash), (then) => {
        then.query(
          odbQuery()
            .updateTable(authSessions)
            .set({ revokedAt: odbOracle.utcNow() })
            .where(cond.eq(authSessions.id, sessionId)),
        )
        then.auditWarn('Refresh token replay rejected', {
          'user.id': userId,
          'event.name': odbLiteral('auth.refresh'),
          'event.outcome': odbLiteral('failure'),
        })
        then.unauthorized()
      })
      statements.set(newRefreshToken, odbAuthCrypto.randomToken(odbLiteral(REFRESH_TOKEN_BYTES)))
      statements.query(
        odbQuery()
          .updateTable(authSessions)
          .set({
            previousRefreshTokenHash: presentedRefreshTokenHash,
            refreshTokenHash: odbAuthCrypto.hashToken(newRefreshToken),
            lastUsedAt: odbOracle.utcNow(),
          })
          .where(cond.eq(authSessions.id, sessionId)),
      )
      statements.set(accessToken, odbAuthJwt.createAccessToken(userId, sessionId, tokenVersion))
      statements.set(nextRefreshToken, newRefreshToken)
      statements.auditEvent('Session refreshed', {
        'user.id': userId,
        'event.name': odbLiteral('auth.refresh'),
        'event.outcome': odbLiteral('success'),
      })
      statements.when('NO_DATA_FOUND', (handler) => handler.unauthorized())
    },
  )

  /** Revokes the session holding the refresh token; unknown or empty tokens are ignored. */
  const logout = pkg.proc(
    'logout',
    { in: { refreshToken: authTypes.refreshToken } },
    ({ params: { refreshToken }, body: statements }) => {
      statements.forQuery(
        'session_to_revoke',
        odbQuery()
          .selectFrom(authSessions)
          .select(authSessions.userId)
          .where(
            cond.and([
              cond.eq(authSessions.refreshTokenHash, odbAuthCrypto.hashToken(refreshToken)),
              cond.isNull(authSessions.revokedAt),
            ]),
          )
          .forUpdate(),
        (session, loop) => {
          loop.auditEvent('Signed out', {
            'user.id': session.column('user_id'),
            'event.name': odbLiteral('auth.logout'),
            'event.outcome': odbLiteral('success'),
          })
        },
      )
      statements.ifThen(cond.isNotNull(refreshToken), (then) =>
        then.query(
          odbQuery()
            .updateTable(authSessions)
            .set({ revokedAt: odbOracle.utcNow() })
            .where(
              cond.and([
                cond.eq(authSessions.refreshTokenHash, odbAuthCrypto.hashToken(refreshToken)),
                cond.isNull(authSessions.revokedAt),
              ]),
            ),
        ),
      )
    },
  )

  const revokeSessions = pkg.proc(
    'revoke_sessions',
    { in: { userId: authUsers.id, sessionId: authSessions.id } },
    ({ params: { userId, sessionId }, body }) => {
      const { foundId } = body.variables({ foundId: authUsers.id })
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
          .updateTable(authSessions)
          .set({ revokedAt: odbOracle.utcNow() })
          .where(
            cond.and([
              cond.eq(authSessions.userId, userId),
              cond.isNull(authSessions.revokedAt),
              cond.or([cond.isNull(sessionId), cond.eq(authSessions.id, sessionId)]),
            ]),
          ),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('AUTH_USER_NOT_FOUND'))
    },
  )

  return { openSession, refresh, logout, revokeSessions }
}
