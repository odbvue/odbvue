import { describe, expect, it } from 'vitest'
import { odbHealth, odbHealthPackage } from '../../../src/capabilities/health/index.js'
import { odbStoragePackage } from '../../../src/capabilities/storage/index.js'

const sql = odbHealthPackage.toSQLUp({ schema: 'APP' })
const procedure = (name: string) => {
  const start = sql.indexOf(`  PROCEDURE ${name}`, sql.indexOf('PACKAGE BODY'))
  const end = sql.indexOf(`  END ${name};`, start)
  if (start < 0 || end < 0) throw new Error(`Missing health procedure ${name}`)
  return sql.slice(start, end)
}

describe('health capability', () => {
  it('installs independent one-minute jobs and starts checks unknown', () => {
    const install = odbHealth.toSQLUp({ schema: 'APP' })
    for (const component of ['DATABASE', 'SCHEDULER', 'EMAIL', 'STORAGE', 'CONFIGURATION']) {
      expect(install).toContain(`'ODB_HEALTH_${component}'`)
      expect(install).toContain(`APP.ODB_HEALTH.CHECK_${component}`)
      expect(install).toContain(`'${component.toLowerCase()}', 'unknown'`)
    }
    expect(install).toContain('FREQ=MINUTELY;INTERVAL=1')
    expect(odbHealth.toSQLDown({ schema: 'APP' })).toContain('odb_scheduler.remove_seeded_job')
  })

  it('checks invalid objects and bounded scheduler and email failures', () => {
    expect(procedure('check_database')).toContain("status = 'INVALID' AND ROWNUM <= 1")
    expect(procedure('check_database')).toContain("l_status := 'critical'")
    expect(procedure('check_scheduler')).toContain("SYSTIMESTAMP - NUMTODSINTERVAL(1, 'DAY')")
    expect(procedure('check_scheduler')).toContain("status = 'FAILED'")
    expect(procedure('check_email')).toContain("NUMTODSINTERVAL(900, 'SECOND')")
    expect(procedure('check_email')).toContain("NUMTODSINTERVAL(3600, 'SECOND')")
    for (const component of ['database', 'scheduler', 'email', 'storage', 'configuration']) {
      const check = procedure(`check_${component}`)
      expect(check).toContain("l_status := 'unknown'")
      expect(check).toContain('WHEN OTHERS THEN')
      expect(check).toContain(`record_result('${component}', l_status, l_detail)`)
    }
  })

  it('reports stale checks as unknown and aggregates critical before warning', () => {
    const summary = procedure('read_summary')
    expect(summary).toContain("NUMTODSINTERVAL(180, 'SECOND')")
    expect(summary).toContain("= 'critical' THEN 4")
    expect(summary).toContain("= 'warning' THEN 3")
    expect(summary).toContain('JSON_OBJECTAGG(KEY component VALUE')
    expect(summary).toContain('l_count != 5 AND l_severity < 2')
    expect(summary).toContain("WHEN l_severity = 4 THEN\n        p_status := 'critical'")
    expect(summary).toContain("WHEN l_severity = 3 THEN\n        p_status := 'warning'")
    expect(summary).toContain("WHEN l_severity = 2 THEN\n        p_status := 'unknown'")
    expect(procedure('read_component')).toContain("NUMTODSINTERVAL(180, 'SECOND')")
    expect(procedure('read_component')).toContain('WHEN NO_DATA_FOUND THEN')
  })

  it('tracks S3 probes before writes and retries cleanup before another probe', () => {
    const check = procedure('check_storage')
    const insert = check.indexOf('INSERT INTO odb_health_probes')
    const probe = check.indexOf('odb_storage.health_s3(l_endpoint_id, l_token, FALSE)')
    expect(check.indexOf('odb_storage.health_s3(l_previous_endpoint, l_token, TRUE)')).toBeLessThan(
      insert,
    )
    expect(check.indexOf('COMMIT;', insert)).toBeLessThan(probe)
    expect(check.indexOf('DELETE FROM odb_health_probes', probe)).toBeGreaterThan(probe)
    expect(check.indexOf('FROM odb_storage_usage', probe)).toBeGreaterThan(probe)
    expect(check).toContain('ROLLBACK TO health_storage')
    const storage = odbStoragePackage.toSQLUp()
    const start = storage.indexOf('  PROCEDURE health_s3(', storage.indexOf('PACKAGE BODY'))
    const health = storage.slice(start, storage.indexOf('  END health_s3;', start))
    for (const method of ["'PUT'", "'GET'", "'DELETE'"]) expect(health).toContain(method)
    expect(health).toContain('DBMS_LOB.COMPARE(l_content, l_received)')
    expect(storage).toContain('UTL_HTTP.SET_TRANSFER_TIMEOUT(5)')
  })
})
