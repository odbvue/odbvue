import {
  Column,
  type ColumnNode,
  type ColumnType,
  type ColumnValueForType,
} from '../schema/column.js'
import { toCamelCase, toSnakeCase } from '../model.js'
import { Param } from '../schema/attribute.js'
import { CURSOR_PAGE_DEFAULTS } from '../constants.js'
import { cursorValueSql, type CursorQueryMetadata } from '../pagination.js'
import {
  type ColumnKeyOf,
  type Insertable,
  type Selectable,
  type SelectableColumnValue,
  Table,
  type TableColumn,
  type Updateable,
} from '../schema/table.js'
import {
  BindContext,
  combinePredicates,
  compileNode,
  inlineValue,
  odbExpr,
  predicate,
  renderNode,
  type ComparisonOperator,
  type CompiledQuery,
  type ExpressionBuilder,
  type ExpressionNode,
  type NullOperator,
  type Operator,
} from './ast.js'

type SqlPredicate = { toSQL(): string; toQuerySQL?(): string }

type OrderByClause = {
  column: string
  direction: 'asc' | 'desc'
  metadata?: ColumnNode
}

type JoinClause = {
  keyword: 'JOIN' | 'LEFT JOIN' | 'FULL OUTER JOIN'
  table: string | NamedRef
  on: ExpressionNode
  sourceQuery?: SelectQuery<unknown>
}

type ColumnLike = Column<any, string, any, any, any, any>

type SelectedRow<TTable extends Table<any>, TColumns extends readonly ColumnLike[]> = {
  [TKey in ColumnKeyOf<TTable> as TTable[TKey] extends TColumns[number]
    ? TKey
    : never]: TTable[TKey] extends ColumnLike ? SelectableColumnValue<TTable[TKey]> : never
}

type Simplify<T> = { [TKey in keyof T]: T[TKey] }

type AccumulatedRow<TResult, TSelection, THasSelection extends boolean> = THasSelection extends true
  ? Simplify<TResult & TSelection>
  : TSelection

/** Any object that carries a SQL identifier, such as a Table or a Column. */
export type NamedRef = { readonly name: string }

/** A column/select expression: a raw string or anything that renders to SQL. */
export type SqlExpr = string | { toSQL(): string }

/** Metadata for a computed result field that is not a physical table column. */
export type ResultField<
  TName extends string = string,
  TType extends ColumnType = ColumnType,
  TNullable extends boolean = boolean,
> = {
  readonly name: TName
  readonly type: TType
  readonly nullable: TNullable
}

export function resultField<TName extends string, TType extends ColumnType>(
  name: TName,
  type: TType,
): ResultField<TName, TType, true>
export function resultField<
  TName extends string,
  TType extends ColumnType,
  const TNullable extends boolean,
>(name: TName, type: TType, options: { nullable: TNullable }): ResultField<TName, TType, TNullable>
export function resultField(
  name: string,
  type: ColumnType,
  options?: { nullable: boolean },
): ResultField {
  resultFieldSqlName(name)
  return { name, type, nullable: options?.nullable ?? true }
}

function resultFieldSqlName(name: string): string {
  const sqlName = toSnakeCase(name)
  if (!/^[a-z][a-zA-Z0-9]*$/.test(name) || sqlName.length > 128 || toCamelCase(sqlName) !== name) {
    throw new Error('Result field names must be camelCase Oracle identifiers.')
  }
  return sqlName
}

/** Resolve the identifier name from a raw string or a named reference. */
function refName(ref: string | NamedRef): string {
  return typeof ref === 'string' ? ref : ref.name
}

/** Render a column/select expression to its SQL text. */
function exprSql(expr: SqlExpr): string {
  return typeof expr === 'string' ? expr : expr.toSQL()
}

function cursorColumnSql(expression: string, name: string, type: ColumnType): string {
  const alias = toCamelCase(name.slice(name.lastIndexOf('.') + 1))
  return `${expression} AS "${type === 'json' ? '{}' : ''}${alias}"`
}

function isSqlExpression(value: unknown): value is { toSQL(): string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'toSQL' in value &&
    typeof value.toSQL === 'function'
  )
}

/** Build a predicate node from a builder callback or a column/op/value triple. */
function toPredicate(
  column: string | Column<any, string> | SqlPredicate | ((eb: ExpressionBuilder) => ExpressionNode),
  op?: Operator,
  value?: unknown,
): ExpressionNode {
  if (typeof column === 'function') return column(odbExpr)
  if (op === undefined && isSqlExpression(column)) {
    const condition = column as SqlPredicate
    return { kind: 'raw', sql: condition.toQuerySQL?.() ?? condition.toSQL() }
  }
  return predicate(column as string | Column<any, string>, op as Operator, value)
}

export class SelectQueryBuilder<
  TTable extends Table<any> = Table<any>,
  TResult = Selectable<TTable>,
  THasSelection extends boolean = false,
> {
  private readonly _resultType?: TResult
  private readonly _hasSelectionType?: THasSelection
  private _columns: string[] = []
  private _cursorColumns: string[] = []
  private _selectedColumns: ColumnNode[] | undefined = []
  private _where: ExpressionNode[] = []
  private _joins: JoinClause[] = []
  private _orderBy: OrderByClause[] = []
  private _limit?: number | { toSQL(): string }
  private _forUpdate = false
  private _nowait = false
  private _skipLocked = false
  private _into?: string
  private _schema?: string
  private _pagination?: CursorQueryMetadata

  constructor(
    private readonly _table: string | NamedRef,
    private readonly _sourceQuery?: SelectQuery<unknown>,
  ) {}

  /** Qualify a table reference with the given schema (no-op for raw strings). */
  resolveSchema(schema: string): this {
    this._schema = schema
    return this
  }

  private fromSQL(ctx: BindContext | undefined, schema: string | undefined): string {
    if (this._sourceQuery) {
      const sourceSql = this._sourceQuery.renderSQL(this._sourceQuery.projectionSQL(), ctx, schema)
      return `(${sourceSql}) ${refName(this._table)}`
    }
    if (typeof this._table === 'string') return this._table
    if (this._table instanceof Table) return this._table.queryName(schema)
    return schema ? `${schema}.${this._table.name}` : this._table.name
  }

  join<TJoin extends Table<any>>(
    table: TJoin,
    on: (eb: ExpressionBuilder) => ExpressionNode,
  ): SelectQueryBuilder<TTable | TJoin, TResult, THasSelection>
  join<TJoin extends Table<any>>(
    table: TJoin,
    on: SqlPredicate,
  ): SelectQueryBuilder<TTable | TJoin, TResult, THasSelection>
  join(table: string | NamedRef, on: (eb: ExpressionBuilder) => ExpressionNode): this
  join(
    table: string | NamedRef | Table<any>,
    on: ((eb: ExpressionBuilder) => ExpressionNode) | SqlPredicate,
  ): SelectQueryBuilder<any, TResult, THasSelection> {
    this.addJoin('JOIN', table, on)
    return this
  }

  leftJoin<TJoin extends Table<any>>(
    table: TJoin,
    on: ((eb: ExpressionBuilder) => ExpressionNode) | SqlPredicate,
  ): SelectQueryBuilder<TTable | TJoin, TResult, THasSelection> {
    this.addJoin('LEFT JOIN', table, on)
    return this as SelectQueryBuilder<TTable | TJoin, TResult, THasSelection>
  }

  fullJoin<TJoin extends Table<any>>(
    table: TJoin,
    on: ((eb: ExpressionBuilder) => ExpressionNode) | SqlPredicate,
  ): SelectQueryBuilder<TTable | TJoin, TResult, THasSelection> {
    this.addJoin('FULL OUTER JOIN', table, on)
    return this as SelectQueryBuilder<TTable | TJoin, TResult, THasSelection>
  }

  fullJoinSubquery<TJoin extends Table<any>>(
    alias: TJoin,
    query: SelectQuery<unknown>,
    on: ((eb: ExpressionBuilder) => ExpressionNode) | SqlPredicate,
  ): SelectQueryBuilder<TTable | TJoin, TResult, THasSelection> {
    this.addJoin('FULL OUTER JOIN', alias, on)
    this._joins[this._joins.length - 1]!.sourceQuery = query
    return this as SelectQueryBuilder<TTable | TJoin, TResult, THasSelection>
  }

  private addJoin(
    keyword: JoinClause['keyword'],
    table: string | NamedRef,
    on: ((eb: ExpressionBuilder) => ExpressionNode) | SqlPredicate,
  ): void {
    this._joins.push({
      keyword,
      table,
      on:
        typeof on === 'function'
          ? on(odbExpr)
          : { kind: 'raw', sql: on.toQuerySQL?.() ?? on.toSQL() },
    })
  }

  private joinedTableName(table: string | NamedRef, schema: string | undefined): string {
    if (typeof table === 'string') return table
    if (table instanceof Table) return table.queryName(schema)
    return schema ? `${schema}.${table.name}` : table.name
  }

  select<TColumn extends TableColumn<TTable>>(
    column: TColumn,
  ): SelectQueryBuilder<
    TTable,
    AccumulatedRow<TResult, SelectedRow<TTable, [TColumn]>, THasSelection>,
    true
  >
  select<TColumns extends readonly TableColumn<TTable>[]>(
    columns: [...TColumns],
  ): SelectQueryBuilder<
    TTable,
    AccumulatedRow<TResult, SelectedRow<TTable, TColumns>, THasSelection>,
    true
  >
  select<TExpression extends SqlExpr>(
    columns: TExpression extends ColumnLike ? never : TExpression,
  ): SelectQueryBuilder<TTable, unknown, true>
  select<TExpressions extends readonly SqlExpr[]>(
    columns: TExpressions[number] extends ColumnLike ? never : [...TExpressions],
  ): SelectQueryBuilder<TTable, unknown, true>
  select(columns: SqlExpr | SqlExpr[]): SelectQueryBuilder<TTable, unknown, true> {
    const cols = Array.isArray(columns) ? columns : [columns]
    this._columns.push(...cols.map(exprSql))
    this._cursorColumns.push(
      ...cols.map((column) =>
        column instanceof Column
          ? cursorColumnSql(column.toSQL(), column.name, column.type)
          : exprSql(column),
      ),
    )
    if (this._selectedColumns) {
      if (cols.every((column) => column instanceof Column)) {
        this._selectedColumns.push(...cols.map((column) => (column as ColumnLike).toNode()))
      } else {
        this._selectedColumns = undefined
      }
    }
    return this as SelectQueryBuilder<TTable, unknown, true>
  }

  /** Select an expression under a typed column or computed result field's name. */
  selectAs<TColumn extends TableColumn<TTable>>(
    expression: SqlExpr,
    column: TColumn,
  ): SelectQueryBuilder<
    TTable,
    AccumulatedRow<TResult, SelectedRow<TTable, [TColumn]>, THasSelection>,
    true
  >
  selectAs<TName extends string, TType extends ColumnType, TNullable extends boolean>(
    expression: SqlExpr,
    field: ResultField<TName, TType, TNullable>,
  ): SelectQueryBuilder<
    TTable,
    AccumulatedRow<
      TResult,
      Record<
        TName,
        TNullable extends true ? ColumnValueForType<TType> | null : ColumnValueForType<TType>
      >,
      THasSelection
    >,
    true
  >
  selectAs(
    expression: SqlExpr,
    column: ColumnLike | ResultField,
  ): SelectQueryBuilder<TTable, unknown, true> {
    const node: ColumnNode =
      column instanceof Column
        ? column.toNode()
        : {
            kind: 'column',
            name: resultFieldSqlName(column.name),
            type: column.type,
            options: { nullable: column.nullable },
          }
    const name = node.name.slice(node.name.lastIndexOf('.') + 1)
    const alias = column instanceof Column ? name : `"${name.toUpperCase()}"`
    this._columns.push(`${exprSql(expression)} AS ${alias}`)
    this._cursorColumns.push(cursorColumnSql(exprSql(expression), name, node.type))
    this._selectedColumns?.push({ ...node, name })
    return this as SelectQueryBuilder<TTable, unknown, true>
  }

  /** Selected typed columns, when the row shape can be inferred without parsing SQL. */
  selectedColumns(): ColumnNode[] | undefined {
    if (!this._columns.length && this._table instanceof Table && !this._joins.length) {
      return this._table.toNode().columns
    }
    return this._selectedColumns?.map((column) => ({
      ...column,
      options: { ...column.options },
    }))
  }

  where(build: (eb: ExpressionBuilder) => ExpressionNode): this
  where(condition: SqlPredicate): this
  where<TColumn extends TableColumn<TTable>>(
    column: TColumn,
    op: ComparisonOperator,
    value: TColumn extends Column<infer TValue, string> ? TValue : never,
  ): this
  where<TColumn extends TableColumn<TTable>>(
    column: TColumn,
    op: NullOperator,
    value?: undefined,
  ): this
  where(column: string, op: ComparisonOperator, value: unknown): this
  where(column: string, op: NullOperator): this
  where(
    column:
      | string
      | Column<any, string>
      | SqlPredicate
      | ((eb: ExpressionBuilder) => ExpressionNode),
    op?: Operator,
    value?: unknown,
  ): this {
    this._where.push(toPredicate(column, op, value))
    return this
  }

  orderBy(column: TableColumn<TTable>, direction?: 'asc' | 'desc'): this
  orderBy(column: string, direction?: 'asc' | 'desc'): this
  orderBy<TExpression extends SqlExpr>(
    expression: TExpression extends ColumnLike ? never : TExpression,
    direction?: 'asc' | 'desc',
  ): this
  orderBy(column: SqlExpr, direction: 'asc' | 'desc' = 'asc'): this {
    if (this._pagination) throw new Error('Declare ordering before paginate().')
    this._orderBy.push({
      column: exprSql(column),
      direction,
      metadata: column instanceof Column ? column.toNode() : undefined,
    })
    return this
  }

  /** Keyset pagination derived from typed ordering, ending in a unique non-null tie-breaker. */
  paginate(params: { cursor: Param<'CLOB'>; limit: Param<'NUMBER'> | Param<'PLS_INTEGER'> }): this {
    if (
      this._pagination ||
      this._limit !== undefined ||
      this._joins.length ||
      !(this._table instanceof Table)
    ) {
      throw new Error(
        'paginate() requires a single-table query without an existing limit or pagination.',
      )
    }
    if (params.cursor.toNode().odbType !== 'json')
      throw new Error('Pagination cursor must use odbType.json().')
    if (!this._orderBy.length && this._table instanceof Table) {
      const primaryKeys = this._table.toNode().columns.filter((column) => column.options.primaryKey)
      if (primaryKeys.length === 1) {
        const key = primaryKeys[0]!
        this._orderBy.push({ column: key.name, direction: 'asc', metadata: key })
      }
    }
    const selected = this.selectedColumns()
    const last = this._orderBy.at(-1)?.metadata
    const primaryKeys = this._table.toNode().columns.filter((column) => column.options.primaryKey)
    const uniqueOrder =
      last?.options.unique ||
      (last?.options.primaryKey &&
        primaryKeys.every((key) => this._orderBy.some((item) => item.column === key.name)))
    if (!last || last.options.nullable !== false || !uniqueOrder) {
      throw new Error('Pagination ordering must end in a unique non-null typed column.')
    }
    const order = this._orderBy.map((item) => {
      const column = item.metadata
      if (
        !column ||
        column.options.nullable !== false ||
        !['guid', 'string', 'number', 'timestamp', 'date', 'boolean'].includes(column.type) ||
        !selected?.some((value) => value.name === column.name && value.type === column.type) ||
        (this._columns.length > 0 && !this._columns.includes(column.name)) ||
        (column.type === 'string' && (column.options.length ?? 4000) > 1000)
      )
        throw new Error(
          'Pagination requires selected, non-null typed ordering columns; string keys must be at most 1000 characters.',
        )
      return {
        name: column.name,
        type: column.type,
        direction: item.direction,
        length: column.options.length,
      }
    })
    if (new Set(order.map((column) => column.name)).size !== order.length) {
      throw new Error('Pagination ordering cannot repeat a column.')
    }
    const cursor = params.cursor.toSQL()
    const terms = order.map((column, index) =>
      [
        ...order
          .slice(0, index)
          .map(
            (previous, previousIndex) =>
              `${previous.name} = ${cursorValueSql(cursor, previousIndex, previous)}`,
          ),
        `${column.name} ${column.direction === 'asc' ? '>' : '<'} ${cursorValueSql(cursor, index, column)}`,
      ]
        .map((term) => `(${term})`)
        .join(' AND '),
    )
    this._where.push({
      kind: 'raw',
      sql: `(${cursor} IS NULL OR (${terms.map((term) => `(${term})`).join(' OR ')}))`,
    })
    this._limit = {
      toSQL: () => `NVL(${params.limit.toSQL()}, ${CURSOR_PAGE_DEFAULTS.defaultLimit}) + 1`,
    }
    this._pagination = { cursor: params.cursor.name, limit: params.limit.name, order }
    return this
  }

  cursorPagination(): CursorQueryMetadata | undefined {
    return this._pagination ? structuredClone(this._pagination) : undefined
  }

  /** Limit rows by a literal count or a PL/SQL expression such as a procedure parameter. */
  limit(n: number | { toSQL(): string }): this {
    if (this._pagination) throw new Error('paginate() owns the query limit.')
    this._limit = n
    return this
  }

  private limitSql(): string {
    return typeof this._limit === 'number' ? String(this._limit) : exprSql(this._limit!)
  }

  /** Lock the selected rows for update, optionally without waiting on other workers. */
  forUpdate(options: { nowait?: boolean; skipLocked?: boolean } = {}): this {
    if (options.nowait && options.skipLocked) {
      throw new Error('forUpdate: nowait and skipLocked cannot both be enabled.')
    }
    this._forUpdate = true
    this._nowait = options.nowait === true
    this._skipLocked = options.skipLocked === true
    return this
  }

  /** Assign selected values into one or more PL/SQL variables or parameters. */
  into(...targets: (string | NamedRef)[]): this {
    this._into = targets.map(refName).join(', ')
    return this
  }

  compile(inheritedSchema?: string): CompiledQuery {
    const ctx = new BindContext()
    return {
      sql: this.renderSQL(this.projectionSQL(), ctx, inheritedSchema),
      bindings: ctx.bindings,
    }
  }

  toSQL(inheritedSchema?: string): string {
    return this.renderSQL(this.projectionSQL(), undefined, inheritedSchema)
  }

  private projectionSQL(): string {
    return this._columns.length > 0 ? this._columns.join(', ') : '*'
  }

  /** Render camelCase cursor aliases, marking JSON columns with the ORDS `{}` prefix. */
  toCursorSQL(): string {
    const columns =
      this._cursorColumns.length > 0
        ? this._cursorColumns
        : this._table instanceof Table && !this._joins.length
          ? this._table
              .toNode()
              .columns.map((column) => cursorColumnSql(column.name, column.name, column.type))
          : ['*']
    return this.renderSQL(columns.join(', '))
  }

  private renderSQL(cols: string, ctx?: BindContext, inheritedSchema?: string): string {
    const schema = this._schema ?? inheritedSchema
    const render = (node: ExpressionNode) => (ctx ? compileNode(node, ctx) : renderNode(node))
    let sql = `SELECT ${cols}`
    if (this._into) sql += ` INTO ${this._into}`
    sql += ` FROM ${this.fromSQL(ctx, schema)}`
    for (const join of this._joins) {
      const source = join.sourceQuery
        ? `(${join.sourceQuery.renderSQL(join.sourceQuery.projectionSQL(), ctx, schema)}) ${refName(join.table)}`
        : this.joinedTableName(join.table, schema)
      sql += ` ${join.keyword} ${source} ON ${render(join.on)}`
    }
    const whereNode = combinePredicates(this._where)
    if (whereNode) sql += ` WHERE ${render(whereNode)}`
    if (this._orderBy.length > 0) {
      const parts = this._orderBy.map((o) => `${o.column} ${o.direction.toUpperCase()}`)
      sql += ` ORDER BY ${parts.join(', ')}`
    }
    if (this._limit !== undefined) sql += ` FETCH FIRST ${this.limitSql()} ROWS ONLY`
    if (this._forUpdate) {
      sql += this._skipLocked
        ? ' FOR UPDATE SKIP LOCKED'
        : this._nowait
          ? ' FOR UPDATE NOWAIT'
          : ' FOR UPDATE'
    }
    return sql
  }
}

export type SelectQuery<TResult> = SelectQueryBuilder<any, TResult, true>

export class InsertQueryBuilder<TTable extends Table<any> = Table<any>> {
  private _values: Record<string, unknown> = {}
  private _valuesSet = false
  private _select?: {
    columns: string[]
    query: SelectQuery<unknown>
  }
  private _schema?: string
  private _serialDml = false

  constructor(private readonly _table: string | NamedRef) {}

  resolveSchema(schema: string): this {
    this._schema = schema
    return this
  }

  private tableName(): string {
    if (typeof this._table === 'string') return this._table
    return this._schema ? `${this._schema}.${this._table.name}` : this._table.name
  }

  private columnName(key: string): string {
    return this._table instanceof Object && 'columnNameForKey' in this._table
      ? (this._table as Table<any>).columnNameForKey(key)
      : key
  }

  values(row: Insertable<TTable>): this {
    if (this._select) throw new Error('insertInto: cannot combine values and fromSelect.')
    this._values = { ...row }
    this._valuesSet = true
    return this
  }

  /** Insert the rows produced by a SELECT, in the order of the target columns. */
  fromSelect(
    columns: readonly (keyof Insertable<TTable> & string)[],
    query: SelectQuery<unknown>,
  ): this {
    if (this._valuesSet) {
      throw new Error('insertInto: cannot combine values and fromSelect.')
    }
    if (columns.length === 0 || new Set(columns).size !== columns.length) {
      throw new Error('insertInto: fromSelect requires distinct target columns.')
    }
    this._select = { columns: [...columns], query }
    return this
  }

  /** Request serial, conventional-path DML even in a parallel-DML session. */
  serialDml(): this {
    this._serialDml = true
    return this
  }

  compile(): CompiledQuery {
    if (this._select) {
      const { sql, bindings } = this._select.query.compile(this._schema)
      const columns = this._select.columns.map((column) => this.columnName(column)).join(', ')
      return {
        sql: `INSERT${this._serialDml ? ' /*+ DISABLE_PARALLEL_DML NOAPPEND */' : ''} INTO ${this.tableName()} (${columns}) ${sql}`,
        bindings,
      }
    }
    const keys = Object.keys(this._values)
    const bindings: Record<string, unknown> = {}

    const cols = keys.map((key) => this.columnName(key)).join(', ')
    const vals = keys
      .map((key) => {
        const value = this._values[key]
        if (isSqlExpression(value)) return value.toSQL()
        bindings[key] = value
        return `:${key}`
      })
      .join(', ')

    return {
      sql: `INSERT${this._serialDml ? ' /*+ DISABLE_PARALLEL_DML NOAPPEND */' : ''} INTO ${this.tableName()} (${cols}) VALUES (${vals})`,
      bindings,
    }
  }

  toSQL(): string {
    if (this._select) {
      const columns = this._select.columns.map((column) => this.columnName(column)).join(', ')
      return `INSERT${this._serialDml ? ' /*+ DISABLE_PARALLEL_DML NOAPPEND */' : ''} INTO ${this.tableName()} (${columns}) ${this._select.query.toSQL(this._schema)}`
    }
    const keys = Object.keys(this._values)
    const cols = keys.map((key) => this.columnName(key)).join(', ')
    const vals = keys.map((k) => inlineValue(this._values[k])).join(', ')
    return `INSERT${this._serialDml ? ' /*+ DISABLE_PARALLEL_DML NOAPPEND */' : ''} INTO ${this.tableName()} (${cols}) VALUES (${vals})`
  }
}

export class UpdateQueryBuilder<TTable extends Table<any> = Table<any>> {
  private _set: Record<string, unknown> = {}
  private _where: ExpressionNode[] = []
  private _schema?: string
  private _serialDml = false

  constructor(private readonly _table: string | NamedRef) {}

  resolveSchema(schema: string): this {
    this._schema = schema
    return this
  }

  private tableName(): string {
    if (typeof this._table === 'string') return this._table
    if (this._table instanceof Table) return this._table.queryName(this._schema)
    return this._schema ? `${this._schema}.${this._table.name}` : this._table.name
  }

  private columnName(key: string): string {
    return this._table instanceof Object && 'columnNameForKey' in this._table
      ? (this._table as Table<any>).columnNameForKey(key)
      : key
  }

  set(values: Updateable<TTable>): this {
    this._set = { ...values }
    return this
  }

  /** Request serial DML even in a parallel-DML session. */
  serialDml(): this {
    this._serialDml = true
    return this
  }

  where(build: (eb: ExpressionBuilder) => ExpressionNode): this
  where(condition: SqlPredicate): this
  where<TColumn extends TableColumn<TTable>>(
    column: TColumn,
    op: ComparisonOperator,
    value: TColumn extends Column<infer TValue, string> ? TValue : never,
  ): this
  where<TColumn extends TableColumn<TTable>>(
    column: TColumn,
    op: NullOperator,
    value?: undefined,
  ): this
  where(column: string, op: ComparisonOperator, value: unknown): this
  where(column: string, op: NullOperator): this
  where(
    column:
      | string
      | Column<any, string>
      | SqlPredicate
      | ((eb: ExpressionBuilder) => ExpressionNode),
    op?: Operator,
    value?: unknown,
  ): this {
    this._where.push(toPredicate(column, op, value))
    return this
  }

  compile(): CompiledQuery {
    const bindings: Record<string, unknown> = {}

    const setClauses = Object.keys(this._set).map((k) => {
      const value = this._set[k]
      if (isSqlExpression(value)) return `${this.columnName(k)} = ${value.toSQL()}`
      const key = `s_${k}`
      bindings[key] = value
      return `${this.columnName(k)} = :${key}`
    })

    let sql = `UPDATE${this._serialDml ? ' /*+ DISABLE_PARALLEL_DML NO_PARALLEL */' : ''} ${this.tableName()} SET ${setClauses.join(', ')}`

    const whereNode = combinePredicates(this._where)
    if (whereNode) {
      const ctx = new BindContext('w')
      sql += ` WHERE ${compileNode(whereNode, ctx)}`
      Object.assign(bindings, ctx.bindings)
    }

    return { sql, bindings }
  }

  toSQL(): string {
    const setClauses = Object.keys(this._set).map(
      (k) => `${this.columnName(k)} = ${inlineValue(this._set[k])}`,
    )
    let sql = `UPDATE${this._serialDml ? ' /*+ DISABLE_PARALLEL_DML NO_PARALLEL */' : ''} ${this.tableName()} SET ${setClauses.join(', ')}`
    const whereNode = combinePredicates(this._where)
    if (whereNode) sql += ` WHERE ${renderNode(whereNode)}`
    return sql
  }
}

export class DeleteQueryBuilder<TTable extends Table<any> = Table<any>> {
  private _where: ExpressionNode[] = []
  private _schema?: string

  constructor(private readonly _table: string | NamedRef) {}

  resolveSchema(schema: string): this {
    this._schema = schema
    return this
  }

  private tableName(): string {
    if (typeof this._table === 'string') return this._table
    return this._schema ? `${this._schema}.${this._table.name}` : this._table.name
  }

  where(build: (eb: ExpressionBuilder) => ExpressionNode): this
  where(condition: SqlPredicate): this
  where<TColumn extends TableColumn<TTable>>(
    column: TColumn,
    op: ComparisonOperator,
    value: TColumn extends Column<infer TValue, string> ? TValue : never,
  ): this
  where<TColumn extends TableColumn<TTable>>(
    column: TColumn,
    op: NullOperator,
    value?: undefined,
  ): this
  where(column: string, op: ComparisonOperator, value: unknown): this
  where(column: string, op: NullOperator): this
  where(
    column:
      | string
      | Column<any, string>
      | SqlPredicate
      | ((eb: ExpressionBuilder) => ExpressionNode),
    op?: Operator,
    value?: unknown,
  ): this {
    this._where.push(toPredicate(column, op, value))
    return this
  }

  compile(): CompiledQuery {
    const bindings: Record<string, unknown> = {}
    let sql = `DELETE FROM ${this.tableName()}`

    const whereNode = combinePredicates(this._where)
    if (whereNode) {
      const ctx = new BindContext('w')
      sql += ` WHERE ${compileNode(whereNode, ctx)}`
      Object.assign(bindings, ctx.bindings)
    }

    return { sql, bindings }
  }

  toSQL(): string {
    let sql = `DELETE FROM ${this.tableName()}`
    const whereNode = combinePredicates(this._where)
    if (whereNode) sql += ` WHERE ${renderNode(whereNode)}`
    return sql
  }
}

type MergeReference = NamedRef & ExpressionNode & { toSQL(): string }

type MergeSource<TValues extends Record<string, unknown>> = {
  [TKey in keyof TValues]: MergeReference
}

type MergeTarget<TTable extends Table<any> | string | NamedRef> =
  TTable extends Table<any> ? TTable : { ref(name: string): MergeReference }

function mergeReference(name: string): MergeReference {
  return { kind: 'column', name, toSQL: () => name }
}

/** Oracle `MERGE` statement builder with a single-row `SELECT ... FROM dual` source. */
export class MergeQueryBuilder<
  TTable extends Table<any> | string | NamedRef = Table<any> | string | NamedRef,
  TSource extends Record<string, unknown> = Record<string, never>,
> {
  private _source?: Record<string, unknown>
  private _sourceAlias?: string
  private _on?: ExpressionNode
  private _matched?: Record<string, unknown>
  private _notMatched?: Record<string, unknown>
  private _schema?: string

  constructor(
    private readonly _table: TTable,
    private readonly _targetAlias?: string,
  ) {}

  resolveSchema(schema: string): this {
    this._schema = schema
    return this
  }

  private tableName(): string {
    if (typeof this._table === 'string') return this._table
    if (this._table instanceof Table) return this._table.queryName(this._schema)
    return this._schema ? `${this._schema}.${this._table.name}` : this._table.name
  }

  private columnName(key: string): string {
    return this._table instanceof Table ? this._table.columnNameForKey(key) : key
  }

  private targetAlias(): string {
    if (this._targetAlias) return this._targetAlias
    if (this._table instanceof Table && 'alias' in this._table) {
      return (this._table as Table<any> & { alias: string }).alias
    }
    return 'target'
  }

  private targetSql(): string {
    const table = this.tableName()
    return this._table instanceof Table && 'alias' in this._table
      ? table
      : `${table} ${this.targetAlias()}`
  }

  /** Define the single-row merge source and its SQL alias. */
  using<TValues extends Record<string, unknown>>(
    values: TValues,
    alias = 'source',
  ): MergeQueryBuilder<TTable, TValues> {
    this._source = { ...values }
    this._sourceAlias = alias
    return this as unknown as MergeQueryBuilder<TTable, TValues>
  }

  /** Reference a named field from the `using()` source. */
  sourceRef<TKey extends keyof TSource & string>(key: TKey): MergeReference {
    if (!this._sourceAlias) throw new Error('merge.sourceRef(): call using() first.')
    return mergeReference(`${this._sourceAlias}.${key}`)
  }

  /** Define the target/source matching predicate. */
  on(
    build: (
      target: MergeTarget<TTable>,
      source: MergeSource<TSource>,
      expression: ExpressionBuilder,
    ) => ExpressionNode | SqlPredicate,
  ): this {
    if (!this._sourceAlias) throw new Error('merge.on(): call using() first.')
    const source = Object.fromEntries(
      Object.keys(this._source ?? {}).map((key) => [key, this.sourceRef(key)]),
    ) as MergeSource<TSource>
    const target = (
      this._table instanceof Table
        ? this._table
        : { ref: (name: string) => mergeReference(`${this.targetAlias()}.${name}`) }
    ) as MergeTarget<TTable>
    const condition = build(target, source, odbExpr)
    this._on = isSqlExpression(condition)
      ? { kind: 'raw', sql: (condition as SqlPredicate).toQuerySQL?.() ?? condition.toSQL() }
      : condition
    return this
  }

  /** Set target fields when a matching source row exists. */
  whenMatched(
    values: TTable extends Table<any> ? Updateable<TTable> : Record<string, unknown>,
  ): this {
    this._matched = { ...values }
    return this
  }

  /** Insert a target row when no matching source row exists. */
  whenNotMatched(
    values: TTable extends Table<any> ? Insertable<TTable> : Record<string, unknown>,
  ): this {
    this._notMatched = { ...values }
    return this
  }

  private validate(): void {
    if (!this._source || !this._sourceAlias) throw new Error('merge: a source is required.')
    if (!this._on) throw new Error('merge: an ON predicate is required.')
    if (!this._matched && !this._notMatched) {
      throw new Error('merge: define whenMatched() or whenNotMatched().')
    }
  }

  private sourceSql(render: (value: unknown, key: string) => string): string {
    return Object.entries(this._source ?? {})
      .map(([key, value]) => `${render(value, key)} AS ${key}`)
      .join(', ')
  }

  private updateSql(render: (value: unknown, key: string) => string): string | undefined {
    if (!this._matched) return undefined
    return Object.entries(this._matched)
      .map(
        ([key, value]) => `${this.targetAlias()}.${this.columnName(key)} = ${render(value, key)}`,
      )
      .join(', ')
  }

  private insertSql(render: (value: unknown, key: string) => string): string | undefined {
    if (!this._notMatched) return undefined
    const keys = Object.keys(this._notMatched)
    const columns = keys.map((key) => this.columnName(key)).join(', ')
    const values = keys.map((key) => render(this._notMatched![key], key)).join(', ')
    return `(${columns}) VALUES (${values})`
  }

  compile(): CompiledQuery {
    this.validate()
    const bindings: Record<string, unknown> = {}
    const source = this.sourceSql((value, key) => {
      if (isSqlExpression(value)) return value.toSQL()
      const binding = `source_${key}`
      bindings[binding] = value
      return `:${binding}`
    })
    const renderWrite = (prefix: string) => (value: unknown, key: string) => {
      if (isSqlExpression(value)) return value.toSQL()
      const binding = `${prefix}_${key}`
      bindings[binding] = value
      return `:${binding}`
    }
    const context = new BindContext('m')
    const clauses = [
      `MERGE INTO ${this.targetSql()}`,
      `USING (SELECT ${source} FROM dual) ${this._sourceAlias}`,
      `ON (${compileNode(this._on!, context)})`,
    ]
    const update = this.updateSql(renderWrite('update'))
    if (update) clauses.push(`WHEN MATCHED THEN UPDATE SET ${update}`)
    const insert = this.insertSql(renderWrite('insert'))
    if (insert) clauses.push(`WHEN NOT MATCHED THEN INSERT ${insert}`)
    Object.assign(bindings, context.bindings)
    return { sql: clauses.join(' '), bindings }
  }

  toSQL(): string {
    this.validate()
    const source = this.sourceSql((value) => inlineValue(value))
    const clauses = [
      `MERGE INTO ${this.targetSql()}`,
      `USING (SELECT ${source} FROM dual) ${this._sourceAlias}`,
      `ON (${renderNode(this._on!)})`,
    ]
    const update = this.updateSql((value) => inlineValue(value))
    if (update) clauses.push(`WHEN MATCHED THEN UPDATE SET ${update}`)
    const insert = this.insertSql((value) => inlineValue(value))
    if (insert) clauses.push(`WHEN NOT MATCHED THEN INSERT ${insert}`)
    return clauses.join(' ')
  }
}

export class OdbQuery {
  selectFrom<TTable extends Table<any>>(table: TTable): SelectQueryBuilder<TTable>
  selectFrom(table: string | NamedRef): SelectQueryBuilder
  selectFrom(table: string | NamedRef | Table<any>): SelectQueryBuilder<any> {
    return new SelectQueryBuilder(table as string | NamedRef)
  }

  /** Use a typed row descriptor as the alias and column metadata for an inline query. */
  selectFromSubquery<TTable extends Table<any>>(
    row: TTable,
    query: SelectQuery<unknown>,
  ): SelectQueryBuilder<TTable> {
    return new SelectQueryBuilder(row, query)
  }

  insertInto<TTable extends Table<any>>(table: TTable): InsertQueryBuilder<TTable>
  insertInto(table: string | NamedRef): InsertQueryBuilder
  insertInto(table: string | NamedRef | Table<any>): InsertQueryBuilder<any> {
    return new InsertQueryBuilder(table as string | NamedRef)
  }

  updateTable<TTable extends Table<any>>(table: TTable): UpdateQueryBuilder<TTable>
  updateTable(table: string | NamedRef): UpdateQueryBuilder
  updateTable(table: string | NamedRef | Table<any>): UpdateQueryBuilder<any> {
    return new UpdateQueryBuilder(table as string | NamedRef)
  }

  deleteFrom<TTable extends Table<any>>(table: TTable): DeleteQueryBuilder<TTable>
  deleteFrom(table: string | NamedRef): DeleteQueryBuilder
  deleteFrom(table: string | NamedRef | Table<any>): DeleteQueryBuilder<any> {
    return new DeleteQueryBuilder(table as string | NamedRef)
  }

  mergeInto<TTable extends Table<any>>(
    table: TTable,
    targetAlias?: string,
  ): MergeQueryBuilder<TTable>
  mergeInto(table: string | NamedRef, targetAlias?: string): MergeQueryBuilder<string | NamedRef>
  mergeInto(table: string | NamedRef | Table<any>, targetAlias?: string): MergeQueryBuilder<any> {
    return new MergeQueryBuilder(table as string | NamedRef, targetAlias)
  }
}

export function odbQuery(): OdbQuery {
  return new OdbQuery()
}
