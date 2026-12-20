import oracledb from 'oracledb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { connect } from '../../../src/execution/oracle.js'

const connectString = process.env.ODB_TEST_CONNECT_STRING

describe.skipIf(!connectString || process.env.ODB_TEST_HEALTH_APP !== '1')(
  'health aggregation on a disposable Oracle application',
  () => {
    let connection: Awaited<ReturnType<typeof connect>>
    beforeAll(async () => {
      connection = await connect({
        connectString,
        user: process.env.ODB_TEST_USER,
        password: process.env.ODB_TEST_PASSWORD,
        configDir: process.env.ODB_TEST_WALLET_DIR,
        walletLocation: process.env.ODB_TEST_WALLET_DIR,
        walletPassword: process.env.ODB_TEST_WALLET_PASSWORD,
      })
    }, 30_000)
    afterAll(async () => {
      await connection?.close()
    })

    it('aggregates failures and stale or missing snapshots without committing changes', async () => {
      const read = async () => {
        const result = await connection.execute<{ status: string; components: string }>(
          `DECLARE l_components CLOB;
           BEGIN odb_health.read_summary(:status, l_components);
             :components := DBMS_LOB.SUBSTR(l_components, 4000, 1);
           END;`,
          {
            status: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 16 },
            components: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 4000 },
          },
        )
        if (!result.outBinds) throw new Error('Missing health response')
        return {
          status: result.outBinds.status,
          components: JSON.parse(result.outBinds.components),
        }
      }
      try {
        await connection.execute(
          "UPDATE odb_health_checks SET status = 'healthy', last_run = SYS_EXTRACT_UTC(SYSTIMESTAMP)",
        )
        expect((await read()).status).toBe('healthy')
        await connection.execute(
          "UPDATE odb_health_checks SET status = 'warning' WHERE component = 'email'",
        )
        expect((await read()).status).toBe('warning')
        await connection.execute(
          "UPDATE odb_health_checks SET status = 'critical' WHERE component = 'database'",
        )
        expect((await read()).status).toBe('critical')
        await connection.execute("DELETE FROM odb_health_checks WHERE component = 'storage'")
        expect((await read()).status).toBe('critical')
        await connection.execute(
          "UPDATE odb_health_checks SET last_run = SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '4' MINUTE WHERE component = 'database'",
        )
        expect((await read()).components.database).toBe('unknown')
        expect((await read()).status).toBe('warning')
        const component = await connection.execute<{
          status: string
          lastRun: string
          detail: string
        }>('BEGIN odb_health.read_component(:component, :status, :lastRun, :detail); END;', {
          component: 'database',
          status: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 16 },
          lastRun: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 24 },
          detail: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 1000 },
        })
        expect(component.outBinds).toMatchObject({
          status: 'unknown',
          lastRun: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/),
          detail: expect.stringContaining('Health check is stale. Last result:'),
        })
        await connection.execute(
          "UPDATE odb_health_checks SET status = 'healthy' WHERE component = 'email'",
        )
        expect((await read()).status).toBe('unknown')
      } finally {
        await connection.rollback()
      }
    })
  },
)
