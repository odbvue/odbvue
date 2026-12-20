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
        await expect(disable(first, ids[0]!)).rejects.toThrow('ADMIN_LAST_ADMIN')
      },
    )

    it('requires another permanent administrator even when the target grant expires', async () => {
      await first.execute(
        "UPDATE odb_auth_user_roles SET valid_to = SYS_EXTRACT_UTC(SYSTIMESTAMP) + INTERVAL '1' DAY WHERE user_id = :id AND role = 'admin'",
        { id: ids[0] },
      )
      await first.execute(
        "UPDATE odb_auth_user_roles SET valid_to = SYS_EXTRACT_UTC(SYSTIMESTAMP) + INTERVAL '1' DAY WHERE user_id = :id AND role = 'admin'",
        { id: ids[1] },
      )
      await expect(remove(first, ids[0]!)).rejects.toThrow('ADMIN_LAST_ADMIN')
      await expect(disable(first, ids[0]!)).rejects.toThrow('ADMIN_LAST_ADMIN')
      await first.execute(
        "UPDATE odb_auth_user_roles SET valid_to = NULL WHERE user_id = :id AND role = 'admin'",
        { id: ids[1] },
      )
      await expect(remove(first, ids[0]!)).resolves.toBeUndefined()
    })

    it('manages role members and evaluates authorization changes and validity immediately', async () => {
      const role = `test.${ids[0]}`
      const permission = `test.permission.${ids[0]}`
      await first.execute('INSERT INTO odb_auth_roles (role) VALUES (:role)', { role })
      await first.execute(
        'INSERT INTO odb_auth_role_permissions (role, permission) VALUES (:role, :permission)',
        { role, permission },
      )

      const setRole = async (id: string, assigned: boolean) => {
        await first.execute(
          `BEGIN pck_admin.set_user_role(:id, :actor, :role, ${assigned ? 'TRUE' : 'FALSE'}); END;`,
          { id, actor, role },
        )
      }
      const authorization = async (id: string) => {
        const result = await first.execute(
          `BEGIN
             IF odb_auth.has_role(:id, :role) THEN :has_role := 1; ELSE :has_role := 0; END IF;
             IF odb_auth.has_permission(:id, :permission) THEN :has_permission := 1; ELSE :has_permission := 0; END IF;
           END;`,
          {
            id,
            role,
            permission,
            has_role: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
            has_permission: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
          },
        )
        return result.outBinds as { has_role: number; has_permission: number }
      }
      const members = async (available: boolean, search: string) => {
        const result = await first.execute(
          `BEGIN pck_admin.${available ? 'list_available_role_users' : 'list_role_users'}(:role, NULL, 5, :search, :items); END;`,
          { role, search, items: { dir: oracledb.BIND_OUT, type: oracledb.CURSOR } },
          { outFormat: oracledb.OUT_FORMAT_OBJECT },
        )
        const cursor = (result.outBinds as { items: oracledb.ResultSet<Record<string, unknown>> })
          .items
        try {
          return await cursor.getRows()
        } finally {
          await cursor.close()
        }
      }

      expect(await members(true, ids[0]!)).toHaveLength(1)
      expect(await authorization(ids[0]!)).toEqual({ has_role: 0, has_permission: 0 })
      await setRole(ids[0]!, true)
      expect(await authorization(ids[0]!)).toEqual({ has_role: 1, has_permission: 1 })
      expect(await members(true, ids[0]!)).toHaveLength(0)
      expect(await members(false, ids[0]!)).toMatchObject([
        { id: ids[0], assignmentStatus: 'active' },
      ])
      await setRole(ids[0]!, false)
      expect(await authorization(ids[0]!)).toEqual({ has_role: 0, has_permission: 0 })
      await setRole(ids[0]!, true)

      await first.execute(
        "UPDATE odb_auth_user_roles SET valid_from = SYS_EXTRACT_UTC(SYSTIMESTAMP) + INTERVAL '1' DAY WHERE user_id = :id AND role = :role",
        { id: ids[0], role },
      )
      await setRole(ids[0]!, true)
      expect(await members(false, ids[0]!)).toMatchObject([{ assignmentStatus: 'scheduled' }])
      expect(await members(true, ids[0]!)).toHaveLength(0)
      expect(await authorization(ids[0]!)).toEqual({ has_role: 0, has_permission: 0 })

      await first.execute(
        "UPDATE odb_auth_user_roles SET valid_from = SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '2' DAY, valid_to = SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '1' DAY WHERE user_id = :id AND role = :role",
        { id: ids[0], role },
      )
      expect(await members(false, ids[0]!)).toMatchObject([{ assignmentStatus: 'expired' }])
      await setRole(ids[0]!, false)
      expect(await members(false, ids[0]!)).toHaveLength(0)
      expect(await members(true, ids[0]!)).toHaveLength(1)
      expect(await authorization(ids[0]!)).toEqual({ has_role: 0, has_permission: 0 })
      await setRole(ids[0]!, true)
      await first.execute('UPDATE odb_auth_users SET enabled = 0 WHERE id = :id', { id: ids[0] })
      expect(await members(true, ids[0]!)).toHaveLength(0)
      expect(await members(false, ids[0]!)).toHaveLength(0)
      expect(await authorization(ids[0]!)).toEqual({ has_role: 0, has_permission: 0 })
    })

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
