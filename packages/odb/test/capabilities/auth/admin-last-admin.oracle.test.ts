import { randomBytes } from 'node:crypto'
import oracledb from 'oracledb'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { connect } from '../../../src/execution/oracle.js'

const connectString = process.env.ODB_TEST_CONNECT_STRING
const wallet = process.env.ODB_TEST_WALLET_DIR

// This suite commits changes and must only run against a disposable, isolated schema.
describe.skipIf(!connectString || process.env.ODB_TEST_ADMIN_ISOLATED !== '1')(
  'last administrator protection on Oracle',
  () => {
    let first: oracledb.Connection
    let second: oracledb.Connection
    let created = false
    const ids = [randomBytes(16).toString('hex'), randomBytes(16).toString('hex')]
    const actor = randomBytes(16).toString('hex')

    async function resetFixture() {
      await first.execute('UPDATE odb_auth_users SET enabled = 1 WHERE id IN (:a, :b)', {
        a: ids[0],
        b: ids[1],
      })
      await first.execute(
        "DELETE FROM odb_auth_user_roles WHERE role = 'admin' AND user_id IN (:a, :b)",
        { a: ids[0], b: ids[1] },
      )
      for (const id of ids) {
        await first.execute(
          "INSERT INTO odb_auth_user_roles (user_id, role) VALUES (:id, 'admin')",
          {
            id,
          },
        )
      }
      await first.commit()
    }

    async function remove(connection: oracledb.Connection, id: string) {
      await connection.execute("BEGIN pck_admin.set_user_role(:id, :actor, 'admin', FALSE); END;", {
        id,
        actor,
      })
    }

    async function disable(connection: oracledb.Connection, id: string) {
      const result = await connection.execute(
        'BEGIN pck_admin.set_user_enabled(:id, :actor, FALSE, :items); END;',
        { id, actor, items: { dir: oracledb.BIND_OUT, type: oracledb.CURSOR } },
      )
      await (result.outBinds as { items: oracledb.ResultSet<unknown> }).items.close()
    }

    beforeAll(async () => {
      const config = {
        connectString,
        user: process.env.ODB_TEST_USER,
        password: process.env.ODB_TEST_PASSWORD,
        configDir: wallet,
        walletLocation: wallet,
        walletPassword: process.env.ODB_TEST_WALLET_PASSWORD,
      }
      first = await connect(config)
      second = await connect(config)
      const existing = await first.execute<{ CNT: number }>(
        "SELECT COUNT(*) AS cnt FROM odb_auth_user_roles WHERE role = 'admin'",
      )
      if (existing.rows?.[0]?.CNT !== 0) {
        throw new Error(
          'Last-admin tests require a disposable schema with no existing admin grants',
        )
      }
      for (const id of ids) {
        await first.execute('INSERT INTO odb_auth_users (id, username) VALUES (:id, :username)', {
          id,
          username: `${id}@example.test`,
        })
      }
      created = true
      await resetFixture()
    }, 30_000)

    afterEach(async () => {
      await second.rollback()
      await first.rollback()
      if (created) await resetFixture()
    })

    afterAll(async () => {
      if (created) {
        await first.execute('DELETE FROM odb_auth_users WHERE id IN (:a, :b)', {
          a: ids[0],
          b: ids[1],
        })
        await first.commit()
      }
      await second?.close()
      await first?.close()
    })

    it('protects the only enabled administrator while allowing disabled grants to be removed', async () => {
      await first.execute('UPDATE odb_auth_users SET enabled = 0 WHERE id = :id', { id: ids[1] })
      await expect(remove(first, ids[0]!)).rejects.toThrow('ADMIN_LAST_ADMIN')
      await expect(disable(first, ids[0]!)).rejects.toThrow('ADMIN_LAST_ADMIN')
      await expect(remove(first, ids[1]!)).resolves.toBeUndefined()
    })

    it('allows one of two active administrators to be removed or disabled', async () => {
      await remove(first, ids[0]!)
      await expect(disable(first, ids[1]!)).rejects.toThrow('ADMIN_LAST_ADMIN')
      await first.rollback()
      await disable(first, ids[0]!)
      await expect(remove(first, ids[1]!)).rejects.toThrow('ADMIN_LAST_ADMIN')
    })

    it.each(['expired', 'future', 'expiring'] as const)(
      'does not count an administrator with a %s grant',
      async (validity) => {
        await first.execute(
          validity === 'expired'
            ? "UPDATE odb_auth_user_roles SET valid_from = SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '2' DAY, valid_to = SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '1' DAY WHERE user_id = :id AND role = 'admin'"
            : validity === 'future'
              ? "UPDATE odb_auth_user_roles SET valid_from = SYS_EXTRACT_UTC(SYSTIMESTAMP) + INTERVAL '1' DAY WHERE user_id = :id AND role = 'admin'"
              : "UPDATE odb_auth_user_roles SET valid_to = SYS_EXTRACT_UTC(SYSTIMESTAMP) + INTERVAL '1' DAY WHERE user_id = :id AND role = 'admin'",
          { id: ids[1] },
        )
        await expect(remove(first, ids[0]!)).rejects.toThrow('ADMIN_LAST_ADMIN')
      },
    )

    it.each(['remove', 'disable'] as const)(
      'serializes a concurrent %s against role removal',
      async (operation) => {
        await (operation === 'remove' ? remove(first, ids[0]!) : disable(first, ids[0]!))
        const pending = remove(second, ids[1]!).then(
          () => null,
          (error: unknown) => error,
        )
        try {
          const outcome = await Promise.race([
            pending.then(() => 'finished'),
            new Promise<'waiting'>((resolve) => setTimeout(() => resolve('waiting'), 200)),
          ])
          expect(outcome).toBe('waiting')
        } finally {
          await first.commit()
        }
        expect(await pending).toBeInstanceOf(Error)
        expect(String(await pending)).toContain('ADMIN_LAST_ADMIN')
      },
      15_000,
    )
  },
)
