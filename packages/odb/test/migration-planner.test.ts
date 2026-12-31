import { describe, expect, it } from 'vitest'

import { alterTable, defineMigration, emitMigrationSql } from '../src/migration.js'
import { splitSqlStatements } from '../src/execution/sql.js'
import { odbQuery } from '../src/query/index.js'
import {
  migrationMetadataSql,
  ODB_MIGRATIONS_TABLE,
  ODB_MIGRATION_OBJECTS_TABLE,
} from '../src/migration-metadata.js'
import { planMigrations, type MigrationCatalogEntry } from '../src/migration-planner.js'
import { odbPackage, odbType } from '../src/schema/package.js'
import { odbTable } from '../src/schema/table.js'
import { cond, odbLiteral } from '../src/schema/attribute.js'

const migrations: MigrationCatalogEntry[] = [
  { id: '20260601000000_users', tag: '1.0.0' },
  { id: '20260602000000_users' },
  { id: '20260603000000_orders', tag: '1.1.0' },
]

describe('migration planner', () => {
  it('adds missing typed columns and indexes before packages without discarding data on rollback', () => {
    const jobs = odbTable('jobs', (t) => ({ parentId: t.guid(), output: t.string(4000) }))
    const migration = defineMigration('upgrade', { schema: 'APP' })
      .install(
        alterTable(jobs)
          .addColumnIfNotExists(jobs.parentId)
          .addColumnIfNotExists(jobs.output)
          .addIndexIfNotExists('jobs_ix_parent', [jobs.parentId]),
      )
      .install(
        odbPackage('worker', (pkg) => {
          pkg.proc('run', {}, () => {})
        }),
      )
      .compile()
    const sql = migration.up().join('\n')
    expect(sql).toContain(
      "FROM all_tab_columns\n    WHERE owner = 'APP' AND table_name = 'JOBS' AND column_name = 'PARENT_ID'",
    )
    expect(sql).toContain("EXECUTE IMMEDIATE 'ALTER TABLE APP.jobs ADD (parent_id CHAR(32 CHAR))'")
    expect(sql).toContain(
      "EXECUTE IMMEDIATE 'ALTER TABLE APP.jobs ADD (output VARCHAR2(4000 CHAR))'",
    )
    expect(sql).toContain(
      "FROM all_indexes\n    WHERE owner = 'APP' AND table_name = 'JOBS' AND index_name = 'JOBS_IX_PARENT'",
    )
    expect(sql).toContain('CREATE INDEX APP.jobs_ix_parent ON APP.jobs (parent_id)')
    expect(sql.indexOf('CREATE INDEX APP.jobs_ix_parent')).toBeLessThan(
      sql.indexOf('PACKAGE APP.WORKER_BLUE'),
    )
    expect(migration.down().join('\n')).not.toMatch(/DROP COLUMN|DROP INDEX/)
  })

  it('qualifies typed migration calls after installing retained shared dependencies', () => {
    const runtime = odbPackage('runtime', (pkg) => ({
      run: pkg.proc('run', { in: { message: odbType.string() } }, () => {}),
    }))
    const migration = defineMigration('upgrade', { schema: 'app' })
      .install(runtime, { retainOnRollback: true })
      .upCall(runtime.run(odbLiteral("O'Brien")))
      .downCall(runtime.run(odbLiteral('restore')))
      .compile()
    const sql = migration.up().join('\n')
    expect(sql).toContain("BEGIN\n  APP.runtime.run('O''Brien');\nEND;\n/")
    expect(sql.indexOf("APP.runtime.run('O''Brien')")).toBeGreaterThan(
      sql.indexOf('PACKAGE BODY APP.RUNTIME_BLUE'),
    )
    expect(migration.down().join('\n')).not.toContain('DROP PACKAGE')
    expect(migration.down().join('\n')).toContain("APP.runtime.run('restore')")
    expect(() =>
      alterTable('jobs').addIndexIfNotExists('bad-name', [
        odbTable('t', (t) => ({ id: t.guid() })).id,
      ]),
    ).toThrow('Invalid Oracle')
    expect(() => alterTable('jobs').addIndexIfNotExists('valid', [])).toThrow('at least one column')
  })

  it('emits consecutive typed migration queries as separate executable statements', () => {
    const models = odbTable('models', (table) => ({ id: table.string(32).primaryKey() }))
    const migration = defineMigration('models', { schema: 'APP' })
      .upQuery(odbQuery().insertInto(models).values({ id: 'one;quoted' }))
      .upQuery(odbQuery().insertInto(models).values({ id: 'two' }))
      .downQuery(odbQuery().deleteFrom(models).where(cond.eq(models.id, 'one;quoted')))
      .downQuery(odbQuery().deleteFrom(models).where(cond.eq(models.id, 'two')))
      .compile()

    expect(splitSqlStatements(emitMigrationSql(migration.up()))).toEqual([
      "INSERT INTO APP.models (id) VALUES ('one;quoted')",
      "INSERT INTO APP.models (id) VALUES ('two')",
    ])
    expect(splitSqlStatements(emitMigrationSql(migration.down()))).toEqual([
      "DELETE FROM APP.models WHERE id = 'one;quoted'",
      "DELETE FROM APP.models WHERE id = 'two'",
    ])
  })
  it('preserves an inline migration tag', () => {
    expect(
      defineMigration('20260601000000_initial', { schema: 'APP', tag: '1.0.0' }).compile().tag,
    ).toBe('1.0.0')
  })

  it('defines ODB-owned migration metadata tables', () => {
    const sql = migrationMetadataSql('APP').join('\n')

    expect(sql).toContain(`CREATE TABLE APP.${ODB_MIGRATIONS_TABLE}`)
    expect(sql).toContain(`CREATE TABLE APP.${ODB_MIGRATION_OBJECTS_TABLE}`)
  })

  it('uses the ODB-owned registry for blue-green objects', () => {
    const pkg = odbPackage('pck_test', (definition) => {
      definition.proc('run', {}, () => {})
    })
    const migration = defineMigration('20260601000000_test', { schema: 'APP' })
      .install(pkg)
      .compile()

    expect(migration.up().join('\n')).toContain(`APP.${ODB_MIGRATION_OBJECTS_TABLE}`)
  })

  it('rejects package compilation errors before swapping the blue-green synonym', () => {
    const pkg = odbPackage('pck_test', (definition) => {
      definition.proc('run', {}, () => {})
    })
    const statements = defineMigration('upgrade', { schema: 'APP' }).install(pkg).compile().up()
    const check = statements.findIndex((statement) => statement.includes('FROM all_errors'))
    const swap = statements.findIndex((statement) =>
      statement.includes('CREATE OR REPLACE SYNONYM'),
    )
    const registry = statements.findIndex((statement) =>
      statement.includes(`MERGE INTO APP.${ODB_MIGRATION_OBJECTS_TABLE}`),
    )
    expect(check).toBeGreaterThan(0)
    expect(check).toBeLessThan(swap)
    expect(swap).toBeLessThan(registry)
    expect(statements[check]).toContain("owner = 'APP' AND name = 'PCK_TEST_BLUE'")
    expect(statements[check]).toContain("attribute = 'ERROR'")
    expect(statements[check]).toContain('Package APP.PCK_TEST_BLUE compilation failed at line ')
    expect(statements[check]).toContain('WHEN NO_DATA_FOUND THEN')
  })

  it('moves one migration when no target is provided', () => {
    expect(planMigrations(migrations, [], { direction: 'up' }).steps).toEqual([
      { ...migrations[0], direction: 'up' },
    ])

    expect(
      planMigrations(
        migrations,
        migrations.map((migration) => migration.id),
        {
          direction: 'down',
        },
      ).steps,
    ).toEqual([{ ...migrations[2], direction: 'down' }])
  })

  it('plans all migrations through a tag', () => {
    const plan = planMigrations(migrations, [], { direction: 'up', target: '1.1.0' })

    expect(plan.direction).toBe('up')
    expect(plan.targetId).toBe('20260603000000_orders')
    expect(plan.steps.map((step) => step.id)).toEqual(migrations.map((migration) => migration.id))
  })

  it('leaves the target tag applied when moving down', () => {
    const plan = planMigrations(
      migrations,
      migrations.map((migration) => migration.id),
      { direction: 'down', target: '1.0.0' },
    )

    expect(plan.steps.map((step) => step.id)).toEqual([
      '20260603000000_orders',
      '20260602000000_users',
    ])
  })

  it('infers direction for a target-only plan', () => {
    expect(planMigrations(migrations, [migrations[0].id], { target: 'latest' }).direction).toBe(
      'up',
    )
    expect(
      planMigrations(migrations, [migrations[0].id, migrations[1].id], { target: 'base' })
        .direction,
    ).toBe('down')
  })

  it('returns an empty plan at a boundary or reached target', () => {
    expect(planMigrations(migrations, [], { direction: 'down' }).steps).toEqual([])
    expect(planMigrations(migrations, [], { target: 'base' }).direction).toBeNull()
  })

  it('rejects targets in the wrong direction', () => {
    expect(() =>
      planMigrations(migrations, [migrations[0].id, migrations[1].id], {
        direction: 'up',
        target: 'base',
      }),
    ).toThrow('behind the current migration')
  })

  it('rejects applied migrations that are not a local prefix', () => {
    expect(() => planMigrations(migrations, [migrations[1].id], { direction: 'up' })).toThrow(
      'does not match local migration',
    )
  })

  it('rejects unknown and duplicate tags', () => {
    expect(() => planMigrations(migrations, [], { target: '2.0.0' })).toThrow(
      'Unknown migration target',
    )
    expect(() =>
      planMigrations(
        [
          { id: 'one', tag: '1.0.0' },
          { id: 'two', tag: '1.0.0' },
        ],
        [],
        { direction: 'up' },
      ),
    ).toThrow('Duplicate migration tag')
  })

  it('rejects reserved tags', () => {
    expect(() => planMigrations([{ id: 'one', tag: 'latest' }], [], { direction: 'up' })).toThrow(
      'reserved tag',
    )
  })
})
