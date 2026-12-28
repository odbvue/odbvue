import type { OdbType } from '../model.js'
import type { OrdsResultColumnNode } from '../ords.js'

export type PlsqlType =
  | 'VARCHAR2'
  | 'PLS_INTEGER'
  | 'NUMBER'
  | 'DATE'
  | 'BOOLEAN'
  | 'SYS_REFCURSOR'
  | 'CLOB'
  | 'BLOB'
  | 'INTEGER'
  | 'BINARY_INTEGER'
  | 'TIMESTAMP'

export type ParameterDirection = 'IN' | 'OUT' | 'IN OUT'

/** A typed PL/SQL value that can be rendered into generated source. */
export interface PlsqlValue<T extends PlsqlType | string = PlsqlType | string> {
  readonly type: T
  toSQL(): string
}

/** A named PL/SQL value, such as a procedure parameter or local variable. */
export interface PlsqlReference<
  T extends PlsqlType | string = PlsqlType | string,
> extends PlsqlValue<T> {
  readonly name: string
}

/** A typed PL/SQL expression produced by a builder helper. */
export class PlsqlExpression<T extends PlsqlType | string> implements PlsqlValue<T> {
  constructor(
    readonly type: T,
    private readonly sql: string,
  ) {}

  toSQL(): string {
    return this.sql
  }
}

/** A typed PL/SQL predicate suitable for control-flow conditions. */
class PlsqlBooleanExpressionImpl extends PlsqlExpression<'BOOLEAN'> {
  constructor(
    sql: string,
    private readonly querySql = sql,
  ) {
    super('BOOLEAN', sql)
  }

  /** Render this condition for SQL table predicates, where booleans are numeric. */
  toQuerySQL(): string {
    return this.querySql
  }

  and(...conditions: PlsqlBooleanExpression[]): PlsqlBooleanExpression {
    return cond.and([this, ...conditions])
  }

  or(...conditions: PlsqlBooleanExpression[]): PlsqlBooleanExpression {
    return cond.or([this, ...conditions])
  }

  not(): PlsqlBooleanExpression {
    return cond.not(this)
  }
}

export type PlsqlBooleanExpression = PlsqlBooleanExpressionImpl

/** A typed PL/SQL statement produced by a procedure-call wrapper. */
export class PlsqlStatement {
  /**
   * @param cursors Row columns of typed cursor OUT arguments, keyed by the upper-cased
   *                argument text, so a caller passing its own cursor parameter inherits them.
   */
  constructor(
    private readonly sql: string,
    readonly cursors?: Readonly<Record<string, readonly OrdsResultColumnNode[]>>,
    readonly paginations?: Readonly<Record<string, import('../pagination.js').CursorQueryMetadata>>,
  ) {}

  toSQL(): string {
    return this.sql
  }

  inSchema(schema: string): PlsqlStatement {
    if (
      !/^[A-Za-z][A-Za-z0-9_$#]{0,127}$/.test(schema) ||
      !/^[A-Za-z][A-Za-z0-9_$#]*\.[A-Za-z][A-Za-z0-9_$#]*\(/.test(this.sql)
    ) {
      throw new Error('Cannot qualify PL/SQL package call')
    }
    return new PlsqlStatement(`${schema}.${this.sql}`, this.cursors, this.paginations)
  }
}

export type PlsqlRenderable = string | { toSQL(): string }

export function renderPlsql(value: PlsqlRenderable): string {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object' && 'toSQL' in value && typeof value.toSQL === 'function') {
    return value.toSQL()
  }
  return String(value)
}

/** Build a procedure call; string arguments are PL/SQL expressions, not literals. */
export function plsqlCall(
  name: string,
  ...args: (PlsqlRenderable | number | boolean | null)[]
): PlsqlStatement {
  if (!/^[A-Za-z][A-Za-z0-9_$#]*(\.[A-Za-z][A-Za-z0-9_$#]*)*$/.test(name)) {
    throw new Error('plsqlCall: invalid procedure name.')
  }
  const rendered = args.map((arg) =>
    arg === null
      ? 'NULL'
      : typeof arg === 'boolean'
        ? arg
          ? 'TRUE'
          : 'FALSE'
        : renderPlsqlArg(arg),
  )
  return new PlsqlStatement(rendered.length ? `${name}(${rendered.join(', ')})` : name)
}

function renderPlsqlArg(value: PlsqlRenderable | number): string {
  if (typeof value !== 'number') return renderPlsql(value)
  if (!Number.isFinite(value)) throw new Error('plsqlCall: numeric arguments must be finite.')
  return String(value)
}

/**
 * Build a typed PL/SQL literal expression. Strings are safely single-quoted
 * (embedded quotes doubled); numbers render as-is.
 *
 * @example
 * odbLiteral('APP_VERSION') // → 'APP_VERSION' (VARCHAR2)
 * odbLiteral(42)            // → 42 (NUMBER)
 */
export function odbLiteral(value: string): PlsqlExpression<'VARCHAR2'>
export function odbLiteral(value: number): PlsqlExpression<'NUMBER'>
export function odbLiteral(
  value: string | number,
): PlsqlExpression<'VARCHAR2'> | PlsqlExpression<'NUMBER'> {
  return typeof value === 'number'
    ? new PlsqlExpression('NUMBER', String(value))
    : new PlsqlExpression('VARCHAR2', `'${value.replace(/'/g, "''")}'`)
}

export type PlsqlExpressionValue = { toSQL(): string } | string | number | boolean | null

function renderExpressionValue(value: PlsqlExpressionValue): string {
  if (typeof value === 'string') return odbLiteral(value).toSQL()
  if (typeof value === 'number') return String(value)
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE'
  if (value === null) return 'NULL'
  return value.toSQL()
}

function renderQueryExpressionValue(value: PlsqlExpressionValue): string {
  if (typeof value === 'boolean') return value ? '1' : '0'
  return renderExpressionValue(value)
}

function queryConditionSql(value: PlsqlBooleanExpression): string {
  return value.toQuerySQL()
}

function condition(sql: string, querySql = sql): PlsqlBooleanExpression {
  return new PlsqlBooleanExpressionImpl(sql, querySql)
}

/** Typed predicates for PL/SQL control flow. */
export const cond = {
  eq(left: { toSQL(): string }, right: PlsqlExpressionValue): PlsqlBooleanExpression {
    return condition(
      `${left.toSQL()} = ${renderExpressionValue(right)}`,
      `${left.toSQL()} = ${renderQueryExpressionValue(right)}`,
    )
  },
  ne(left: { toSQL(): string }, right: PlsqlExpressionValue): PlsqlBooleanExpression {
    return condition(
      `${left.toSQL()} != ${renderExpressionValue(right)}`,
      `${left.toSQL()} != ${renderQueryExpressionValue(right)}`,
    )
  },
  gt(left: { toSQL(): string }, right: PlsqlExpressionValue): PlsqlBooleanExpression {
    return condition(`${left.toSQL()} > ${renderExpressionValue(right)}`)
  },
  gte(left: { toSQL(): string }, right: PlsqlExpressionValue): PlsqlBooleanExpression {
    return condition(`${left.toSQL()} >= ${renderExpressionValue(right)}`)
  },
  lt(left: { toSQL(): string }, right: PlsqlExpressionValue): PlsqlBooleanExpression {
    return condition(`${left.toSQL()} < ${renderExpressionValue(right)}`)
  },
  lte(left: { toSQL(): string }, right: PlsqlExpressionValue): PlsqlBooleanExpression {
    return condition(`${left.toSQL()} <= ${renderExpressionValue(right)}`)
  },
  isNull(value: { toSQL(): string }): PlsqlBooleanExpression {
    return condition(`${value.toSQL()} IS NULL`)
  },
  isNotNull(value: { toSQL(): string }): PlsqlBooleanExpression {
    return condition(`${value.toSQL()} IS NOT NULL`)
  },
  exists(query: { toSQL(): string }): PlsqlBooleanExpression {
    return condition(`EXISTS (${query.toSQL()})`)
  },
  isJson(
    value: { toSQL(): string },
    options: { strict?: boolean; uniqueKeys?: boolean } = {},
  ): PlsqlBooleanExpression {
    return condition(
      `${value.toSQL()} IS JSON${options.strict ? ' STRICT' : ''}${options.uniqueKeys ? ' WITH UNIQUE KEYS' : ''}`,
    )
  },
  regexpLike(
    value: { toSQL(): string },
    pattern: PlsqlExpressionValue,
    matchParameter?: string,
  ): PlsqlBooleanExpression {
    return condition(
      `REGEXP_LIKE(${value.toSQL()}, ${renderExpressionValue(pattern)}${matchParameter === undefined ? '' : `, ${renderExpressionValue(matchParameter)}`})`,
    )
  },
  not(value: PlsqlBooleanExpression): PlsqlBooleanExpression {
    return condition(`NOT (${value.toSQL()})`, `NOT (${queryConditionSql(value)})`)
  },
  and(values: readonly PlsqlBooleanExpression[]): PlsqlBooleanExpression {
    return condition(
      `(${values.map((value) => value.toSQL()).join(' AND ')})`,
      `(${values.map(queryConditionSql).join(' AND ')})`,
    )
  },
  or(values: readonly PlsqlBooleanExpression[]): PlsqlBooleanExpression {
    return condition(
      `(${values.map((value) => value.toSQL()).join(' OR ')})`,
      `(${values.map(queryConditionSql).join(' OR ')})`,
    )
  },
}

/** Typed value expressions that compose with assignments, returns, and conditions. */
export const plsqlExpr = {
  group<T extends PlsqlType | string>(value: PlsqlValue<T>): PlsqlExpression<T> {
    return new PlsqlExpression(value.type, `(${value.toSQL()})`)
  },
  /** Explicitly treat a compatible expression as the requested PL/SQL type. */
  cast<T extends PlsqlType | string>(value: PlsqlValue): PlsqlExpression<T> {
    return new PlsqlExpression(value.type as T, value.toSQL())
  },
  call<T extends PlsqlType | string>(
    type: T,
    name: string,
    ...args: PlsqlRenderable[]
  ): PlsqlExpression<T> {
    return new PlsqlExpression(type, `${name}(${args.map(renderPlsql).join(', ')})`)
  },
  add<T extends PlsqlType | string>(
    left: PlsqlValue<T>,
    right: PlsqlExpressionValue,
  ): PlsqlExpression<T> {
    return new PlsqlExpression(
      left.type,
      `${renderExpressionValue(left)} + ${renderExpressionValue(right)}`,
    )
  },
  subtract(left: PlsqlExpressionValue, right: PlsqlExpressionValue): PlsqlExpression<'NUMBER'> {
    return new PlsqlExpression(
      'NUMBER',
      `${renderExpressionValue(left)} - ${renderExpressionValue(right)}`,
    )
  },
  multiply(left: PlsqlExpressionValue, right: PlsqlExpressionValue): PlsqlExpression<'NUMBER'> {
    return new PlsqlExpression(
      'NUMBER',
      `${renderExpressionValue(left)} * ${renderExpressionValue(right)}`,
    )
  },
  divide(left: PlsqlExpressionValue, right: PlsqlExpressionValue): PlsqlExpression<'NUMBER'> {
    return new PlsqlExpression(
      'NUMBER',
      `${renderExpressionValue(left)} / ${renderExpressionValue(right)}`,
    )
  },
  concat(...values: PlsqlExpressionValue[]): PlsqlExpression<'VARCHAR2'> {
    return new PlsqlExpression('VARCHAR2', values.map(renderExpressionValue).join(' || '))
  },
  jsonObject<T extends PlsqlType | string = 'CLOB'>(
    values: Record<string, PlsqlExpressionValue>,
    type: T = 'CLOB' as T,
    options: { formatJson?: readonly string[] } = {},
  ): PlsqlExpression<T> {
    const formatJson = new Set(options.formatJson)
    for (const key of formatJson) {
      if (!Object.hasOwn(values, key))
        throw new Error(`plsqlExpr.jsonObject: unknown FORMAT JSON key: ${key}`)
    }
    const entries = Object.entries(values).map(
      ([key, value]) =>
        `${renderExpressionValue(key)} VALUE ${renderExpressionValue(value)}${formatJson.has(key) ? ' FORMAT JSON' : ''}`,
    )
    return new PlsqlExpression(type, `JSON_OBJECT(${entries.join(', ')} RETURNING ${type})`)
  },
  jsonObjectAgg(key: PlsqlExpressionValue, value: PlsqlExpressionValue): PlsqlExpression<'CLOB'> {
    return new PlsqlExpression(
      'CLOB',
      `JSON_OBJECTAGG(KEY ${renderExpressionValue(key)} VALUE ${renderExpressionValue(value)} RETURNING CLOB)`,
    )
  },
  interval(value: PlsqlExpressionValue, unit: string): PlsqlExpression<'INTERVAL DAY TO SECOND'> {
    return new PlsqlExpression(
      'INTERVAL DAY TO SECOND',
      `NUMTODSINTERVAL(${renderExpressionValue(value)}, ${renderExpressionValue(unit)})`,
    )
  },
}

/** @deprecated Use plsqlExpr. */
export const expr = plsqlExpr

export type ParamOptions = {
  length?: number
  default?: string
  nullable?: boolean
}

export type ParamNode = {
  kind: 'param'
  name: string
  type: PlsqlType | string
  odbType?: OdbType
  direction: ParameterDirection
  options: ParamOptions
}

export class Param<T extends PlsqlType | string = PlsqlType | string> implements PlsqlReference<T> {
  private _direction: ParameterDirection
  private options: ParamOptions

  constructor(
    readonly name: string,
    readonly type: T,
    direction: ParameterDirection = 'IN',
    options: ParamOptions = {},
    readonly odbType?: OdbType,
  ) {
    this._direction = direction
    this.options = { ...options }
  }

  in(): this {
    this._direction = 'IN'
    return this
  }

  out(): this {
    this._direction = 'OUT'
    return this
  }

  inOut(): this {
    this._direction = 'IN OUT'
    return this
  }

  toSQL(): string {
    return this.name
  }

  length(n: number): this {
    this.options.length = n
    return this
  }

  default(val: string): this {
    this.options.default = val
    return this
  }

  toNode(): ParamNode {
    return {
      kind: 'param',
      name: this.name,
      type: this.type,
      odbType: this.odbType,
      direction: this._direction,
      options: { ...this.options },
    }
  }
}

export type LocalVarOptions = {
  length?: number
  value?: string
}

export type LocalVarNode = {
  kind: 'localvar'
  name: string
  type: PlsqlType | string
  options: LocalVarOptions
}

export class LocalVar<
  T extends PlsqlType | string = PlsqlType | string,
> implements PlsqlReference<T> {
  private options: LocalVarOptions

  constructor(
    readonly name: string,
    readonly type: T,
    options: LocalVarOptions = {},
  ) {
    this.options = { ...options }
  }

  toSQL(): string {
    return this.name
  }

  initialize(value: PlsqlValue<T> | string | number | boolean | null): this {
    this.options.value = renderExpressionValue(value)
    return this
  }

  field<TField extends PlsqlType | string>(name: string, type: TField): LocalVar<TField> {
    if (!/^[A-Za-z][A-Za-z0-9_$#]*$/.test(name)) {
      throw new Error(`field: invalid record field ${name}.`)
    }
    return new LocalVar(`${this.name}.${name}`, type)
  }

  toNode(): LocalVarNode {
    return {
      kind: 'localvar',
      name: this.name,
      type: this.type,
      options: { ...this.options },
    }
  }
}

// ── Typed LocalVar subclasses (Option B: type-aware handles) ────────────────
//
// These extend LocalVar with PL/SQL expression helpers whose implementation
// lives in the pre-installed `odb_lob` package. Each helper returns a
// PL/SQL expression that can be passed to `body.set(target, expr)`.
//
// Kept alongside LocalVar (rather than in helpers/lob/lob.ts) so
// `ProcedureBody` can dispatch on the type literal without introducing a
// schema→packages import cycle. The `odb_lob.*` strings are duplicated in
// `helpers/lob/lob.ts` — trivial duplication kept intentionally.

export class ClobVar extends LocalVar<'CLOB'> {
  /** `odb_lob.clob_to_base64(<this>)` — returns CLOB. */
  toBase64(): PlsqlExpression<'CLOB'> {
    return new PlsqlExpression('CLOB', `odb_lob.clob_to_base64(${this.name})`)
  }
  /** `odb_lob.clob_to_blob(<this>)` — returns BLOB. */
  toBlob(): PlsqlExpression<'BLOB'> {
    return new PlsqlExpression('BLOB', `odb_lob.clob_to_blob(${this.name})`)
  }
}

export class BlobVar extends LocalVar<'BLOB'> {
  /** `odb_lob.blob_to_base64(<this>)` — returns CLOB. */
  toBase64(): PlsqlExpression<'CLOB'> {
    return new PlsqlExpression('CLOB', `odb_lob.blob_to_base64(${this.name})`)
  }
  /** `odb_lob.blob_to_clob(<this>)` — returns CLOB. */
  toClob(): PlsqlExpression<'CLOB'> {
    return new PlsqlExpression('CLOB', `odb_lob.blob_to_clob(${this.name})`)
  }
}

export class Varchar2Var extends LocalVar<'VARCHAR2'> {
  /** `odb_lob.varchar2_to_base64(<this>)` — returns CLOB. */
  toBase64(): PlsqlExpression<'CLOB'> {
    return new PlsqlExpression('CLOB', `odb_lob.varchar2_to_base64(${this.name})`)
  }
}

export function emitPlsqlType(type: PlsqlType | string, options: { length?: number } = {}): string {
  switch (type as PlsqlType) {
    case 'VARCHAR2':
      return `VARCHAR2(${options.length ?? 32767})`
    case 'PLS_INTEGER':
      return 'PLS_INTEGER'
    case 'NUMBER':
      return 'NUMBER'
    case 'DATE':
      return 'DATE'
    case 'BOOLEAN':
      return 'BOOLEAN'
    case 'SYS_REFCURSOR':
      return 'SYS_REFCURSOR'
    case 'CLOB':
      return 'CLOB'
    case 'BLOB':
      return 'BLOB'
    case 'INTEGER':
      return 'INTEGER'
    case 'BINARY_INTEGER':
      return 'BINARY_INTEGER'
    case 'TIMESTAMP':
      return 'TIMESTAMP'
    default:
      return options.length === undefined ? type : `${type}(${options.length})`
  }
}

/**
 * Emit a PL/SQL type for use in a procedure/function signature (parameters and
 * RETURN types). Oracle does NOT allow length qualifiers in these positions.
 */
export function emitParamType(type: PlsqlType | string): string {
  if ((type as PlsqlType) === 'VARCHAR2') return 'VARCHAR2'
  return emitPlsqlType(type)
}

export function emitParamDef(param: ParamNode): string {
  const parts: string[] = [param.name, param.direction, emitParamType(param.type)]
  if (param.options.default !== undefined) {
    parts.push(`DEFAULT ${param.options.default}`)
  }
  return parts.join(' ')
}

export function emitLocalVarDecl(v: LocalVarNode): string {
  const typePart = emitPlsqlType(v.type, v.options)
  if (v.options.value !== undefined) {
    return `${v.name} ${typePart} := ${v.options.value};`
  }
  return `${v.name} ${typePart};`
}
