import fs from 'fs'
import path from 'path'
import { pathToFileURL } from 'url'

import { Column, emitColumnDef, type ColumnOptions, type ColumnType } from './schema/column.js'
import { cond, odbLiteral, plsqlExpr, PlsqlStatement } from './schema/attribute.js'
import { odbOrdsSchema } from './ords.js'
import { odbQuery } from './query/index.js'
import { odbOracle } from './oracle/index.js'
import { type Schema } from './schema/schema.js'
import { odbTable, type Table } from './schema/table.js'
import { odbBlock, odbType, type AnyQueryBuilder } from './schema/package.js'
import type { OdbApplication } from './schema/package.js'
import { emitApplicationOrdsDownSql, emitApplicationOrdsSql } from './application.js'
import { compileApplicationEndpoints } from './schema/package.js'
import { ODB_MIGRATION_OBJECTS_TABLE } from './migration-metadata.js'

/** Registry table tracking the active blue/green color per deployed object. */
export const BLUE_GREEN_REGISTRY_TABLE = ODB_MIGRATION_OBJECTS_TABLE

export type BlueGreenColor = 'BLUE' | 'GREEN'

/** Per-object deployment decision computed across the ordered migration set. */
export type BlueGreenPlanEntry = {
  /** Color this migration deploys the object to (the idle copy). */
  color: BlueGreenColor
  /** Color the previous version lives on; used to revert on `down`. */
  previousColor?: BlueGreenColor
  /** True when this is the object's first install (no previous color). */
  first: boolean
}

export type BlueGreenPlan = Map<string, BlueGreenPlanEntry>

/**
 * An install artifact deployed via blue/green: created under a colored physical
 * name behind a stable synonym so live callers are never blocked by a recompile.
 */
export interface BlueGreenArtifact extends MigrationSqlArtifact {
  readonly isBlueGreen: true
  /** Public (synonym) name that callers reference. */
  readonly objectName: string
  toSQLUp(options?: { schema?: string; physicalName?: string }): string
  toSQLDown(options?: { schema?: string; physicalName?: string }): string
}

function isBlueGreenArtifact(artifact: unknown): artifact is BlueGreenArtifact {
  return (
    typeof artifact === 'object' &&
    artifact !== null &&
    (artifact as { isBlueGreen?: unknown }).isBlueGreen === true
  )
}

function isApplicationArtifact(artifact: unknown): artifact is MigrationApplicationArtifact {
  return (
    typeof artifact === 'object' &&
    artifact !== null &&
    typeof (artifact as { application?: unknown }).application === 'function'
  )
}

function hasServiceEndpoints(artifact: MigrationApplicationArtifact): boolean {
  return compileApplicationEndpoints(artifact.application()).length > 0
}

/** Apply the migration schema to a query builder that supports deferred qualification. */
function applyQuerySchema<T extends AnyQueryBuilder>(query: T, schema: string): T {
  const maybe = query as { resolveSchema?: (s: string) => unknown }
  if (typeof maybe.resolveSchema === 'function') maybe.resolveSchema(schema)
  return query
}

function emitMigrationQuery(query: AnyQueryBuilder, schema: string): string {
  const sql = applyQuerySchema(query, schema).toSQL().trimEnd()
  return sql.endsWith(';') ? sql : `${sql};`
}

export type MigrationOptions = {
  schema: string
  tag?: string
}

export type MigrationDefinition = {
  name: string
  schema: string
  tag?: string
  /** Public names of blue/green artifacts installed by this migration. */
  blueGreenObjects: string[]
  up: (plan?: BlueGreenPlan) => string[]
  down: (plan?: BlueGreenPlan) => string[]
}

export type MigrationSqlArtifact = {
  toSQLUp(options?: { schema?: string }): string
  toSQLDown(options?: { schema?: string }): string
}

export type MigrationApplicationArtifact = {
  application(): OdbApplication
}

function validateSchema(schema: string): string {
  if (!/^[A-Za-z][A-Za-z0-9_$#]*$/.test(schema)) {
    throw new Error(`Invalid Oracle schema name: ${schema}`)
  }
  return schema.toUpperCase()
}

/** Colored physical object name, e.g. `PCK_APP` + `BLUE` → `PCK_APP_BLUE`. */
function physicalName(objectName: string, color: BlueGreenColor): string {
  return `${objectName.toUpperCase()}_${color}`
}

/** Repoint the stable synonym at the colored physical object. */
function synonymSwapSql(schema: string, publicName: string, physical: string): string {
  return `CREATE OR REPLACE SYNONYM ${schema}.${publicName} FOR ${schema}.${physical};`
}

function packageCompilationCheck(schema: string, physical: string): string {
  const errors = odbTable('all_errors', (table) => ({
    owner: table.string(128),
    objectName: table.string('name', 128),
    type: table.string(12),
    attribute: table.string(9),
    sequence: table.number(),
    line: table.number(),
    text: table.string(4000),
  }))
  return odbBlock((body) => {
    const { line, detail } = body.variables({
      line: odbType.number(),
      detail: odbType.string(1500),
    })
    body.block((check) => {
      check.query(
        odbQuery()
          .selectFrom(errors)
          .select([errors.line, odbOracle.substrb(errors.text, 1, 1500)])
          .into(line, detail)
          .where(cond.eq(errors.owner, odbLiteral(schema)))
          .where(cond.eq(errors.objectName, odbLiteral(physical)))
          .where(cond.or([cond.eq(errors.type, 'PACKAGE'), cond.eq(errors.type, 'PACKAGE BODY')]))
          .where(cond.eq(errors.attribute, 'ERROR'))
          .orderBy(errors.sequence)
          .limit(1),
      )
      check.raiseApplicationError(
        -20001,
        plsqlExpr.concat(
          `Package ${schema}.${physical} compilation failed at line `,
          odbOracle.toChar(line),
          ': ',
          detail,
        ),
      )
      check.when('NO_DATA_FOUND', (none) => none.null())
    })
  })
}

/** Drop the synonym, tolerating a missing synonym (ORA-01434 / ORA-01432). */
function synonymDropSql(schema: string, publicName: string): string {
  return [
    `BEGIN`,
    `  EXECUTE IMMEDIATE 'DROP SYNONYM ${schema}.${publicName}';`,
    `EXCEPTION WHEN OTHERS THEN`,
    `  IF SQLCODE NOT IN (-1434, -1432) THEN RAISE; END IF;`,
    `END;`,
    `/`,
  ].join('\n')
}

/** Upsert the active color for an object into the registry table. */
function registryMergeSql(
  schema: string,
  objectName: string,
  objectType: string,
  color: BlueGreenColor,
  migrationName: string,
): string {
  const table = `${schema}.${BLUE_GREEN_REGISTRY_TABLE}`
  const name = objectName.toUpperCase()
  const merge = odbQuery()
    .mergeInto(table, 't')
    .using(
      {
        objectName: odbLiteral(name),
        objectType: odbLiteral(objectType),
        activeColor: odbLiteral(color),
        migrationName: odbLiteral(migrationName),
      },
      's',
    )
  return (
    merge
      .on((target, source, expression) =>
        expression(target.ref('object_name'), '=', source.objectName),
      )
      .whenMatched({
        object_type: merge.sourceRef('objectType'),
        active_color: merge.sourceRef('activeColor'),
        migration_name: merge.sourceRef('migrationName'),
        updated: odbOracle.utcNow(),
      })
      .whenNotMatched({
        object_name: merge.sourceRef('objectName'),
        object_type: merge.sourceRef('objectType'),
        active_color: merge.sourceRef('activeColor'),
        migration_name: merge.sourceRef('migrationName'),
      })
      .toSQL() + ';'
  )
}

/** Remove an object from the registry (first-install rollback). */
function registryDeleteSql(schema: string, objectName: string): string {
  return `DELETE FROM ${schema}.${BLUE_GREEN_REGISTRY_TABLE} WHERE object_name = '${objectName.toUpperCase()}';`
}

/** Resolve the deployment decision for an object, defaulting to a first BLUE install. */
function resolvePlanEntry(plan: BlueGreenPlan | undefined, objectName: string): BlueGreenPlanEntry {
  return plan?.get(objectName) ?? { color: 'BLUE', first: true }
}

export class AlterTableBuilder {
  private readonly _ops: ((schema?: string) => string)[] = []

  constructor(
    private readonly _table: string,
    private readonly _schema?: string,
  ) {}

  private qualifiedName(schema?: string): string {
    return schema ? `${schema}.${this._table}` : this._table
  }

  private identifier(name: string): string {
    if (!/^[A-Za-z][A-Za-z0-9_$#]{0,127}$/.test(name)) {
      throw new Error(`Invalid Oracle alteration identifier: ${name}`)
    }
    return name
  }

  private ifMissing(kind: 'column' | 'index', name: string, sql: string, schema?: string): string {
    this.identifier(this._table)
    this.identifier(name)
    const owner = schema
      ? odbLiteral(validateSchema(schema)).toSQL()
      : "SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA')"
    const catalog = kind === 'column' ? 'all_tab_columns' : 'all_indexes'
    const column = kind === 'column' ? 'column_name' : 'index_name'
    return [
      'DECLARE',
      '  l_count PLS_INTEGER;',
      'BEGIN',
      `  SELECT COUNT(*) INTO l_count FROM ${catalog}`,
      `    WHERE owner = ${owner} AND table_name = ${odbLiteral(this._table.toUpperCase()).toSQL()} AND ${column} = ${odbLiteral(name.toUpperCase()).toSQL()};`,
      '  IF l_count = 0 THEN',
      `    EXECUTE IMMEDIATE ${odbLiteral(sql.replace(/;\s*$/, '')).toSQL()};`,
      '  END IF;',
      'END;',
      '/',
    ].join('\n')
  }

  addColumn(name: string, type: ColumnType, options: ColumnOptions = {}): this {
    const node = new Column(name, type, options).toNode()
    this._ops.push(
      (schema) => `ALTER TABLE ${this.qualifiedName(schema)} ADD (${emitColumnDef(node)});`,
    )
    return this
  }

  addColumnIfNotExists(column: Pick<Column, 'toNode'>): this {
    const node = column.toNode()
    this.identifier(node.name)
    this._ops.push((schema) =>
      this.ifMissing(
        'column',
        node.name,
        `ALTER TABLE ${this.qualifiedName(schema)} ADD (${emitColumnDef(node)});`,
        schema,
      ),
    )
    return this
  }

  addIndexIfNotExists(name: string, columns: readonly Pick<Column, 'toNode'>[]): this {
    this.identifier(name)
    if (!columns.length) throw new Error('An index requires at least one column.')
    const names = columns.map((column) => this.identifier(column.toNode().name))
    this._ops.push((schema) =>
      this.ifMissing(
        'index',
        name,
        `CREATE INDEX ${schema ? `${validateSchema(schema)}.` : ''}${name} ON ${this.qualifiedName(schema)} (${names.join(', ')});`,
        schema,
      ),
    )
    return this
  }

  dropColumn(name: string): this {
    this._ops.push((schema) => `ALTER TABLE ${this.qualifiedName(schema)} DROP COLUMN ${name};`)
    return this
  }

  compile(): string[] {
    return this._ops.map((operation) => operation(this._schema))
  }

  toSQLUp(options: { schema?: string } = {}): string {
    return this._ops.map((operation) => operation(options.schema ?? this._schema)).join('\n')
  }

  /** Installed alterations are forward-only; rollback must not discard stored data. */
  toSQLDown(): string {
    return ''
  }
}

export class MigrationBuilder {
  private readonly _installs: MigrationSqlArtifact[] = []
  private readonly _retainedInstalls = new Set<MigrationSqlArtifact>()
  private readonly _applications: MigrationApplicationArtifact[] = []
  private readonly _upRaw: string[] = []
  private readonly _downRaw: string[] = []
  private readonly _upQueries: AnyQueryBuilder[] = []
  private readonly _downQueries: AnyQueryBuilder[] = []
  private readonly _upCalls: PlsqlStatement[] = []
  private readonly _downCalls: PlsqlStatement[] = []

  constructor(
    private readonly _name: string,
    private readonly _options: MigrationOptions,
  ) {}

  /** Install a schema artifact (schema, table, package, pre-built api). */
  install(artifact: MigrationSqlArtifact, options: { retainOnRollback?: boolean } = {}): this {
    this._installs.push(artifact)
    if (options.retainOnRollback) this._retainedInstalls.add(artifact)
    if (isApplicationArtifact(artifact) && hasServiceEndpoints(artifact)) {
      this._applications.push(artifact)
    }
    return this
  }

  /** Collect canonical application contracts installed by this migration. */
  applications(): OdbApplication[] {
    return this._applications.map((artifact) => artifact.application())
  }

  /** Escape hatch: raw SQL appended to `up` after installs, before exposes. */
  upRaw(sql: string | string[]): this {
    this._upRaw.push(...(Array.isArray(sql) ? sql : [sql]))
    return this
  }

  /** Escape hatch: raw SQL run in `down` before uninstalls. */
  downRaw(sql: string | string[]): this {
    this._downRaw.push(...(Array.isArray(sql) ? sql : [sql]))
    return this
  }

  /** Execute a query builder statement during `up`. */
  upQuery(query: AnyQueryBuilder): this {
    this._upQueries.push(query)
    return this
  }

  /** Call a migration-schema-owned package after installing its dependencies. */
  upCall(statement: PlsqlStatement): this {
    if (!/^[A-Za-z][A-Za-z0-9_$#]*\.[A-Za-z][A-Za-z0-9_$#]*\(/.test(statement.toSQL())) {
      throw new Error('upCall requires an unqualified schema-owned package call.')
    }
    this._upCalls.push(statement)
    return this
  }

  /** Call a migration-schema-owned package during rollback. */
  downCall(statement: PlsqlStatement): this {
    if (!/^[A-Za-z][A-Za-z0-9_$#]*\.[A-Za-z][A-Za-z0-9_$#]*\(/.test(statement.toSQL())) {
      throw new Error('downCall requires an unqualified schema-owned package call.')
    }
    this._downCalls.push(statement)
    return this
  }

  /** Execute a query builder statement during `down`. */
  downQuery(query: AnyQueryBuilder): this {
    this._downQueries.push(query)
    return this
  }

  compile(): MigrationDefinition {
    const schema = validateSchema(this._options.schema)
    const migrationName = this._name

    const blueGreenObjects = this._installs.filter(isBlueGreenArtifact).map((a) => a.objectName)

    const up = (plan?: BlueGreenPlan): string[] => {
      const sql: string[] = []
      for (const artifact of this._installs) {
        if (isBlueGreenArtifact(artifact)) {
          const entry = resolvePlanEntry(plan, artifact.objectName)
          const physical = physicalName(artifact.objectName, entry.color)
          sql.push(artifact.toSQLUp({ schema, physicalName: physical }))
          sql.push(packageCompilationCheck(schema, physical))
          sql.push(synonymSwapSql(schema, artifact.objectName, physical))
          sql.push(
            registryMergeSql(schema, artifact.objectName, 'PACKAGE', entry.color, migrationName),
          )
        } else {
          sql.push(artifact.toSQLUp({ schema }))
        }
      }
      sql.push(...this._upRaw)
      sql.push(
        ...this._upCalls.map((statement) =>
          odbBlock((body) => body.call(new PlsqlStatement(`${schema}.${statement.toSQL()}`))),
        ),
      )
      sql.push(...this._upQueries.map((q) => emitMigrationQuery(q, schema)))
      if (this._applications.length) {
        sql.push(odbOrdsSchema(schema).toSQLUp())
        sql.push(
          ...this._applications.map((artifact) =>
            emitApplicationOrdsSql(artifact.application(), { schema }),
          ),
        )
      }
      return sql.filter(Boolean)
    }

    const down = (plan?: BlueGreenPlan): string[] => {
      const sql: string[] = []
      if (this._applications.length) {
        sql.push(
          ...this._applications
            .toReversed()
            .map((artifact) => emitApplicationOrdsDownSql(artifact.application(), { schema })),
        )
      }
      sql.push(...this._downRaw)
      sql.push(
        ...this._downCalls.map((statement) =>
          odbBlock((body) => body.call(new PlsqlStatement(`${schema}.${statement.toSQL()}`))),
        ),
      )
      sql.push(...this._downQueries.map((q) => emitMigrationQuery(q, schema)))
      for (const artifact of this._installs.toReversed()) {
        if (this._retainedInstalls.has(artifact)) continue
        if (isBlueGreenArtifact(artifact)) {
          const entry = resolvePlanEntry(plan, artifact.objectName)
          const physical = physicalName(artifact.objectName, entry.color)
          if (entry.first || !entry.previousColor) {
            sql.push(synonymDropSql(schema, artifact.objectName))
            sql.push(artifact.toSQLDown({ schema, physicalName: physical }))
            sql.push(registryDeleteSql(schema, artifact.objectName))
          } else {
            const previous = physicalName(artifact.objectName, entry.previousColor)
            sql.push(synonymSwapSql(schema, artifact.objectName, previous))
            sql.push(artifact.toSQLDown({ schema, physicalName: physical }))
            sql.push(
              registryMergeSql(
                schema,
                artifact.objectName,
                'PACKAGE',
                entry.previousColor,
                migrationName,
              ),
            )
          }
        } else {
          sql.push(artifact.toSQLDown({ schema }))
        }
      }
      return sql.filter(Boolean)
    }

    return {
      name: migrationName,
      schema,
      tag: this._options.tag,
      blueGreenObjects,
      up,
      down,
    }
  }
}

export function defineMigration(name: string, options: MigrationOptions): MigrationBuilder {
  return new MigrationBuilder(name, options)
}

export function alterTable(
  table: Pick<Table, 'name'> | string,
  schema?: Schema | string,
): AlterTableBuilder {
  const tableName = typeof table === 'string' ? table : table.name
  const schemaStr = typeof schema === 'string' ? schema : schema?.username
  return new AlterTableBuilder(tableName, schemaStr)
}

export type MigrationSqlOptions = {
  headerComments?: string[]
}

export type GeneratedMigration = {
  id: string
  tag?: string
  upPath: string
  downPath: string
}

export function emitMigrationSql(
  sql: string | string[],
  options: MigrationSqlOptions = {},
): string {
  const sections: string[] = []
  if (options.headerComments?.length) {
    sections.push(options.headerComments.map((l) => `-- ${l}`).join('\n'))
  }
  const body = Array.isArray(sql) ? sql : [sql]
  sections.push(...body.filter(Boolean))
  return sections.join('\n\n')
}

export async function generateMigrationsFromCompiledModules(
  migrationsSourceDir: string,
  sqlOutputDir: string,
): Promise<GeneratedMigration[]> {
  fs.mkdirSync(sqlOutputDir, { recursive: true })

  for (const entry of fs.readdirSync(sqlOutputDir)) {
    if (/^\d+_.*\.(up|down)\.sql$/.test(entry)) {
      fs.rmSync(path.join(sqlOutputDir, entry), { force: true })
    }
  }

  const result: GeneratedMigration[] = []
  const entries = fs
    .readdirSync(migrationsSourceDir)
    .filter((e) => e.endsWith('.js'))
    .toSorted()

  const compiled: MigrationDefinition[] = []
  for (const entry of entries) {
    const migrationPath = path.join(migrationsSourceDir, entry)
    const mod = await import(pathToFileURL(migrationPath).href)
    compiled.push((mod.migration as MigrationBuilder).compile())
  }

  const tags = new Set<string>()
  for (const migration of compiled) {
    if (!migration.tag) continue
    if (migration.tag === 'base' || migration.tag === 'latest') {
      throw new Error(`Migration ${migration.name} uses reserved tag "${migration.tag}"`)
    }
    if (tags.has(migration.tag)) {
      throw new Error(`Duplicate migration tag "${migration.tag}"`)
    }
    tags.add(migration.tag)
  }

  // Deterministic blue/green color per object, alternating on each install in
  // migration order. The k-th install of an object lands on the idle color
  // (BLUE for odd k, GREEN for even k); the previous version stays on the
  // opposite color for instant rollback via a synonym swap.
  const installCounts = new Map<string, number>()

  for (let i = 0; i < compiled.length; i++) {
    const mig = compiled[i]

    const plan: BlueGreenPlan = new Map()
    for (const objectName of mig.blueGreenObjects) {
      const k = (installCounts.get(objectName) ?? 0) + 1
      installCounts.set(objectName, k)
      const color: BlueGreenColor = k % 2 === 1 ? 'BLUE' : 'GREEN'
      const previousColor: BlueGreenColor | undefined =
        k === 1 ? undefined : color === 'BLUE' ? 'GREEN' : 'BLUE'
      plan.set(objectName, { color, previousColor, first: k === 1 })
    }

    const upPath = path.join(sqlOutputDir, `${mig.name}_up.sql`)
    const downPath = path.join(sqlOutputDir, `${mig.name}_down.sql`)
    result.push({
      id: mig.name,
      tag: mig.tag,
      upPath,
      downPath,
    })

    fs.writeFileSync(upPath, `${emitMigrationSql(mig.up(plan))}\n`, 'utf8')
    fs.writeFileSync(downPath, `${emitMigrationSql(mig.down(plan))}\n`, 'utf8')
  }

  return result
}
