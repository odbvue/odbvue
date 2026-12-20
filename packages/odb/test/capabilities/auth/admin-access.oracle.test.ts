import { randomBytes } from 'node:crypto'
import oracledb from 'oracledb'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { connect } from '../../../src/execution/oracle.js'

// These tests commit and must run only against a disposable, isolated schema.
describe.skipIf(
  !process.env.ODB_TEST_CONNECT_STRING || process.env.ODB_TEST_ADMIN_ISOLATED !== '1',
)('administered access on Oracle', () => {
  let first: oracledb.Connection
  let second: oracledb.Connection
  const id = randomBytes(16).toString('hex')
  const actor = randomBytes(16).toString('hex')
  const sessions = [randomBytes(16).toString('hex'), randomBytes(16).toString('hex')]
  const refreshTokens = [randomBytes(64).toString('hex'), randomBytes(64).toString('hex')]
  const identities = [randomBytes(16).toString('hex'), randomBytes(16).toString('hex')]
  const subject = BigInt(`0x${randomBytes(16).toString('hex')}`).toString()

  async function accessToken(session: string) {
    const result = await first.execute(
      'BEGIN :token := odb_auth_jwt.create_access_token(:id, :sid, 0); END;',
      { token: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 4000 }, id, sid: session },
    )
    return (result.outBinds as { token: string }).token
  }

  async function requireUser(token: string) {
    return first.execute('BEGIN :id := odb_auth.require_user(:token); END;', {
      id: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 32 },
      token,
    })
  }

  async function refresh(token: string) {
    return first.execute('BEGIN odb_auth.refresh(:token, :access, :next); END;', {
      token,
      access: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 4000 },
      next: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 4000 },
    })
  }

  beforeAll(async () => {
    const config = {
      connectString: process.env.ODB_TEST_CONNECT_STRING,
      user: process.env.ODB_TEST_USER,
      password: process.env.ODB_TEST_PASSWORD,
      configDir: process.env.ODB_TEST_WALLET_DIR,
      walletLocation: process.env.ODB_TEST_WALLET_DIR,
      walletPassword: process.env.ODB_TEST_WALLET_PASSWORD,
    }
    first = await connect(config)
    second = await connect(config)
    await first.execute('INSERT INTO odb_auth_users (id, username) VALUES (:id, :username)', {
      id,
      username: `${id}@example.test`,
    })
    await first.commit()
  })

  beforeEach(async () => {
    await first.execute('DELETE FROM odb_auth_sessions WHERE user_id = :id', { id })
    await first.execute('DELETE FROM odb_auth_identities WHERE user_id = :id', { id })
    await first.execute('UPDATE odb_auth_users SET enabled = 1, token_version = 0 WHERE id = :id', {
      id,
    })
    await first.execute(
      "INSERT INTO odb_auth_identities (id, user_id, issuer, subject, password_hash) VALUES (:identity, :id, 'password', :subject, 'test-hash')",
      { identity: identities[0], id, subject: `${id}@example.test` },
    )
    await first.execute(
      "INSERT INTO odb_auth_identities (id, user_id, issuer, subject) VALUES (:identity, :id, 'https://accounts.google.com', :subject)",
      { identity: identities[1], id, subject },
    )
    for (const [index, session] of sessions.entries())
      await first.execute(
        "INSERT INTO odb_auth_sessions (id, user_id, refresh_token_hash, expires_at) VALUES (:sid, :id, odb_auth_crypto.hash_token(:token), SYS_EXTRACT_UTC(SYSTIMESTAMP) + INTERVAL '1' DAY)",
        { sid: session, id, token: refreshTokens[index] },
      )
    await first.commit()
  })

  afterEach(async () => {
    await second.rollback()
    await first.rollback()
  })

  afterAll(async () => {
    if (first) {
      await first.execute('DELETE FROM odb_audit_logs WHERE user_id = :actor', { actor })
      await first.execute('DELETE FROM odb_auth_sessions WHERE user_id = :id', { id })
      await first.execute('DELETE FROM odb_auth_users WHERE id = :id', { id })
      await first.commit()
      await first.close()
    }
    await second?.close()
  })

  it('commits required success records with the mutation and removes both on rollback', async () => {
    const count = async () => {
      const result = await second.execute<{ CNT: number }>(
        "SELECT COUNT(*) AS cnt FROM odb_audit_logs WHERE user_id = :actor AND target_id = :id AND event_name = 'admin.user.sessions.revoke'",
        { actor, id },
      )
      return result.rows?.[0]?.CNT
    }
    const revoke = () =>
      first.execute('BEGIN pck_admin.revoke_user_session(:id, :sid, :actor); END;', {
        id,
        sid: sessions[0],
        actor,
      })
    await revoke()
    expect(await count()).toBe(0)
    await first.rollback()
    expect(await count()).toBe(0)
    await revoke()
    await first.commit()
    expect(await count()).toBe(1)
  })

  it('preserves failed attempts independently of the caller rollback', async () => {
    await first.execute(
      "BEGIN odb_audit.privileged_attempt(:actor, 'admin.user.status', 'user', :id, 'failure'); END;",
      { actor, id },
    )
    await first.rollback()
    const result = await second.execute<{ CNT: number }>(
      "SELECT COUNT(*) AS cnt FROM odb_audit_logs WHERE user_id = :actor AND target_id = :id AND event_outcome = 'failure'",
      { actor, id },
    )
    expect(result.rows?.[0]?.CNT).toBe(1)
  })

  it('rolls back the mutation even when a caller catches an audit write failure', async () => {
    const trigger = `odb_test_aud_${id.slice(0, 12)}`
    await first.execute(`
      CREATE TRIGGER ${trigger} BEFORE INSERT ON odb_audit_logs FOR EACH ROW
      DECLARE v_actor VARCHAR2(255);
      BEGIN
        SELECT JSON_VALUE(:NEW.attributes, '$."user.id"' RETURNING VARCHAR2(255) NULL ON ERROR)
          INTO v_actor FROM dual;
        IF v_actor = '${actor}' THEN RAISE_APPLICATION_ERROR(-20999, 'test audit failure'); END IF;
      END;`)
    try {
      await first.execute(
        'BEGIN BEGIN pck_admin.revoke_user_session(:id, :sid, :actor); EXCEPTION WHEN OTHERS THEN NULL; END; END;',
        { id, sid: sessions[0], actor },
      )
      const result = await first.execute<{ CNT: number }>(
        'SELECT COUNT(*) AS cnt FROM odb_auth_sessions WHERE id = :sid AND revoked_at IS NULL',
        { sid: sessions[0] },
      )
      expect(result.rows?.[0]?.CNT).toBe(1)
    } finally {
      await first.rollback()
      await first.execute(`DROP TRIGGER ${trigger}`)
    }
  })

  it('revokes an individual session without revoking another, then revokes all', async () => {
    const one = await accessToken(sessions[0]!)
    const two = await accessToken(sessions[1]!)
    await requireUser(one!)
    await requireUser(two!)
    await first.execute('BEGIN pck_admin.revoke_user_session(:id, :sid, :actor); END;', {
      id,
      sid: sessions[0],
      actor,
    })
    await expect(requireUser(one!)).rejects.toThrow()
    await expect(refresh(refreshTokens[0]!)).rejects.toThrow()
    await expect(requireUser(two!)).resolves.toBeDefined()
    await first.execute('BEGIN pck_admin.revoke_all_user_sessions(:id, :actor); END;', {
      id,
      actor,
    })
    await expect(requireUser(two!)).rejects.toThrow()
  })

  it('treats missing, already revoked, and other users sessions as no-ops', async () => {
    const otherUser = randomBytes(16).toString('hex')
    const otherSession = randomBytes(16).toString('hex')
    await first.execute('INSERT INTO odb_auth_users (id, username) VALUES (:id, :username)', {
      id: otherUser,
      username: `${otherUser}@example.test`,
    })
    await first.execute(
      "INSERT INTO odb_auth_sessions (id, user_id, refresh_token_hash, expires_at) VALUES (:sid, :id, odb_auth_crypto.hash_token(:token), SYS_EXTRACT_UTC(SYSTIMESTAMP) + INTERVAL '1' DAY)",
      { sid: otherSession, id: otherUser, token: randomBytes(64).toString('hex') },
    )
    const revoke = (sid: string) =>
      first.execute('BEGIN odb_auth.revoke_sessions(:id, :sid); END;', { id, sid })

    await revoke(sessions[0]!)
    await revoke(sessions[0]!)
    await revoke(randomBytes(16).toString('hex'))
    await revoke(otherSession)

    const result = await first.execute<{ ID: string; REVOKED: number }>(
      'SELECT id, CASE WHEN revoked_at IS NULL THEN 0 ELSE 1 END AS revoked FROM odb_auth_sessions WHERE id IN (:one, :two, :other)',
      { one: sessions[0], two: sessions[1], other: otherSession },
    )
    expect(result.rows).toHaveLength(3)
    expect(Object.fromEntries(result.rows!.map((row) => [row.ID, row.REVOKED]))).toEqual({
      [sessions[0]!]: 1,
      [sessions[1]!]: 0,
      [otherSession]: 0,
    })
    await expect(
      first.execute('BEGIN odb_auth.revoke_sessions(:id, :sid); END;', {
        id: randomBytes(16).toString('hex'),
        sid: sessions[1],
      }),
    ).rejects.toThrow('AUTH_USER_NOT_FOUND')
  })

  it('serializes overlapping session revocations', async () => {
    await first.execute('BEGIN odb_auth.revoke_sessions(:id, :sid); END;', { id, sid: sessions[0] })
    const pending = second.execute('BEGIN odb_auth.revoke_sessions(:id, NULL); END;', { id })
    try {
      expect(
        await Promise.race([
          pending.then(() => 'finished'),
          new Promise<'waiting'>((resolve) => setTimeout(() => resolve('waiting'), 200)),
        ]),
      ).toBe('waiting')
    } finally {
      await first.commit()
    }
    await pending
    const result = await second.execute<{ CNT: number }>(
      'SELECT COUNT(*) AS cnt FROM odb_auth_sessions WHERE user_id = :id AND revoked_at IS NULL',
      { id },
    )
    expect(result.rows?.[0]?.CNT).toBe(0)
  }, 15_000)

  it('revokes existing access when an account is disabled', async () => {
    const token = await accessToken(sessions[0]!)
    await first
      .execute('BEGIN pck_admin.set_user_enabled(:id, :actor, FALSE, :items); END;', {
        id,
        actor,
        items: { dir: oracledb.BIND_OUT, type: oracledb.CURSOR },
      })
      .then(async (result) => {
        await (result.outBinds as { items: oracledb.ResultSet<unknown> }).items.close()
      })
    await expect(requireUser(token)).rejects.toThrow()
    await expect(refresh(refreshTokens[0]!)).rejects.toThrow()
    const result = await first.execute<{ CNT: number }>(
      'SELECT COUNT(*) AS cnt FROM odb_auth_sessions WHERE user_id = :id AND revoked_at IS NULL',
      { id },
    )
    expect(result.rows?.[0]?.CNT).toBe(0)
  })

  it.each([
    { google: 'N', ldap: 'N', addLdap: false, allowed: false },
    { google: 'Y', ldap: 'N', addLdap: false, allowed: true },
    { google: 'N', ldap: 'N', addLdap: true, allowed: false },
    { google: 'N', ldap: 'Y', addLdap: true, allowed: true },
  ])(
    'checks remaining identities against enabled providers (google=$google, ldap=$ldap, linked LDAP=$addLdap)',
    async ({ google, ldap, addLdap, allowed }) => {
      for (const [setting, value] of [
        ['AUTH_PASSWORD_ENABLED', 'Y'],
        ['AUTH_GOOGLE_ENABLED', google],
        ['AUTH_LDAP_ENABLED', ldap],
      ]) {
        const result = await first.execute(
          'UPDATE odb_settings_store SET value = :value WHERE id = :setting',
          { value, setting },
        )
        expect(result.rowsAffected).toBe(1)
      }
      if (addLdap) {
        await first.execute(
          "INSERT INTO odb_auth_identities (id, user_id, issuer, subject) VALUES (:identity, :id, 'ldap', :subject)",
          { identity: randomBytes(16).toString('hex'), id, subject: `ldap-${id}` },
        )
      }

      const unlink = first.execute('BEGIN odb_auth.unlink_identity(:id, :identity); END;', {
        id,
        identity: identities[0],
      })
      if (allowed) await expect(unlink).resolves.toBeDefined()
      else await expect(unlink).rejects.toThrow('AUTH_LAST_IDENTITY')

      const identity = await first.execute<{ CNT: number }>(
        'SELECT COUNT(*) AS cnt FROM odb_auth_identities WHERE user_id = :id AND id = :identity',
        { id, identity: identities[0] },
      )
      const user = await first.execute<{ TOKEN_VERSION: number }>(
        'SELECT token_version FROM odb_auth_users WHERE id = :id',
        { id },
      )
      const activeSessions = await first.execute<{ CNT: number }>(
        'SELECT COUNT(*) AS cnt FROM odb_auth_sessions WHERE user_id = :id AND revoked_at IS NULL',
        { id },
      )
      expect(identity.rows?.[0]?.CNT).toBe(allowed ? 0 : 1)
      expect(user.rows?.[0]?.TOKEN_VERSION).toBe(allowed ? 1 : 0)
      expect(activeSessions.rows?.[0]?.CNT).toBe(allowed ? 0 : 2)
    },
  )

  it('serializes concurrent unlinks and rejects removal of the final usable identity', async () => {
    await first.execute('BEGIN odb_auth.unlink_identity(:id, :identity); END;', {
      id,
      identity: identities[0],
    })
    const pending = second
      .execute('BEGIN odb_auth.unlink_identity(:id, :identity); END;', {
        id,
        identity: identities[1],
      })
      .then(
        () => null,
        (error: unknown) => error,
      )
    try {
      expect(
        await Promise.race([
          pending.then(() => 'finished'),
          new Promise<'waiting'>((resolve) => setTimeout(() => resolve('waiting'), 200)),
        ]),
      ).toBe('waiting')
    } finally {
      await first.commit()
    }
    expect(String(await pending)).toContain('AUTH_LAST_IDENTITY')
  }, 15_000)
})
