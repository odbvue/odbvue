import { randomBytes } from 'node:crypto'
import oracledb from 'oracledb'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { connect } from '../../../src/execution/oracle.js'
import { odbOracle } from '../../../src/oracle/index.js'

const connectString = process.env.ODB_TEST_CONNECT_STRING
const wallet = process.env.ODB_TEST_WALLET_DIR

describe.skipIf(!connectString)('UTC timestamps on Oracle', () => {
  let connection: Awaited<ReturnType<typeof connect>>

  beforeAll(async () => {
    connection = await connect({
      connectString,
      user: process.env.ODB_TEST_USER,
      password: process.env.ODB_TEST_PASSWORD,
      configDir: wallet,
      walletLocation: wallet,
      walletPassword: process.env.ODB_TEST_WALLET_PASSWORD,
    })
  }, 30_000)

  afterAll(async () => {
    await connection?.close()
  })

  it.each(['-08:00', '+05:30'])(
    'compares and serializes UTC instants across DST with session zone %s',
    async (zone) => {
      await connection.execute(`ALTER SESSION SET TIME_ZONE = '${zone}'`)
      await connection.execute(`DECLARE
  l_now TIMESTAMP := ${odbOracle.utcNow().toSQL()};
  l_from TIMESTAMP := TO_TIMESTAMP('2024-03-10T06:59:59.000Z', 'FXYYYY-MM-DD"T"HH24:MI:SS.FF3"Z"');
  l_to TIMESTAMP := TO_TIMESTAMP('2024-03-10T07:00:00.000Z', 'FXYYYY-MM-DD"T"HH24:MI:SS.FF3"Z"');
  l_count PLS_INTEGER;
BEGIN
  IF l_now > SYS_EXTRACT_UTC(SYSTIMESTAMP) OR
     l_now < SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '1' MINUTE THEN
    raise_application_error(-20000, 'Current UTC instant is incorrect');
  END IF;
  SELECT COUNT(*) INTO l_count FROM (
    SELECT SYS_EXTRACT_UTC(FROM_TZ(TIMESTAMP '2024-03-10 01:59:59', '-05:00')) AS created FROM dual
    UNION ALL
    SELECT SYS_EXTRACT_UTC(FROM_TZ(TIMESTAMP '2024-03-10 03:00:00', '-04:00')) FROM dual
    UNION ALL
    SELECT SYS_EXTRACT_UTC(FROM_TZ(TIMESTAMP '2024-03-10 03:00:01', '-04:00')) FROM dual
  ) WHERE created >= l_from AND created <= l_to
    AND TO_TIMESTAMP(TO_CHAR(created, 'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"'),
      'FXYYYY-MM-DD"T"HH24:MI:SS.FF6"Z"') = created;
  IF l_count != 2 THEN
    raise_application_error(-20000, 'UTC filtering or cursor round-trip failed');
  END IF;
END;`)
    },
  )
})

describe.skipIf(!connectString || process.env.ODB_TEST_EMAILS_APP !== '1')(
  'email references on a deployed test schema',
  () => {
    let connection: Awaited<ReturnType<typeof connect>>
    const id = () => randomBytes(16).toString('hex')

    beforeAll(async () => {
      connection = await connect({
        connectString,
        user: process.env.ODB_TEST_USER,
        password: process.env.ODB_TEST_PASSWORD,
        configDir: wallet,
        walletLocation: wallet,
        walletPassword: process.env.ODB_TEST_WALLET_PASSWORD,
      })
    }, 30_000)

    afterEach(async () => {
      await connection.rollback()
    })

    afterAll(async () => {
      await connection?.close()
    })

    it('keeps recipient history tied to user IDs across address reuse and locks attempted recipients', async () => {
      const userA = id()
      const userB = id()
      const emailA = id()
      const emailB = id()
      const unlinked = id()
      const address = `${id()}@example.test`
      await connection.execute(
        'INSERT INTO odb_auth_users (id, username) VALUES (:id, :username)',
        { id: userA, username: address },
      )
      for (const email of [emailA, emailB, unlinked]) {
        await connection.execute(
          "INSERT INTO odb_emails_queue (id, subject, content) VALUES (:id, 'Test', TO_CLOB('Test'))",
          { id: email },
        )
        await connection.execute(
          "INSERT INTO odb_emails_addr (id_email, addr_type, addr_addr) VALUES (:id, 'To', :address)",
          { id: email, address },
        )
      }
      await connection.execute(
        "BEGIN odb_emails.ref(:email, 'auth.user', :user_id, 'recipient'); END;",
        { email: emailA, user_id: userA },
      )
      await connection.execute(
        "BEGIN odb_emails.ref(:email, 'auth.user', :user_id, 'owner'); END;",
        { email: unlinked, user_id: userA },
      )
      await connection.execute('UPDATE odb_auth_users SET username = :username WHERE id = :id', {
        username: `${id()}@example.test`,
        id: userA,
      })
      await connection.execute(
        'INSERT INTO odb_auth_users (id, username) VALUES (:id, :username)',
        { id: userB, username: address },
      )
      await connection.execute(
        "BEGIN odb_emails.ref(:email, 'auth.user', :user_id, 'recipient'); END;",
        { email: emailB, user_id: userB },
      )

      const history = async (userId: string) => {
        const result = await connection.execute(
          `BEGIN pck_admin.list_user_emails(
                p_after => NULL, p_limit => 5, p_search => NULL, p_address => NULL,
                p_recipient => NULL, p_user_id => :user_id, p_from => NULL, p_to => NULL,
                p_delivered_from => NULL, p_delivered_to => NULL, p_items => :items
              ); END;`,
          { user_id: userId, items: { dir: oracledb.BIND_OUT, type: oracledb.CURSOR } },
        )
        const cursor = (result.outBinds as { items: oracledb.ResultSet<unknown[]> }).items
        try {
          return (await cursor.getRows(10)).map((row) => row[0])
        } finally {
          await cursor.close()
        }
      }
      expect(await history(userA)).toEqual([emailA])
      expect(await history(userB)).toEqual([emailB])

      await connection.execute('UPDATE odb_emails_queue SET attempts = 1 WHERE id = :id', {
        id: emailA,
      })
      await expect(
        connection.execute(
          "BEGIN odb_emails.ref(:email, 'auth.user', :user_id, 'recipient'); END;",
          { email: emailA, user_id: userB },
        ),
      ).rejects.toThrow('EMAILS_RECIPIENTS_LOCKED')
      await expect(
        connection.execute("BEGIN odb_emails.addr(:email, 'Cc', :address); END;", {
          email: emailA,
          address: `${id()}@example.test`,
        }),
      ).rejects.toThrow('EMAILS_RECIPIENTS_LOCKED')
    })
  },
)
