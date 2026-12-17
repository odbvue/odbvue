import { describe, expect, it } from 'vitest'
import { odbStatistics } from '../../../src/capabilities/statistics/index.js'

describe('statistics capability', () => {
  it('generates atomic counter updates and ordered gauge observations', () => {
    const sql = odbStatistics.toSQLUp({ schema: 'APP' })
    expect(sql).toContain('PRIMARY KEY (metric, bucket_start)')
    expect(sql).toContain('SYS_EXTRACT_UTC(SYSTIMESTAMP)')
    expect(sql).toContain('FLOOR(EXTRACT(MINUTE FROM p_observed_at) / 15) * 15')
    expect(sql).toContain("WHEN p_kind = 'counter' THEN value + p_value ELSE p_value")
    expect(sql).toContain("p_kind = 'counter' OR observed_at <= p_observed_at")
    expect(sql.match(/UPDATE \/\*\+ DISABLE_PARALLEL_DML NO_PARALLEL \*\//g)).toHaveLength(2)
    expect(sql).toContain('INSERT /*+ DISABLE_PARALLEL_DML NOAPPEND */ INTO odb_statistics_values')
    expect(sql).toMatch(
      /WHEN DUP_VAL_ON_INDEX THEN\s+UPDATE \/\*\+ DISABLE_PARALLEL_DML NO_PARALLEL \*\/ odb_statistics_values SET value = CASE/,
    )
    expect(sql).toContain('STATISTICS_NEGATIVE_INCREMENT')
    expect(sql).toContain('STATISTICS_TIME_REQUIRED')
    expect(sql).toContain('STATISTICS_METRIC_KIND_INVALID')
    expect(sql.match(/PRAGMA AUTONOMOUS_TRANSACTION/g)).toHaveLength(1)
    expect(sql.match(/COMMIT;/g)).toHaveLength(1)
    for (const kind of ['counter', 'gauge']) {
      expect(sql).toContain(`record_autonomous(p_metric, p_value, '${kind}', p_observed_at)`)
      expect(sql).toContain(`record_value(p_metric, p_value, '${kind}', p_observed_at)`)
    }
    expect(sql).not.toMatch(/odb_(?:auth|audit|emails|http|scheduler)/)
    expect(sql).toContain('ROLLBACK;\n      RAISE;')
  })

  it('validates and escapes registered metrics and qualifies their migration SQL', () => {
    expect(() =>
      odbStatistics.seed({ code: 'Invalid!', kind: 'counter', unit: 'count', description: 'x' }),
    ).toThrow('invalid metric code')
    const seed = odbStatistics.seed({
      code: 'orders.created',
      kind: 'counter',
      unit: 'count',
      description: "Customer's orders",
    })
    expect(seed.toSQLUp({ schema: 'APP' })).toContain(
      "INSERT INTO APP.odb_statistics_metrics (code, kind, unit, description) VALUES ('orders.created', 'counter', 'count', 'Customer''s orders')",
    )
    expect(seed.toSQLDown({ schema: 'APP' })).toContain(
      "DELETE FROM APP.odb_statistics_values WHERE metric = 'orders.created'",
    )
  })
})
