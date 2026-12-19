import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { connect } from '../../../src/execution/oracle.js'

const connectString = process.env.ODB_TEST_CONNECT_STRING
const wallet = process.env.ODB_TEST_WALLET_DIR

describe.skipIf(!connectString || process.env.ODB_TEST_STATISTICS_APP !== '1')(
  'Scheduler collection with isolated Oracle fixtures',
  () => {
    const suffix = randomBytes(5).toString('hex').toUpperCase()
    const state = `OVT_STATE_${suffix}`
    const runs = `OVT_RUNS_${suffix}`
    const failures = `OVT_FAIL_${suffix}`
    const totals = `OVT_TOTAL_${suffix}`
    const trigger = `OVT_TRG_${suffix}`
    const created: string[] = []
    let connection: Awaited<ReturnType<typeof connect>>
    let other: Awaited<ReturnType<typeof connect>>
    let collect: string

    beforeAll(async () => {
      vi.stubEnv('ODBVUE_ADB_SCHEMA_USERNAME', process.env.ODB_TEST_USER || 'ODB_TEST')
      vi.stubEnv('ODBVUE_ADB_SCHEMA_PASSWORD', 'test-password')
      vi.stubEnv('ODBVUE_APP_ADMIN_USERNAME', 'owner@example.test')
      vi.stubEnv('ODBVUE_APP_ADMIN_PASSWORD', 'CustomSecure123!')
      const { adminPackage } =
        await import('../../../../../apps/db/src/migrations/00000000000003-admin.js')
      const sql = adminPackage.toSQLUp()
      const start = sql.indexOf('  PROCEDURE collect_scheduler_failures IS')
      const end = sql.indexOf('  END collect_scheduler_failures;', start)
      if (start < 0 || end < 0) throw new Error('Scheduler collector SQL not found')
      const procedure = sql
        .slice(start, end + '  END collect_scheduler_failures;'.length)
        .replaceAll('app_scheduler_collection', state)
        .replaceAll('user_scheduler_job_run_details', runs)
        .replaceAll('app_scheduler_failures', failures)
      collect = `DECLARE\n${procedure}\nBEGIN\n  collect_scheduler_failures;\nEND;`

      const config = {
        connectString,
        user: process.env.ODB_TEST_USER,
        password: process.env.ODB_TEST_PASSWORD,
        configDir: wallet,
        walletLocation: wallet,
        walletPassword: process.env.ODB_TEST_WALLET_PASSWORD,
      }
      connection = await connect(config)
      other = await connect(config)
      other.callTimeout = 15_000
      await connection.execute("ALTER SESSION SET TIME_ZONE = '-07:00'")
      await other.execute("ALTER SESSION SET TIME_ZONE = '+05:00'")
      for (const [name, columns] of [
        [
          state,
          'id NUMBER PRIMARY KEY, watermark TIMESTAMP NOT NULL, overlap_minutes NUMBER NOT NULL, possible_gap_since TIMESTAMP',
        ],
        [
          runs,
          'log_id NUMBER PRIMARY KEY, log_date TIMESTAMP WITH TIME ZONE, status VARCHAR2(30), actual_start_date TIMESTAMP WITH TIME ZONE',
        ],
        [
          failures,
          'log_id NUMBER PRIMARY KEY CHECK (log_id <> 999), started_at TIMESTAMP NOT NULL',
        ],
        [totals, 'value NUMBER NOT NULL'],
      ]) {
        await connection.execute(`CREATE TABLE ${name} (${columns})`)
        created.push(name)
      }
      await connection.execute(
        `INSERT INTO ${state} VALUES (1, SYS_EXTRACT_UTC(SYSTIMESTAMP) - INTERVAL '3' DAY, 1440, NULL)`,
      )
      await connection.execute(`INSERT INTO ${totals} VALUES (0)`)
      await connection.execute(`CREATE TRIGGER ${trigger} AFTER INSERT ON ${failures}
        BEGIN UPDATE ${totals} SET value = value + 1; END;`)
      await connection.commit()
    }, 60_000)

    afterAll(async () => {
      await other?.close()
      if (connection) {
        await connection.rollback()
        for (const name of created.toReversed()) await connection.execute(`DROP TABLE ${name}`)
        await connection.close()
      }
      vi.unstubAllEnvs()
    })

    it('recovers retained backlog, retries atomically, and serializes overlapping collectors', async () => {
      const insertRun = async (
        id: number,
        ageHours: number,
        status = 'FAILED',
        hasStart = true,
      ) => {
        await connection.execute(
          `INSERT INTO ${runs} VALUES (:id, (SYSTIMESTAMP - NUMTODSINTERVAL(:age, 'HOUR')) AT TIME ZONE '-07:00', :status,
            ${hasStart ? "(SYSTIMESTAMP - NUMTODSINTERVAL(:age, 'HOUR')) AT TIME ZONE '-07:00'" : 'NULL'})`,
          { id, age: ageHours, status },
        )
      }
      const readState = async () => {
        const result = await connection.execute<{
          WATERMARK: string
          POSSIBLE_GAP: number
          TOTAL: number
        }>(
          `SELECT TO_CHAR(watermark, 'YYYY-MM-DD HH24:MI:SS.FF6') AS watermark,
            CASE WHEN possible_gap_since IS NULL THEN 0 ELSE 1 END AS possible_gap,
            (SELECT value FROM ${totals}) AS total FROM ${state} WHERE id = 1`,
        )
        return result.rows![0]
      }

      await insertRun(10, 60)
      await insertRun(20, 36)
      await insertRun(30, 12)
      await insertRun(40, 12, 'SUCCEEDED')
      await insertRun(50, 12, 'FAILED', false)
      await insertRun(999, 60)
      await connection.commit()
      const initial = await readState()

      await expect(connection.execute(collect)).rejects.toThrow()
      await connection.commit()
      expect(await readState()).toEqual(initial)
      await connection.execute(`DELETE FROM ${runs} WHERE log_id = 999`)
      await connection.commit()

      await connection.execute(collect)
      const first = await readState()
      expect(first.POSSIBLE_GAP).toBe(1)
      expect(first.TOTAL).toBe(1)
      const progress = await connection.execute<{ HOURS: number }>(
        `SELECT (CAST(watermark AS DATE) - CAST(TO_TIMESTAMP(:initial, 'YYYY-MM-DD HH24:MI:SS.FF6') AS DATE)) * 24 AS hours
         FROM ${state} WHERE id = 1`,
        { initial: initial.WATERMARK },
      )
      expect(progress.rows![0].HOURS).toBe(24)
      await connection.execute(collect)
      await connection.execute(collect)
      expect((await readState()).TOTAL).toBe(3)

      await insertRun(60, 12)
      await connection.commit()
      await connection.execute(collect)
      await connection.execute(collect)
      expect((await readState()).TOTAL).toBe(4)

      await insertRun(70, 1)
      await connection.commit()
      await connection.execute(`SELECT id FROM ${state} WHERE id = 1 FOR UPDATE`)
      const concurrent = other.execute(collect)
      try {
        await new Promise((resolve) => setTimeout(resolve, 200))
        await connection.execute(collect)
      } finally {
        await connection.rollback()
        await concurrent
      }
      expect((await readState()).TOTAL).toBe(5)

      const utc = await connection.execute<{ MATCHED: number }>(
        `SELECT COUNT(*) AS matched FROM ${failures} f JOIN ${runs} r ON r.log_id = f.log_id
         WHERE f.started_at = SYS_EXTRACT_UTC(r.actual_start_date)`,
      )
      expect(utc.rows![0].MATCHED).toBe(5)

      await connection.execute(`UPDATE ${state} SET overlap_minutes = 60`)
      await insertRun(80, 2)
      await insertRun(90, 0.5)
      await connection.commit()
      await connection.execute(collect)
      expect((await readState()).TOTAL).toBe(6)
      const missed = await connection.execute<{ TOTAL: number }>(
        `SELECT COUNT(*) AS total FROM ${failures} WHERE log_id = 80`,
      )
      expect(missed.rows![0].TOTAL).toBe(0)
    }, 60_000)
  },
)
