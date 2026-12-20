import { describe, expect, it } from 'vitest'
import { odbAuth } from '../../../src/capabilities/auth/auth.js'
import { compileApplicationEndpoints } from '../../../src/schema/package.js'

const sql = odbAuth.toSQLUp({ schema: 'APP' })
function procedure(name: string) {
  const start = sql.lastIndexOf(`PROCEDURE ${name}(`)
  expect(start).toBeGreaterThan(-1)
  return sql.slice(start, sql.indexOf(`END ${name};`, start))
}

describe('administered authentication access', () => {
  it('scopes revocation to the locked account and never returns token hashes', () => {
    const revoke = procedure('revoke_sessions')
    expect(revoke).toContain('FROM odb_auth_users WHERE id = p_user_id FOR UPDATE')
    expect(revoke).toContain('user_id = p_user_id')
    expect(revoke).toContain('p_session_id IS NULL OR id = p_session_id')
    expect(revoke.indexOf('FOR UPDATE')).toBeLessThan(revoke.indexOf('UPDATE odb_auth_sessions'))
    const list = odbAuth.listSessions({ toSQL: () => 'p_user_id' }).toSQL()
    expect(list).toContain('user_id = p_user_id')
    expect(list).not.toContain('token_hash')
  })

  it('serializes unlinking, counts only enabled remaining providers and invalidates access', () => {
    const unlink = procedure('unlink_identity')
    expect(unlink).toContain('FROM odb_auth_users WHERE id = p_user_id FOR UPDATE')
    expect(unlink).toContain('id = p_identity_id AND user_id = p_user_id')
    expect(unlink).toContain('AUTH_IDENTITY_UNSUPPORTED')
    expect(unlink).toContain('AUTH_LAST_IDENTITY')
    for (const provider of ['password', 'ldap', 'google'])
      expect(unlink).toContain(`enabled('${provider}')`)
    expect(unlink.indexOf('FOR UPDATE')).toBeLessThan(unlink.indexOf('AUTH_LAST_IDENTITY'))
    expect(unlink.indexOf('AUTH_LAST_IDENTITY')).toBeLessThan(unlink.indexOf('DELETE FROM'))
    expect(unlink).toContain('id != p_identity_id')
    expect(unlink).toContain('token_version = token_version + 1')
    expect(unlink).toContain('UPDATE odb_auth_sessions')
    expect(unlink).toContain('user_id = p_user_id AND revoked_at IS NULL')
  })

  it('rechecks external identity ownership after locking the account', () => {
    for (const [name, subject] of [
      ['login_google', 'p_subject'],
      ['verify_credentials', 'l_ldap_subject'],
    ]) {
      const login = procedure(name)
      const lock = login.indexOf('FOR UPDATE')
      expect(lock).toBeGreaterThan(-1)
      expect(login.slice(lock)).toContain(`subject = ${subject}`)
      expect(login.slice(lock)).toContain('user_id =')
    }
  })

  it('checks enabled status and revocation when resolving access tokens', () => {
    const start = sql.lastIndexOf('FUNCTION require_user(')
    const tokenValidation = sql.slice(start, sql.indexOf('END require_user;', start))
    // The public wrapper delegates to the JWT package.
    expect(tokenValidation).toContain('odb_auth_jwt.require_user')
    const jwtStart = sql.indexOf('PACKAGE BODY APP.odb_auth_jwt AS')
    const jwtEnd = sql.indexOf('END odb_auth_jwt;', jwtStart)
    const jwt = sql.slice(jwtStart, jwtEnd)
    expect(jwt).toContain('s.revoked_at IS NULL')
    expect(jwt).toContain('u.enabled = 1')
    expect(jwt).toContain('u.token_version = l_token_version')
  })

  it('protects all access endpoints and pages lists without credential material', async () => {
    process.env.ODBVUE_ADB_SCHEMA_USERNAME = 'ODBVUE'
    process.env.ODBVUE_ADB_SCHEMA_PASSWORD = 'test-password'
    process.env.ODBVUE_APP_ADMIN_USERNAME = 'owner@example.com'
    process.env.ODBVUE_APP_ADMIN_PASSWORD = 'CustomSecure123!'
    const { adminPackage } =
      await import('../../../../../apps/db/src/migrations/00000000000003-admin.js')
    const endpoints = compileApplicationEndpoints(adminPackage.application()).filter((endpoint) =>
      /^users\/:id\/(sessions|identities)/.test(endpoint.effectivePattern),
    )
    expect(endpoints).toHaveLength(5)
    for (const endpoint of endpoints) {
      const node = endpoint.toNode()
      expect(node.source).toContain("odb_auth.has_role(v_auth_user_id, 'admin')")
      if (node.method === 'GET') {
        expect(node.source).toContain("'nextCursor' VALUE")
        expect(node.source).not.toContain('password_hash')
        expect(node.source).not.toContain('refresh_token')
      } else {
        expect(node.source).toContain('p_actor_id => v_auth_user_id')
        expect(node.source).toContain(':status_code := 204')
      }
    }
    const adminSql = adminPackage.toSQLUp()
    expect(adminSql).toContain('AUTH_SESSION_ID_REQUIRED')
    expect(adminSql).toContain('odb_auth.revoke_sessions(p_id, p_session_id)')
    expect(adminSql).toContain('odb_auth.unlink_identity(p_id, p_identity_id)')
  })
})
