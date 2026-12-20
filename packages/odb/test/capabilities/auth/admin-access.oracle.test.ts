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
      await first.execute('DELETE FROM odb_auth_sessions WHERE user_id = :id', { id })
      await first.execute('DELETE FROM odb_auth_users WHERE id = :id', { id })
      await first.commit()
      await first.close()
    }
    await second?.close()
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
