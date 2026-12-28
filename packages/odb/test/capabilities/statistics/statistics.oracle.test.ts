import { randomBytes } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { connect } from '../../../src/execution/oracle.js'
import { dashboardView } from '../../../../../apps/db/src/app/statistics.js'

const connectString = process.env.ODB_TEST_CONNECT_STRING
const wallet = process.env.ODB_TEST_WALLET_DIR

describe.skipIf(!connectString || process.env.ODB_TEST_STATISTICS_APP !== '1')(
  'statistics writes on a deployed Oracle test schema',
  () => {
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
      await connection.execute('ALTER SESSION FORCE PARALLEL DML PARALLEL 2')
    }, 30_000)

    afterEach(async () => {
      await connection.rollback()
    })

    afterAll(async () => {
      await connection?.close()
    })

    it('inserts and updates counter and gauge buckets repeatedly in one transaction', async () => {
      const suffix = randomBytes(16).toString('hex')
      const counter = `test.counter.${suffix}`
      const gauge = `test.gauge.${suffix}`
      for (const [code, kind] of [
        [counter, 'counter'],
        [gauge, 'gauge'],
      ]) {
        await connection.execute(
          `INSERT /*+ DISABLE_PARALLEL_DML NOAPPEND */ INTO odb_statistics_metrics
             (code, kind, unit, description) VALUES (:code, :kind, 'count', 'Test metric')`,
          { code, kind },
        )
      }
      await connection.execute(
        `BEGIN
           odb_statistics.increment(:counter, p_observed_at => TIMESTAMP '2026-01-01 10:01:00');
           odb_statistics.increment(:counter, 2, p_observed_at => TIMESTAMP '2026-01-01 10:02:00');
           odb_statistics.set_value(:gauge, 8, p_observed_at => TIMESTAMP '2026-01-01 10:02:00');
           odb_statistics.set_value(:gauge, 4, p_observed_at => TIMESTAMP '2026-01-01 10:01:00');
         END;`,
        { counter, gauge },
      )
      const result = await connection.execute<{ METRIC: string; VALUE: number }>(
        'SELECT metric, value FROM odb_statistics_values WHERE metric IN (:counter, :gauge) ORDER BY metric',
        { counter, gauge },
      )
      expect(result.rows).toEqual([
        { METRIC: counter, VALUE: 3 },
        { METRIC: gauge, VALUE: 8 },
      ])
    })

    it('records user MERGE inserts without blocking later bucket writes', async () => {
      const readTotal = async () => {
        const result = await connection.execute<{ TOTAL: number }>(
          `SELECT NVL(SUM(value), 0) AS total FROM odb_statistics_values
           WHERE metric = 'users' AND bucket_start = TIMESTAMP '2099-12-24 10:00:00'`,
        )
        return result.rows![0].TOTAL
      }
      const before = await readTotal()
      for (let i = 0; i < 2; i++) {
        const username = `${randomBytes(16).toString('hex')}@example.test`
        await connection.execute(
          `MERGE INTO odb_auth_users target
           USING (SELECT :username AS username FROM dual) source
           ON (target.username = source.username)
           WHEN NOT MATCHED THEN INSERT (username, created_at)
             VALUES (source.username, TIMESTAMP '2099-12-24 10:01:00')`,
          { username },
        )
      }
      expect(await readTotal()).toBe(before + 2)
    })

    it('shows current and partially recorded intervals without inventing earlier history', async () => {
      const metrics = `(SELECT 'errors' code, TIMESTAMP '2026-01-01 09:53:00' started_at, 'counter' kind FROM dual
        UNION ALL SELECT 'sessions', TIMESTAMP '2026-01-01 09:00:00', 'counter' FROM dual
        UNION ALL SELECT 'jobs', TIMESTAMP '2026-01-01 09:00:00', 'counter' FROM dual)`
      const values = `(SELECT 'errors' metric, TIMESTAMP '2026-01-01 09:45:00' bucket_start, 2 value FROM dual
        UNION ALL SELECT 'errors', TIMESTAMP '2026-01-01 10:00:00', 3 FROM dual)`
      const viewSql = dashboardView
        .toSQLUp({ schema: 'APP' })
        .replace('CREATE OR REPLACE VIEW APP.app_dashboard AS\n', '')
        .replace('SYS_EXTRACT_UTC(SYSTIMESTAMP)', "TIMESTAMP '2026-01-01 10:07:00'")
        .replaceAll('APP.odb_statistics_metrics', metrics)
        .replaceAll('APP.odb_statistics_values', values)
        .replace(/;$/, '')
      const result = await connection.execute<{
        METRIC: string
        BUCKET_START: string
        TOTAL: number | null
        COVERAGE: string
      }>(
        `SELECT metric, bucket_start, total, coverage FROM (${viewSql})
         WHERE period = 'hour' ORDER BY metric, bucket_start`,
      )
      expect(result.rows).toEqual([
        {
          METRIC: 'errors',
          BUCKET_START: '2026-01-01T09:15:00Z',
          TOTAL: null,
          COVERAGE: 'unknown',
        },
        {
          METRIC: 'errors',
          BUCKET_START: '2026-01-01T09:30:00Z',
          TOTAL: null,
          COVERAGE: 'unknown',
        },
        { METRIC: 'errors', BUCKET_START: '2026-01-01T09:45:00Z', TOTAL: 2, COVERAGE: 'partial' },
        { METRIC: 'errors', BUCKET_START: '2026-01-01T10:00:00Z', TOTAL: 3, COVERAGE: 'partial' },
        ...['09:15', '09:30', '09:45', '10:00'].map((time) => ({
          METRIC: 'jobs',
          BUCKET_START: `2026-01-01T${time}:00Z`,
          TOTAL: null,
          COVERAGE: 'unknown',
        })),
        ...['09:15', '09:30', '09:45', '10:00'].map((time) => ({
          METRIC: 'sessions',
          BUCKET_START: `2026-01-01T${time}:00Z`,
          TOTAL: 0,
          COVERAGE: time === '10:00' ? 'partial' : 'covered',
        })),
      ])
    })
  },
)
