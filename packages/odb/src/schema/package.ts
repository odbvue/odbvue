import {
  BlobVar,
  ClobVar,
  type PlsqlBooleanExpression,
  LocalVar,
  Param,
  PlsqlExpression,
  Varchar2Var,
  type LocalVarNode,
  type ParamNode,
  type PlsqlReference,
  type PlsqlRenderable,
  type PlsqlType,
  type PlsqlValue,
  type PlsqlExpressionValue,
  PlsqlStatement,
  emitLocalVarDecl,
  emitParamDef,
  emitParamType,
  emitPlsqlType,
  renderPlsql,
} from './attribute.js'
import {
  OrdsEndpoint,
  validateServiceAuthorization,
  type ServiceAuthorization,
  type OrdsHttpMethod,
  type OrdsParamType,
  type OrdsResultColumnNode,
} from '../ords.js'
import { odbTypeFromPlsql, oracleParameterName, ordsTypeFromPlsql, type OdbType } from '../model.js'
import { Column, type ColumnNode } from './column.js'
import { odbQuery } from '../query/index.js'
import type { Insertable, Table } from './table.js'
import type { CursorPageOptions, CursorQueryMetadata } from '../pagination.js'
import {
  ODB_ERROR_CODE_PATTERN,
  ODB_ERROR_NUMBER,
  ODB_ERROR_STATUS,
  odbErrorEnvelope,
  validateHttpError,
  type OdbErrorKind,
  type OdbValidationErrorDetail,
} from './errors.js'

// ── Query builder integration ─────────────────────────────────────────────────

/** Any query builder that can emit SQL and optionally expose a typed selected row. */
export type AnyQueryBuilder = {
  toSQL(): string
  toCursorSQL?(): string
  selectedColumns?(): ColumnNode[] | undefined
  cursorPagination?(): CursorQueryMetadata | undefined
}

export type DynamicSqlBinding =
  | { direction: 'IN'; value: PlsqlRenderable }
  | { direction: 'OUT' | 'IN OUT'; value: PlsqlReference }

export type OdbTypeDescriptor<TType extends PlsqlType | string> = {
  type: TType
  length?: number
  /** Logical ODB type when it is richer than the PL/SQL type (e.g. `json` stored as CLOB). */
  odbType?: OdbType
  /** Parameter default expression. Ignored when the descriptor is used as a local variable. */
  default?: PlsqlExpressionValue
  /** Whether a scalar response parameter may be null. */
  nullable?: boolean
}

type ParameterInput =
  | Column<any, string, any, any, any, any, any>
  | OdbTypeDescriptor<PlsqlType | string>

type ResolvedParameterType<TInput extends ParameterInput> =
  TInput extends OdbTypeDescriptor<infer TType>
    ? TType
    : TInput extends Column<any, any, any, any, any, any, any>
      ? string
      : never

type InputParameters<TInputs extends Record<string, ParameterInput>> = {
  [TKey in keyof TInputs]: Param<ResolvedParameterType<TInputs[TKey]>>
}

export type LocalVariableDefinition<TType extends PlsqlType | string> = OdbTypeDescriptor<TType>

type LocalVariableInput = ParameterInput

type ResolvedLocalVariableType<TInput extends LocalVariableInput> =
  TInput extends LocalVariableDefinition<infer TType>
    ? TType
    : TInput extends ParameterInput
      ? ResolvedParameterType<TInput>
      : never

type LocalVariableForType<TType extends PlsqlType | string> = TType extends 'CLOB'
  ? ClobVar
  : TType extends 'BLOB'
    ? BlobVar
    : TType extends 'VARCHAR2'
      ? Varchar2Var
      : LocalVar<TType>

type LocalVariables<TInputs extends Record<string, LocalVariableInput>> = {
  [TKey in keyof TInputs]: LocalVariableForType<ResolvedLocalVariableType<TInputs[TKey]>>
}

type PlsqlLiteral<TType extends PlsqlType | string> =
  | null
  | (TType extends 'VARCHAR2' | 'CLOB'
      ? string
      : TType extends 'NUMBER' | 'PLS_INTEGER' | 'INTEGER' | 'BINARY_INTEGER'
        ? number
        : TType extends 'BOOLEAN'
          ? boolean
          : never)

export type ProcedureParameters = {
  in?: Record<string, ParameterInput>
  out?: Record<string, ParameterInput>
  inOut?: Record<string, ParameterInput>
}

export type FunctionParameters = {
  in: Record<string, ParameterInput>
}

type ParameterGroup<TParameters, TDirection extends keyof ProcedureParameters> =
  TParameters extends Record<TDirection, infer TInputs>
    ? TInputs extends Record<string, ParameterInput>
      ? InputParameters<TInputs>
      : {}
    : {}

type NamedParameters<TParameters extends ProcedureParameters> = ParameterGroup<TParameters, 'in'> &
  ParameterGroup<TParameters, 'out'> &
  ParameterGroup<TParameters, 'inOut'>

function inputParameterName(key: string): string {
  const snakeCase = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
  return `p_${snakeCase}`
}

function localVariableName(key: string, prefix = 'l'): string {
  const snakeCase = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
  return `${prefix}_${snakeCase}`
}

function isPlsqlValue(value: unknown): value is { toSQL(): string } {
  return typeof value === 'object' && value !== null && 'toSQL' in value
}

function renderPlsqlLiteral(value: string | number | boolean | null): string {
  if (value === null) return 'NULL'
  if (typeof value === 'string') return `'${value.replace(/'/g, "''")}'`
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE'
  if (!Number.isFinite(value)) throw new Error('set: number literals must be finite.')
  return String(value)
}

function inputParameterType(input: ParameterInput): PlsqlType | string {
  if (input instanceof Column) return input.typeReference()
  return input.type
}

function inputParameterOdbType(input: ParameterInput): OdbType {
  return input instanceof Column
    ? input.type
    : (input.odbType ?? odbTypeFromPlsql(inputParameterType(input)))
}

function parameterOptions(input: ParameterInput): {
  length?: number
  default?: string
  nullable?: boolean
} {
  if (input instanceof Column) return {}
  const value = input.default
  return {
    length: input.length,
    ...(input.nullable !== undefined ? { nullable: input.nullable } : {}),
    default:
      value === undefined
        ? undefined
        : typeof value === 'string'
          ? value
          : isPlsqlValue(value)
            ? value.toSQL()
            : renderPlsqlLiteral(value),
  }
}

/** ODB type descriptors for use with named parameters and local variables. */
export const odbType = {
  /** Use a database-specific type not covered by the built-in descriptors. */
  custom<TType extends string>(type: TType, length?: number): OdbTypeDescriptor<TType> {
    return { type, length }
  },
  string(length?: number): OdbTypeDescriptor<'VARCHAR2'> {
    return { type: 'VARCHAR2', length }
  },
  raw(length?: number): OdbTypeDescriptor<'RAW'> {
    return { type: 'RAW', length }
  },
  number(): OdbTypeDescriptor<'NUMBER'> {
    return { type: 'NUMBER' }
  },
  integer(): OdbTypeDescriptor<'PLS_INTEGER'> {
    return { type: 'PLS_INTEGER' }
  },
  guid(): OdbTypeDescriptor<'VARCHAR2'> {
    return { type: 'VARCHAR2', length: 32, odbType: 'guid' }
  },
  boolean(): OdbTypeDescriptor<'BOOLEAN'> {
    return { type: 'BOOLEAN' }
  },
  date(): OdbTypeDescriptor<'DATE'> {
    return { type: 'DATE' }
  },
  timestamp(): OdbTypeDescriptor<'TIMESTAMP'> {
    return { type: 'TIMESTAMP' }
  },
  clob(): OdbTypeDescriptor<'CLOB'> {
    return { type: 'CLOB' }
  },
  /** JSON text stored as a CLOB; surfaces as `json` in the generated contract. */
  json(): OdbTypeDescriptor<'CLOB'> {
    return { type: 'CLOB', odbType: 'json' }
  },
  blob(): OdbTypeDescriptor<'BLOB'> {
    return { type: 'BLOB' }
  },
  resultset(): OdbTypeDescriptor<'SYS_REFCURSOR'> {
    return { type: 'SYS_REFCURSOR' }
  },
}

// ── Statement types ──────────────────────────────────────────────────────────

export type IfBranchNode = { condition: string; statements: StatementNode[] }

export type ForRangeNode = {
  kind: 'for-range'
  index: string
  from: string
  to: string
  statements: StatementNode[]
}

export type WhileNode = {
  kind: 'while'
  condition: string
  statements: StatementNode[]
}

export type CaseBranchNode = { condition: string; statements: StatementNode[] }

export type CaseNode = {
  kind: 'case'
  branches: CaseBranchNode[]
  elseStatements?: StatementNode[]
}

export type BlockNode = {
  kind: 'block'
  statements: StatementNode[]
  exceptionHandlers?: ExceptionHandlerNode[]
}

export type ForQueryNode = {
  kind: 'for-query'
  record: string
  query: string
  statements: StatementNode[]
}

export type StatementNode =
  | { kind: 'assign'; target: string; value: string }
  | { kind: 'return'; value?: string }
  | { kind: 'null' }
  | { kind: 'commit' }
  | { kind: 'rollback'; savepoint?: string }
  | { kind: 'savepoint'; name: string }
  | { kind: 'raise'; exception?: string }
  | { kind: 'raise-application-error'; number: number; message: string }
  | { kind: 'call'; sql: string }
  | { kind: 'query'; sql: string }
  | { kind: 'open-for'; cursor: string; query: string }
  | { kind: 'raw'; sql: string }
  | { kind: 'if'; branches: IfBranchNode[]; elseStatements?: StatementNode[] }
  | ForRangeNode
  | WhileNode
  | CaseNode
  | BlockNode
  | ForQueryNode

export type OraclePredefinedException =
  | 'ACCESS_INTO_NULL'
  | 'CASE_NOT_FOUND'
  | 'COLLECTION_IS_NULL'
  | 'CURSOR_ALREADY_OPEN'
  | 'DUP_VAL_ON_INDEX'
  | 'INVALID_CURSOR'
  | 'INVALID_NUMBER'
  | 'LOGIN_DENIED'
  | 'NO_DATA_FOUND'
  | 'NOT_LOGGED_ON'
  | 'PROGRAM_ERROR'
  | 'ROWTYPE_MISMATCH'
  | 'SELF_IS_NULL'
  | 'STORAGE_ERROR'
  | 'SUBSCRIPT_BEYOND_COUNT'
  | 'SUBSCRIPT_OUTSIDE_LIMIT'
  | 'SYS_INVALID_ROWID'
  | 'TIMEOUT_ON_RESOURCE'
  | 'TOO_MANY_ROWS'
  | 'VALUE_ERROR'
  | 'ZERO_DIVIDE'

export type ExceptionHandlerNode = {
  when: string
  statements: StatementNode[]
}

export type ExceptionDeclarationNode = { name: string; number: number }

export class PlsqlException {
  constructor(readonly name: string) {}
}

// ── AST node types ───────────────────────────────────────────────────────────

export type ProcedureBodyNode = {
  declarations: LocalVarNode[]
  exceptions?: ExceptionDeclarationNode[]
  localProcedures?: ProcedureNode[]
  localFunctions?: FunctionNode[]
  statements: StatementNode[]
  resultSets?: Record<string, OrdsResultColumnNode[]>
  paginations?: Record<string, CursorQueryMetadata>
  exceptionHandlers?: ExceptionHandlerNode[]
}

export type ServiceNode = {
  auth: ServiceAuthorization
  auditAuthorization?: { action: string; targetType: string; targetParameter: string }
  method?: OrdsHttpMethod
  path?: string
  summary?: string
  /** Streamed media type. `application/json` with JSON-typed outputs emits native JSON fields. */
  responseMediaType?: string
  responseStatus?: number
  pagination?: CursorPageOptions
  module?: string
  basePath?: string
  paramTypes?: Record<string, OrdsParamType>
  params?: OrdsServiceParameterGroups
}

export type ProcedureNode = {
  kind: 'procedure'
  name: string
  params: ParamNode[]
  autonomous?: boolean
  body?: ProcedureBodyNode
  service?: ServiceNode
}

export type FunctionNode = {
  kind: 'function'
  name: string
  params: ParamNode[]
  returnType: PlsqlType | string
  returnTypeOptions: { length?: number }
  body?: ProcedureBodyNode
}

export type PrivateConstantNode = {
  name: string
  type: PlsqlType | string
  length?: number
  substitution?: string
  value?: string
}

export type SubtypeNode = {
  name: string
  type: string
  range?: readonly [number, number]
}

export type OdbApplication = {
  kind: 'package'
  name: string
  procedures: ProcedureNode[]
  functions: FunctionNode[]
  privateProcedures?: ProcedureNode[]
  privateFunctions?: FunctionNode[]
  privateConstants?: PrivateConstantNode[]
  privateVariables?: LocalVarNode[]
  subtypes?: SubtypeNode[]
}

export type ApplicationLike = OdbApplication | { application(): OdbApplication }

export function applicationNode(application: ApplicationLike): OdbApplication {
  return 'application' in application ? application.application() : application
}

export type PackageSqlOptions = {
  schema?: string
  orReplace?: boolean
  /** Values used by private constants declared with `privateConstant()`. */
  substitutions?: Record<string, string | number | boolean | null>
  /**
   * Physical object name to emit instead of the public name. Used by the
   * blue/green deployment flow to create the package under a colored name
   * (e.g. `PCK_APP_BLUE`) behind a stable synonym.
   */
  physicalName?: string
}

type PackageMemberDefinition = PlsqlFunction<any> | ProcedureDefinition<any>

type PackageMemberReturnValue<TMember extends PackageMemberDefinition> =
  TMember extends PlsqlFunction<infer TReturnType> ? PlsqlExpression<TReturnType> : PlsqlStatement

type PackageMemberInvoker<TMember extends PackageMemberDefinition> = (
  ...args: PlsqlRenderable[]
) => PackageMemberReturnValue<TMember>

type PackageShape<TMembers extends Record<string, PackageMemberDefinition>> = {
  [TKey in keyof TMembers]: PackageMemberInvoker<TMembers[TKey]>
}

/** Builder for a searched PL/SQL `CASE` statement. */
export class CaseStatementBuilder {
  private readonly branches: CaseBranchNode[] = []
  private elseStatements?: StatementNode[]

  constructor(
    private readonly buildStatements: (build: (body: ProcedureBody) => void) => StatementNode[],
  ) {}

  when(condition: PlsqlBooleanExpression, build: (body: ProcedureBody) => void): this {
    this.branches.push({ condition: condition.toSQL(), statements: this.buildStatements(build) })
    return this
  }

  else(build: (body: ProcedureBody) => void): this {
    if (this.elseStatements) throw new Error('case: ELSE branch is already defined.')
    this.elseStatements = this.buildStatements(build)
    return this
  }

  toNode(): CaseNode {
    if (this.branches.length === 0) throw new Error('case: at least one WHEN branch is required.')
    return { kind: 'case', branches: this.branches, elseStatements: this.elseStatements }
  }
}

/** Implicit record of a `FOR rec IN (SELECT ...) LOOP`. */
export class QueryRecord {
  constructor(readonly name: string) {}

  column<T extends PlsqlType | string = 'VARCHAR2'>(field: string, type?: T): PlsqlExpression<T> {
    return new PlsqlExpression((type ?? 'VARCHAR2') as T, `${this.name}.${field}`)
  }
}

// ── ProcedureBody ─────────────────────────────────────────────────────────────

export class ProcedureBody {
  private _declarations: LocalVar[] = []
  private _localProcedures: Procedure[] = []
  private _localFunctions: PlsqlFunction<any>[] = []
  private _statements: StatementNode[] = []
  private _returnCounter = 0
  private _cursorResultColumns = new Map<string, OrdsResultColumnNode[]>()
  private _cursorPaginations = new Map<string, CursorQueryMetadata>()
  private _exceptionHandlers: ExceptionHandlerNode[] = []
  private _exceptions: ExceptionDeclarationNode[] = []
  private _loopIndices = new Set<string>()

  private validateLoopIndices(): void {
    const shadowed = this._declarations.find((variable) =>
      this._loopIndices.has(variable.name.toUpperCase()),
    )
    if (shadowed) {
      throw new Error(`forRange: loop index ${shadowed.name} conflicts with a local variable.`)
    }
  }

  /**
   * @param _returnType   Return type of the enclosing function, if any. Enables
   *                      `returnQuery()` to declare a correctly typed result var.
   * @param _returnLength Optional length qualifier for the return type.
   */
  constructor(
    private readonly _returnType?: PlsqlType | string,
    private readonly _returnLength?: number,
  ) {}

  private declareVariable(name: string, type: PlsqlType | string, length?: number): LocalVar {
    const opts = length === undefined ? {} : { length }
    const v =
      type === 'CLOB'
        ? new ClobVar(name, 'CLOB', opts)
        : type === 'BLOB'
          ? new BlobVar(name, 'BLOB', opts)
          : type === 'VARCHAR2'
            ? new Varchar2Var(name, 'VARCHAR2', opts)
            : new LocalVar(name, type, opts)
    this._declarations.push(v)
    return v
  }

  /**
   * Declare named local variables using automatic `l_` names and optional
   * column `%TYPE` anchors.
   *
   * @example
   * const { userId, token } = body.variables({
   *   userId: users.id,
   *   token: odbType.string(128),
   * })
   */
  variables<TInputs extends Record<string, LocalVariableInput>>(
    definitions: TInputs,
    options: { prefix?: string } = {},
  ): LocalVariables<TInputs> {
    if (options.prefix !== undefined && !/^[A-Za-z][A-Za-z0-9_$#]*$/.test(options.prefix)) {
      throw new Error('variables: invalid name prefix.')
    }
    const variables = {} as LocalVariables<TInputs>
    for (const [key, input] of Object.entries(definitions)) {
      const definition = input as LocalVariableInput
      const type =
        typeof definition === 'object' && !(definition instanceof Column)
          ? definition.type
          : inputParameterType(definition as ParameterInput)
      const length =
        typeof definition === 'object' && !(definition instanceof Column)
          ? definition.length
          : undefined
      variables[key as keyof TInputs] = this.declareVariable(
        localVariableName(key, options.prefix),
        type,
        length,
      ) as LocalVariables<TInputs>[keyof TInputs]
    }
    return variables
  }

  /** Assign a compatible typed PL/SQL value or JavaScript literal. */
  set<T extends PlsqlType | string>(target: PlsqlReference<T>, value: PlsqlValue<NoInfer<T>>): this
  set<T extends PlsqlType | string>(
    target: PlsqlReference<T>,
    value: PlsqlLiteral<NoInfer<T>>,
  ): this
  set<T extends PlsqlType | string>(
    target: PlsqlReference<T>,
    value: PlsqlValue<NoInfer<T>> | PlsqlLiteral<NoInfer<T>>,
  ): this {
    this._statements.push({
      kind: 'assign',
      target: target.toSQL(),
      value: isPlsqlValue(value) ? value.toSQL() : renderPlsqlLiteral(value),
    })
    return this
  }

  /** `RETURN [value];` */
  return(value?: PlsqlRenderable | number | boolean | null): this {
    this._statements.push({
      kind: 'return',
      value:
        value === undefined
          ? undefined
          : isPlsqlValue(value)
            ? value.toSQL()
            : typeof value === 'string'
              ? value
              : renderPlsqlLiteral(value),
    })
    return this
  }

  /** `NULL;` */
  null(): this {
    this._statements.push({ kind: 'null' })
    return this
  }

  /** `COMMIT;` */
  commit(): this {
    this._statements.push({ kind: 'commit' })
    return this
  }

  savepoint(name: string): this {
    validateSavepointName(name)
    this._statements.push({ kind: 'savepoint', name })
    return this
  }

  rollback(savepoint?: string): this {
    if (savepoint !== undefined) validateSavepointName(savepoint)
    this._statements.push({ kind: 'rollback', savepoint })
    return this
  }

  raise(exception?: PlsqlException): this {
    this._statements.push({ kind: 'raise', exception: exception?.name })
    return this
  }

  exception(name: string, number: number): PlsqlException {
    if (!/^[A-Za-z][A-Za-z0-9_$#]*$/.test(name)) {
      throw new Error(`exception: invalid exception name ${name}.`)
    }
    if (!Number.isInteger(number) || number >= 0 || number < -1000000) {
      throw new Error('exception: number must be a negative Oracle error number.')
    }
    if (this._exceptions.some((exception) => exception.name.toUpperCase() === name.toUpperCase())) {
      throw new Error(`exception: duplicate exception ${name}.`)
    }
    this._exceptions.push({ name, number })
    return new PlsqlException(name)
  }

  raiseApplicationError(number: number, message: PlsqlValue<'VARCHAR2'>): this {
    if (!Number.isInteger(number) || number < -20999 || number > -20000) {
      throw new Error('raiseApplicationError: number must be between -20999 and -20000.')
    }
    this._statements.push({ kind: 'raise-application-error', number, message: message.toSQL() })
    return this
  }

  /** Emit a typed PL/SQL procedure-call statement. */
  call(statement: PlsqlStatement): this {
    for (const [cursor, columns] of Object.entries(statement.cursors ?? {})) {
      this._cursorResultColumns.set(
        cursor,
        columns.map((column) => ({ ...column })),
      )
    }
    for (const [cursor, metadata] of Object.entries(statement.paginations ?? {})) {
      this._cursorPaginations.set(cursor, structuredClone(metadata))
    }
    this._statements.push({ kind: 'call', sql: statement.toSQL() })
    return this
  }

  /** Emit an arbitrary SQL statement as-is. */
  raw(sql: string): this {
    this._statements.push({ kind: 'raw', sql })
    return this
  }

  /** Raise an explicit HTTP response; prefer the transport-independent `raiseError()` helpers. */
  httpError(status: number, code: string): this {
    validateHttpError(status, code, 'httpError')
    return this.raw(`odb_http.raise_error(${status}, '${code}')`)
  }

  /**
   * Raise a transport-independent ODB error. Services translate the kind to
   * a transport status (HTTP for ORDS); `code` defaults to the kind.
   */
  raiseError(kind: OdbErrorKind, code: string = kind, errors?: OdbValidationErrorDetail[]): this {
    if (!Object.hasOwn(ODB_ERROR_STATUS, kind)) {
      throw new Error(`raiseError: unknown error kind ${kind}.`)
    }
    if (!ODB_ERROR_CODE_PATTERN.test(code)) {
      throw new Error('raiseError: code must be uppercase alphanumeric with optional underscores.')
    }
    return this.raiseApplicationError(
      ODB_ERROR_NUMBER,
      new PlsqlExpression('VARCHAR2', renderPlsqlLiteral(odbErrorEnvelope(kind, code, errors))),
    )
  }

  /** Raise a `VALIDATION_ERROR` ODB error. */
  invalid(
    code?: string,
    fieldOrErrors?: string | OdbValidationErrorDetail[],
    params?: OdbValidationErrorDetail['params'],
  ): this {
    if (typeof fieldOrErrors === 'string') {
      if (!code) code = 'VALIDATION_ERROR'
      return this.raiseError('VALIDATION_ERROR', code, [{ field: fieldOrErrors, code, params }])
    }
    return this.raiseError('VALIDATION_ERROR', code, fieldOrErrors)
  }

  /** Raise an `UNAUTHORIZED` ODB error. */
  unauthorized(code?: string): this {
    return this.raiseError('UNAUTHORIZED', code)
  }

  /** Raise a `FORBIDDEN` ODB error. */
  forbidden(code?: string): this {
    return this.raiseError('FORBIDDEN', code)
  }

  /** Raise a `NOT_FOUND` ODB error. */
  notFound(code?: string): this {
    return this.raiseError('NOT_FOUND', code)
  }

  /** Raise a `CONFLICT` ODB error. */
  conflict(code?: string): this {
    return this.raiseError('CONFLICT', code)
  }

  /** Raise a `TOO_MANY_REQUESTS` ODB error. */
  tooManyRequests(code?: string): this {
    return this.raiseError('TOO_MANY_REQUESTS', code)
  }

  /**
   * Emit an `odb_audit` log statement. `message` is a plain text body (quoted
   * automatically); `attributes` is a JSON object whose keys are OTel attribute
   * names and whose values are PL/SQL expressions (bare variable, literal, or
   * nested call). Requires the `odb_audit` framework package to be installed.
   *
   * Duplicates the `odb_audit.*` call strings here (rather than importing from
   * `capabilities/audit`) to keep the schema layer free of a
   * schema→packages import cycle.
   */
  private audit(
    severity: string,
    message: string,
    attributes?: Record<string, PlsqlRenderable>,
  ): this {
    const body = `'${message.replace(/'/g, "''")}'`
    const args = attributes ? `${body}, ${renderAuditAttributes(attributes)}` : body
    return this.call(new PlsqlStatement(`odb_audit.${severity}(${args})`))
  }

  /** `odb_audit.debug(<message>[, <attributes>])` */
  auditDebug(message: string, attributes?: Record<string, PlsqlRenderable>): this {
    return this.audit('debug', message, attributes)
  }

  /** `odb_audit.info(<message>[, <attributes>])` */
  auditInfo(message: string, attributes?: Record<string, PlsqlRenderable>): this {
    return this.audit('info', message, attributes)
  }

  /** `odb_audit.warn(<message>[, <attributes>])` */
  auditWarn(message: string, attributes?: Record<string, PlsqlRenderable>): this {
    return this.audit('warn', message, attributes)
  }

  /** `odb_audit.error(<message>[, <attributes>])` */
  auditError(message: string, attributes?: Record<string, PlsqlRenderable>): this {
    return this.audit('error', message, attributes)
  }

  /** `odb_audit.fatal(<message>[, <attributes>])` */
  auditFatal(message: string, attributes?: Record<string, PlsqlRenderable>): this {
    return this.audit('fatal', message, attributes)
  }

  /** Record an audit event at INFO severity (alias of `auditInfo`). */
  auditEvent(message: string, attributes?: Record<string, PlsqlRenderable>): this {
    return this.audit('info', message, attributes)
  }

  /**
   * Execute a query builder statement (INSERT, UPDATE, DELETE, or standalone SELECT).
   * Calls `.toSQL()` on the builder and emits the result as a statement.
   *
   * @example
   * body.query(from('employees').insert().values({ name: 'Alice' }))
   */
  query(qb: AnyQueryBuilder): this {
    this._statements.push({ kind: 'query', sql: qb.toSQL() })
    return this
  }

  /** Emit a typed `INSERT INTO ... VALUES ...` statement. */
  insertInto<TTable extends Table<any>>(table: TTable, values: Insertable<TTable>): this {
    return this.query(odbQuery().insertInto(table).values(values))
  }

  /**
   * Emit `SELECT ... INTO <result>;` followed by `RETURN <result>;` for a
   * function that returns a single queried value. A result variable typed to
   * the function's return type is declared automatically — no intermediate
   * local needed in the caller. Only valid inside a function body.
   *
   * @example
   * fn.body((body) =>
   *   body.returnQuery(odbQuery().selectFrom(usersTable).select('name').where('id', '=', pId)))
   */
  returnQuery(qb: AnyQueryBuilder & { into(...targets: PlsqlReference[]): unknown }): this {
    if (this._returnType === undefined) {
      throw new Error('returnQuery() can only be used inside a function body')
    }
    const name = this._returnCounter === 0 ? 'l_return' : `l_return${this._returnCounter}`
    this._returnCounter++
    const result = this.declareVariable(name, this._returnType, this._returnLength)
    qb.into(result)
    this.query(qb)
    return this.return(result)
  }

  /**
   * Emit `OPEN <cursor> FOR <select query>;` with camelCase aliases for typed columns.
   *
   * @example
   * body.openFor('p_cursor', select('employees').columns(['id', 'name']))
   */
  openFor(cursor: string | PlsqlReference, qb: AnyQueryBuilder): this {
    const cursorName = typeof cursor === 'string' ? cursor : cursor.name
    const columns = qb.selectedColumns?.()
    const pagination = qb.cursorPagination?.()
    if (pagination) this._cursorPaginations.set(cursorName.toUpperCase(), pagination)
    if (columns) {
      this._cursorResultColumns.set(
        cursorName.toUpperCase(),
        columns.map((column) => ({
          name: column.name,
          type: column.type,
          nullable: column.options.nullable !== false,
        })),
      )
    }
    this._statements.push({
      kind: 'open-for',
      cursor: cursorName,
      query: qb.toCursorSQL?.() ?? qb.toSQL(),
    })
    return this
  }

  /**
   * Collect the statements produced by a nested block builder (an IF branch or
   * an EXCEPTION handler). PL/SQL has no nested DECLARE section here, so any
   * locals and typed cursor metadata declared inside are hoisted to this body.
   */
  private childStatements(build: (body: ProcedureBody) => void): StatementNode[] {
    const child = new ProcedureBody(this._returnType, this._returnLength)
    build(child)
    for (const declaration of child._declarations) {
      this._declarations.push(declaration)
    }
    for (const exception of child._exceptions) this.exception(exception.name, exception.number)
    for (const index of child._loopIndices) this._loopIndices.add(index)
    for (const [name, columns] of child._cursorResultColumns) {
      this._cursorResultColumns.set(name, columns)
    }
    for (const [name, metadata] of child._cursorPaginations)
      this._cursorPaginations.set(name, metadata)
    return child._statements
  }

  /**
   * Emit `IF <condition> THEN <then> [ELSE <else>] END IF;`. The branch builders
   * receive a nested body; locals declared inside are hoisted to the enclosing
   * procedure/function.
   *
   * @example
   * body.ifThen(
   *   cond.eq(status, 200),
   *   (t) => t.set(rToken, issueToken),
   *   (e) => e.auditWarn('login failed'),
   * )
   */
  ifThen(
    condition: PlsqlBooleanExpression,
    buildThen: (body: ProcedureBody) => void,
    buildElse?: (body: ProcedureBody) => void,
  ): this {
    const node: StatementNode = {
      kind: 'if',
      branches: [{ condition: condition.toSQL(), statements: this.childStatements(buildThen) }],
    }
    if (buildElse) {
      node.elseStatements = this.childStatements(buildElse)
    }
    this._statements.push(node)
    return this
  }

  /** Add an `ELSIF` branch to the most recently declared `IF` statement. */
  elsif(condition: PlsqlBooleanExpression, build: (body: ProcedureBody) => void): this {
    const statement = this._statements.at(-1)
    if (!statement || statement.kind !== 'if') {
      throw new Error('elsif: must immediately follow ifThen() or another elsif().')
    }
    if (statement.elseStatements) throw new Error('elsif: cannot follow an ELSE branch.')
    statement.branches.push({
      condition: condition.toSQL(),
      statements: this.childStatements(build),
    })
    return this
  }

  /**
   * Emit `FOR <index> IN <from>..<to> LOOP ... END LOOP;`. The loop index is
   * an implicit `PLS_INTEGER` variable and is not separately declared.
   *
   * @example
   * body.forRange('attempt', 1, pRetries, (attempt, loop) =>
   *   loop.set(vResult, calculate(attempt)),
   * )
   */
  forRange(
    index: string,
    from: PlsqlRenderable | number,
    to: PlsqlRenderable | number,
    build: (index: LocalVar<'PLS_INTEGER'>, body: ProcedureBody) => void,
  ): this {
    const loopIndex = new LocalVar(localVariableName(index), 'PLS_INTEGER')
    this._loopIndices.add(loopIndex.name.toUpperCase())
    this.validateLoopIndices()
    const renderBound = (value: PlsqlRenderable | number) =>
      typeof value === 'number' ? String(value) : renderPlsql(value)
    const statements = this.childStatements((body) => build(loopIndex, body))
    this.validateLoopIndices()
    this._statements.push({
      kind: 'for-range',
      index: loopIndex.name,
      from: renderBound(from),
      to: renderBound(to),
      statements,
    })
    return this
  }

  /** Emit `WHILE <condition> LOOP ... END LOOP;`. */
  while(condition: PlsqlBooleanExpression, build: (body: ProcedureBody) => void): this {
    this._statements.push({
      kind: 'while',
      condition: condition.toSQL(),
      statements: this.childStatements(build),
    })
    return this
  }

  /**
   * Emit `FOR <record> IN (<query>) LOOP ... END LOOP;`. The record is implicit;
   * reference its fields with `record.column(name)`.
   */
  forQuery(
    record: string,
    query: string | { toSQL(): string },
    build: (record: QueryRecord, body: ProcedureBody) => void,
  ): this {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(record)) {
      throw new Error(`forQuery: invalid record name ${record}.`)
    }
    const sql = (typeof query === 'string' ? query : query.toSQL()).replace(/;\s*$/, '')
    this._statements.push({
      kind: 'for-query',
      record,
      query: sql,
      statements: this.childStatements((body) => build(new QueryRecord(record), body)),
    })
    return this
  }

  /**
   * Emit a nested `BEGIN ... [EXCEPTION ...] END;` block. Locals declared inside
   * are hoisted. Use it to isolate statements that must not abort the caller.
   */
  block(build: (body: ProcedureBody) => void): this {
    const child = new ProcedureBody(this._returnType, this._returnLength)
    build(child)
    for (const declaration of child._declarations) this._declarations.push(declaration)
    for (const exception of child._exceptions) this.exception(exception.name, exception.number)
    for (const index of child._loopIndices) this._loopIndices.add(index)
    for (const procedure of child._localProcedures) this._localProcedures.push(procedure)
    for (const fn of child._localFunctions) this._localFunctions.push(fn)
    for (const [name, columns] of child._cursorResultColumns) {
      this._cursorResultColumns.set(name, columns)
    }

    this._statements.push({
      kind: 'block',
      statements: [...child._statements],
      exceptionHandlers:
        child._exceptionHandlers.length > 0
          ? child._exceptionHandlers.map((handler) => ({
              when: handler.when,
              statements: [...handler.statements],
            }))
          : undefined,
    })
    return this
  }

  /** Execute a generated anonymous block; its declarations stay inside the dynamic SQL. */
  executeImmediate(
    build: (body: ProcedureBody) => void,
    bindings: readonly DynamicSqlBinding[] = [],
  ): this {
    const dynamic = new ProcedureBody()
    build(dynamic)
    const body = dynamic.toNode()
    const using =
      bindings.length === 0
        ? ''
        : ` USING ${bindings.map((binding) => `${binding.direction} ${renderPlsql(binding.value)}`).join(', ')}`
    this._statements.push({
      kind: 'call',
      sql: `EXECUTE IMMEDIATE ${renderPlsqlLiteral(emitAnonymousBlock(body))}${using}`,
    })
    return this
  }

  /** Emit a searched `CASE WHEN ... THEN ... [ELSE ...] END CASE;` statement. */
  case(build: (cases: CaseStatementBuilder) => void): this {
    const cases = new CaseStatementBuilder((branch) => this.childStatements(branch))
    build(cases)
    this._statements.push(cases.toNode())
    return this
  }

  /** Declare a procedure local to the enclosing procedure or function. */
  localProc(name: string, build?: (proc: Procedure) => void): Procedure {
    const procedure = new Procedure(name)
    build?.(procedure)
    this._localProcedures.push(procedure)
    return procedure
  }

  /** Declare a function local to the enclosing procedure or function. */
  localFunc<TReturnType extends PlsqlType | string>(
    name: string,
    returnType: TReturnType | OdbTypeDescriptor<TReturnType>,
    build?: (fn: PlsqlFunction<TReturnType>) => void,
  ): PlsqlFunction<TReturnType> {
    const definition = typeof returnType === 'object' ? returnType : { type: returnType }
    const fn = new PlsqlFunction(name, definition.type, { length: definition.length })
    build?.(fn)
    this._localFunctions.push(fn)
    return fn
  }

  /**
   * Add an `EXCEPTION` handler for a named exception. Handlers are emitted after
   * the body statements, in the order they are declared.
   *
   * @example
   * body.when('NO_DATA_FOUND', (h) => h.set(rError, 'not found'))
   */
  when(
    exceptionName: OraclePredefinedException | 'OTHERS' | PlsqlException,
    build: (body: ProcedureBody) => void,
  ): this {
    this._exceptionHandlers.push({
      when: typeof exceptionName === 'string' ? exceptionName : exceptionName.name,
      statements: this.childStatements(build),
    })
    return this
  }

  /** Add a `WHEN OTHERS THEN ...` exception handler. */
  whenOthers(build: (body: ProcedureBody) => void): this {
    return this.when('OTHERS', build)
  }

  /** @internal Row metadata retained for a typed SYS_REFCURSOR query. */
  cursorResultColumns(cursor: string): OrdsResultColumnNode[] | undefined {
    return this._cursorResultColumns.get(cursor.toUpperCase())
  }

  cursorPagination(cursor: string): CursorQueryMetadata | undefined {
    return this._cursorPaginations.get(cursor.toUpperCase())
  }

  toNode(): ProcedureBodyNode {
    this.validateLoopIndices()
    return {
      declarations: this._declarations.map((v) => v.toNode()),
      exceptions: this._exceptions.length > 0 ? this._exceptions.map((e) => ({ ...e })) : undefined,
      localProcedures:
        this._localProcedures.length > 0
          ? this._localProcedures.map((procedure) => procedure.toNode())
          : undefined,
      localFunctions:
        this._localFunctions.length > 0 ? this._localFunctions.map((fn) => fn.toNode()) : undefined,
      statements: [...this._statements],
      ...(this._cursorPaginations.size
        ? { paginations: Object.fromEntries(this._cursorPaginations) }
        : {}),
      resultSets:
        this._cursorResultColumns.size > 0
          ? Object.fromEntries(
              [...this._cursorResultColumns].map(([name, columns]) => [
                name,
                columns.map((column) => ({ ...column })),
              ]),
            )
          : undefined,
      exceptionHandlers:
        this._exceptionHandlers.length > 0
          ? this._exceptionHandlers.map((handler) => ({
              when: handler.when,
              statements: [...handler.statements],
            }))
          : undefined,
    }
  }
}

// ── Procedure ─────────────────────────────────────────────────────────────────

/** Build an `odb_audit.attributes(...)` CLOB from an attributes map. */
function renderAuditAttributes(attributes: Record<string, PlsqlRenderable>): string {
  const entries = Object.entries(attributes)
  if (entries.length === 0) return `TO_CLOB('{}')`
  if (entries.length > 6) {
    throw new Error('Audit attributes support at most 6 entries')
  }
  const args = entries.flatMap(([key, value]) => [
    `'${key.replace(/'/g, "''")}'`,
    renderPlsql(value),
  ])
  return `odb_audit.attributes(${args.join(', ')})`
}

/**
 * Maps a PL/SQL type to the nearest ORDS parameter type.
 * https://docs.oracle.com/en/database/oracle/oracle-rest-data-services/18.3/aelig/ords-database-type-mappings.html
 */
function plsqlToOrdsType(type: PlsqlType | string): OrdsParamType {
  return ordsTypeFromPlsql(type)
}

/**
 * Derive an ORDS module name from a PL/SQL package name.
 * Strips a leading PCK_/PKG_ prefix, lowercases, replaces _ with -.
 * e.g. PCK_USER_ADMIN → user-admin
 */
function deriveOrdsModule(packageName: string): string {
  let name = packageName.toUpperCase()
  for (const prefix of ['PCK_', 'PKG_']) {
    if (name.startsWith(prefix)) {
      name = name.slice(prefix.length)
      break
    }
  }
  return name.toLowerCase().replace(/_/g, '-')
}

function normalizeServicePath(path: string): string {
  return path.trim().replace(/^\/+|\/+$/g, '')
}

function normalizeBasePath(path: string): string {
  const normalized = normalizeServicePath(path)
  return normalized ? `${normalized}/` : '/'
}

/** Explicit public ORDS contract for a package procedure. */
export type OrdsServiceDefinition = {
  auth: ServiceAuthorization
  /** Best-effort audit of rejected authorization for a privileged mutation. */
  auditAuthorization?: { action: string; targetType: string; targetParameter: string }
  /** HTTP method exposed by ORDS. */
  method: OrdsHttpMethod
  /** Route within the module, written as an application-style path such as `/users/:id`. */
  path: string
  /** Human-readable endpoint description stored in the ORDS catalogue. */
  summary?: string
  /** Media type for a binary response streamed directly by the procedure instead of JSON outputs. */
  responseMediaType?: string
  /** Successful HTTP status; defaults to 200. */
  responseStatus?: number
  /** ORDS module name. Defaults to the package-derived module name. */
  module?: string
  /** ORDS module base path. Defaults to `<module>/`. */
  basePath?: string
  /** Overrides for automatically mapped ORDS parameter types, keyed by a PL/SQL argument or its derived camel-case name. */
  paramTypes?: Record<string, OrdsParamType>
  /** HTTP parameter bindings, grouped by transport and keyed by public name. */
  params?: OrdsServiceParameterGroups
  /** Limit overrides for services whose typed query uses paginate(). */
  pagination?: CursorPageOptions
}

/** Defaults applied to every ORDS service declared by a package. */
export type OdbPackageOptions = {
  /** ORDS module base path. Individual services can override this value. */
  basePath?: string
  /** Defaults inherited by services that enable cursor pagination. */
  pagination?: CursorPageOptions
}

export type OrdsServiceParameterGroups = {
  context?: { userId?: PlsqlReference }
  /** IN values read from a JSON request body. */
  body?: Record<string, PlsqlReference>
  /** Values read from HTTP headers. */
  header?: Record<string, PlsqlReference>
  /** Values read from route parameters. */
  uri?: Record<string, PlsqlReference>
  /** Values read from URL query-string parameters. */
  query?: Record<string, PlsqlReference>
  /** OUT values returned in the JSON response. */
  response?: Record<string, PlsqlReference>
}

/** Transport bindings for a contract-first procedure. */
export type ProcedureServiceDefinition<TParameters extends ProcedureParameters> = Omit<
  OrdsServiceDefinition,
  'params'
> & {
  context?: { userId: ParameterGroup<TParameters, 'in'>[keyof ParameterGroup<TParameters, 'in'>] }
  /** JSON fields, or a single BLOB parameter bound to the raw binary request body. */
  body?: Record<
    string,
    | ParameterGroup<TParameters, 'in'>[keyof ParameterGroup<TParameters, 'in'>]
    | ParameterGroup<TParameters, 'inOut'>[keyof ParameterGroup<TParameters, 'inOut'>]
  >
  /** Direct typed bindings for HTTP request headers. */
  headers?: Record<string, NamedParameters<TParameters>[keyof NamedParameters<TParameters>]>
  /** Direct typed bindings for route parameters. */
  uri?: Record<
    string,
    | ParameterGroup<TParameters, 'in'>[keyof ParameterGroup<TParameters, 'in'>]
    | ParameterGroup<TParameters, 'inOut'>[keyof ParameterGroup<TParameters, 'inOut'>]
  >
  /** Direct typed bindings for URL query-string parameters. */
  query?: Record<
    string,
    | ParameterGroup<TParameters, 'in'>[keyof ParameterGroup<TParameters, 'in'>]
    | ParameterGroup<TParameters, 'inOut'>[keyof ParameterGroup<TParameters, 'inOut'>]
  >
  /** Direct typed bindings for JSON response values. */
  response?: Record<
    string,
    | ParameterGroup<TParameters, 'out'>[keyof ParameterGroup<TParameters, 'out'>]
    | ParameterGroup<TParameters, 'inOut'>[keyof ParameterGroup<TParameters, 'inOut'>]
  >
}

/** A complete package procedure with typed parameters and implementation. */
export class ProcedureDefinition<TParameters extends ProcedureParameters> {
  constructor(
    private readonly procedure: Procedure,
    readonly parameters: NamedParameters<TParameters>,
  ) {}

  get name(): string {
    return this.procedure.name
  }

  /** Build an unqualified call suitable for another member of the same package. */
  invoke(...args: PlsqlRenderable[]): PlsqlStatement {
    return this.procedure.invoke(...args)
  }

  autonomous(): this {
    this.procedure.autonomous()
    return this
  }

  /** @internal Attach a validated ORDS service contract. */
  attachService(definition: OrdsServiceDefinition): this {
    this.procedure.attachService(definition)
    return this
  }

  /** @internal Typed cursor columns per parameter position (undefined for non-cursors). */
  cursorColumnsByPosition(): (OrdsResultColumnNode[] | undefined)[] {
    return this.procedure.cursorColumnsByPosition()
  }

  cursorPaginationsForArguments(args: string[]): Record<string, CursorQueryMetadata> {
    return this.procedure.cursorPaginationsForArguments(args)
  }

  /** @internal Emit the procedure application node. */
  toNode(): ProcedureNode {
    return this.procedure.toNode()
  }
}

export type ProcedureBuildContext<TParameters extends ProcedureParameters> = {
  params: NamedParameters<TParameters>
  body: ProcedureBody
}

/** Attach an ORDS contract to a previously declared procedure. */
export function defineService<TParameters extends ProcedureParameters>(
  procedure: ProcedureDefinition<TParameters>,
  definition: ProcedureServiceDefinition<TParameters>,
): ProcedureDefinition<TParameters> {
  const directParams =
    definition.context ||
    definition.body ||
    definition.headers ||
    definition.uri ||
    definition.query ||
    definition.response
      ? {
          context: definition.context,
          body: definition.body,
          header: definition.headers,
          uri: definition.uri,
          query: definition.query,
          response: definition.response,
        }
      : undefined
  const {
    context: _context,
    body: _body,
    headers: _headers,
    uri: _uri,
    query: _query,
    response: _response,
    ...serviceDefinition
  } = definition
  return procedure.attachService({
    ...serviceDefinition,
    params: directParams as OrdsServiceParameterGroups | undefined,
  })
}

/** Compile a procedure's service metadata into an ORDS endpoint. */
function buildOrdsEndpoint(
  packageName: string,
  procedure: ProcedureNode,
): OrdsEndpoint | undefined {
  const service = procedure.service
  if (!service) return undefined

  const module = service.module ?? deriveOrdsModule(packageName)
  const endpoint = new OrdsEndpoint(module, packageName, procedure.name)
  endpoint.auth(service.auth)
  if (service.auditAuthorization) endpoint.auditAuthorization(service.auditAuthorization)
  if (service.basePath !== undefined) endpoint.basePath(service.basePath)
  if (service.method) endpoint.method(service.method)
  if (service.path !== undefined) endpoint.pattern(service.path)
  if (service.summary) endpoint.comment(service.summary)
  if (service.responseMediaType) endpoint.responseMediaType(service.responseMediaType)
  if (service.responseStatus !== undefined) endpoint.responseStatus(service.responseStatus)

  const typeOverrides = new Map(
    Object.entries(service.paramTypes ?? {}).map(([name, type]) => [name.toUpperCase(), type]),
  )
  const transportOverrides = new Map<string, { name: string; transport: string }>()
  for (const [transport, parameters] of Object.entries(service.params ?? {})) {
    for (const [name, parameter] of Object.entries(parameters ?? {})) {
      transportOverrides.set(parameter.name.toUpperCase(), { name, transport })
    }
  }
  for (const param of procedure.params) {
    const parameterName = param.name.toUpperCase()
    const derivedName = oracleParameterName(param.name).toUpperCase()
    const overriddenType = typeOverrides.get(parameterName) ?? typeOverrides.get(derivedName)
    const transport = transportOverrides.get(parameterName)
    if (transport?.transport === 'context') endpoint.contextUserId(param.name)
    const ordsType = overriddenType ?? plsqlToOrdsType(param.type)
    endpoint.param(
      param.name,
      param.direction,
      ordsType,
      undefined,
      ordsType === 'RESULTSET'
        ? procedure.body?.resultSets?.[param.name.toUpperCase()]?.map((column) => ({ ...column }))
        : undefined,
      overriddenType === undefined ? (param.odbType ?? odbTypeFromPlsql(param.type)) : undefined,
      transport?.name,
      transport?.transport === 'header'
        ? 'HEADER'
        : transport?.transport === 'uri' || transport?.transport === 'query'
          ? 'URI'
          : transport?.transport === 'body'
            ? 'BODY'
            : transport?.transport === 'response'
              ? 'RESPONSE'
              : undefined,
      param.options.nullable,
    )
  }

  const paginatedOutputs = endpoint
    .toNode()
    .params.filter(
      (param) =>
        param.sourceType === 'RESPONSE' &&
        procedure.body?.paginations?.[param.plsqlArg.toUpperCase()],
    )
  if (paginatedOutputs.length) {
    const items = paginatedOutputs[0]!
    if (paginatedOutputs.length !== 1 || items.name !== 'items') {
      throw new Error('Paginated services must expose one paginated resultset named items.')
    }
    endpoint.cursorPage(
      service.pagination ?? {},
      procedure.body!.paginations![items.plsqlArg.toUpperCase()]!,
    )
  }
  return endpoint
}

/** @internal Derive ORDS endpoints from the canonical application contract. */
export function compileApplicationEndpoints(application: ApplicationLike): OrdsEndpoint[] {
  const node = applicationNode(application)
  return node.procedures
    .map((procedure) => buildOrdsEndpoint(node.name, procedure))
    .filter((endpoint): endpoint is OrdsEndpoint => endpoint !== undefined)
}

// ── Procedure ─────────────────────────────────────────────────────────────────

export class Procedure {
  private _params: Param[] = []
  private _body?: ProcedureBody
  private _service?: ServiceNode
  private _autonomous = false

  constructor(
    readonly name: string,
    private readonly serviceDefaults: OdbPackageOptions = {},
  ) {}

  /**
   * Declare named IN, OUT, and IN OUT parameters with automatic `p_` names
   * and optional column `%TYPE` anchors.
   *
   * @example
   * const { userId, result } = proc.parameters({
   *   in: { userId: users.id },
   *   out: { result: odbType.string() },
   * })
   */
  parameters<TParameters extends ProcedureParameters>(
    definitions: TParameters,
  ): NamedParameters<TParameters> {
    const parameters = {} as NamedParameters<TParameters>
    for (const [direction, inputs] of Object.entries(definitions)) {
      for (const [key, input] of Object.entries(inputs ?? {})) {
        const definition = input as ParameterInput
        const parameter = new Param(
          inputParameterName(key),
          inputParameterType(definition),
          direction === 'out' ? 'OUT' : direction === 'inOut' ? 'IN OUT' : 'IN',
          parameterOptions(definition),
          inputParameterOdbType(definition),
        )
        this._params.push(parameter)
        Object.assign(parameters, { [key]: parameter })
      }
    }
    return parameters
  }

  /** Execute this procedure as an autonomous transaction. */
  autonomous(): this {
    this._autonomous = true
    return this
  }

  /**
   * Define the procedure body (local variables + executable statements).
   * If omitted the body will emit `NULL;`.
   */
  body(build: (body: ProcedureBody) => void): this {
    this._body = new ProcedureBody()
    build(this._body)
    return this
  }

  /** Build an unqualified call suitable for a local procedure declaration. */
  invoke(...args: PlsqlRenderable[]): PlsqlStatement {
    return new PlsqlStatement(`${this.name}(${args.map(renderPlsql).join(', ')})`)
  }

  /** @internal Used by defineService() to attach a validated ORDS service contract. */
  attachService(definition: OrdsServiceDefinition): this {
    validateServiceAuthorization(definition.auth)
    const declaredParameters = new Set(this._params)
    const mappedParameters = new Set<Param>()
    const routeParameters = new Set(
      Array.from(definition.path.matchAll(/:([A-Za-z][A-Za-z0-9_]*)/g), (match) => match[1]),
    )
    const mappedRouteParameters = new Set<string>()
    if (
      definition.auditAuthorization &&
      (!routeParameters.has(definition.auditAuthorization.targetParameter) ||
        definition.auth === 'anonymous' ||
        definition.method === 'GET')
    ) {
      throw new Error(`ORDS service ${this.name}: invalid authorization audit configuration.`)
    }
    const bodyParameters = Object.values(definition.params?.body ?? {}) as Param[]
    if (bodyParameters.some((parameter) => odbTypeFromPlsql(parameter.toNode().type) === 'blob')) {
      if (bodyParameters.length !== 1 || !['POST', 'PUT'].includes(definition.method)) {
        throw new Error(
          `ORDS service ${this.name}: a binary body requires one BLOB binding and POST or PUT.`,
        )
      }
    }

    for (const [transport, bindings] of Object.entries(definition.params ?? {})) {
      for (const [publicName, parameter] of Object.entries(bindings ?? {})) {
        if (!declaredParameters.has(parameter as Param)) {
          throw new Error(`ORDS service ${this.name}: ${publicName} is not a procedure parameter.`)
        }
        if (mappedParameters.has(parameter as Param)) {
          throw new Error(
            `ORDS service ${this.name}: parameter ${(parameter as Param).name} is bound more than once.`,
          )
        }
        const direction = (parameter as Param).toNode().direction
        if (
          transport === 'context' &&
          (publicName !== 'userId' ||
            definition.auth === 'anonymous' ||
            direction !== 'IN' ||
            odbTypeFromPlsql((parameter as Param).toNode().type) !== 'string')
        ) {
          throw new Error(
            `ORDS service ${this.name}: context.userId requires a protected service and an IN string parameter.`,
          )
        }
        if (
          transport === 'header' &&
          publicName.toLowerCase() === 'authorization' &&
          definition.auth !== 'anonymous'
        ) {
          throw new Error(
            `ORDS service ${this.name}: Authorization is managed by the service auth policy.`,
          )
        }
        if (oracleParameterName((parameter as Param).name) === 'odb_authorization') {
          throw new Error(`ORDS service ${this.name}: odb_authorization is reserved.`)
        }
        if (
          (transport === 'body' || transport === 'uri' || transport === 'query') &&
          direction !== 'IN' &&
          direction !== 'IN OUT'
        ) {
          throw new Error(
            `ORDS service ${this.name}: ${transport} binding ${publicName} must reference an IN or IN OUT parameter.`,
          )
        }
        if (transport === 'response' && direction !== 'OUT' && direction !== 'IN OUT') {
          throw new Error(
            `ORDS service ${this.name}: response binding ${publicName} must reference an OUT or IN OUT parameter.`,
          )
        }
        if (transport === 'uri') mappedRouteParameters.add(publicName)
        mappedParameters.add(parameter as Param)
      }
    }

    for (const parameter of this._params) {
      if (!mappedParameters.has(parameter)) {
        throw new Error(`ORDS service ${this.name}: parameter ${parameter.name} is not bound.`)
      }
    }
    for (const routeParameter of routeParameters) {
      if (!mappedRouteParameters.has(routeParameter)) {
        throw new Error(
          `ORDS service ${this.name}: route parameter :${routeParameter} has no URI binding.`,
        )
      }
    }
    for (const mappedRouteParameter of mappedRouteParameters) {
      if (!routeParameters.has(mappedRouteParameter)) {
        throw new Error(
          `ORDS service ${this.name}: URI binding ${mappedRouteParameter} has no route parameter.`,
        )
      }
    }
    const basePath = definition.basePath ?? this.serviceDefaults.basePath
    this._service = {
      ...definition,
      path: normalizeServicePath(definition.path),
      basePath: basePath ? normalizeBasePath(basePath) : undefined,
      paramTypes: definition.paramTypes ? { ...definition.paramTypes } : undefined,
      params: definition.params ? { ...definition.params } : undefined,
      ...(definition.pagination || this.serviceDefaults.pagination
        ? {
            pagination: { ...this.serviceDefaults.pagination, ...definition.pagination },
          }
        : {}),
    }
    return this
  }

  cursorColumnsByPosition(): (OrdsResultColumnNode[] | undefined)[] {
    return this._params.map((p) => this._body?.cursorResultColumns(p.name))
  }

  cursorPaginationsForArguments(args: string[]): Record<string, CursorQueryMetadata> {
    const result: Record<string, CursorQueryMetadata> = {}
    this._params.forEach((param, index) => {
      const metadata = this._body?.cursorPagination(param.name)
      const output = args[index]
      if (!metadata || output === undefined) return
      const cursor = args[this._params.findIndex((input) => input.name === metadata.cursor)]
      const limit = args[this._params.findIndex((input) => input.name === metadata.limit)]
      if (cursor === undefined || limit === undefined)
        throw new Error('Paginated calls require cursor and limit arguments.')
      result[output.toUpperCase()] = { ...structuredClone(metadata), cursor, limit }
    })
    return result
  }

  toNode(): ProcedureNode {
    return {
      kind: 'procedure',
      name: this.name,
      params: this._params.map((p) => p.toNode()),
      autonomous: this._autonomous || undefined,
      body: this._body?.toNode(),
      service: this._service
        ? {
            ...this._service,
            paramTypes: this._service.paramTypes ? { ...this._service.paramTypes } : undefined,
            params: this._service.params ? { ...this._service.params } : undefined,
          }
        : undefined,
    }
  }
}

// ── Function ──────────────────────────────────────────────────────────────────

export class PlsqlFunction<TReturnType extends PlsqlType | string = PlsqlType | string> {
  private _params: Param[] = []
  private _body?: ProcedureBody
  private _returnTypeOptions: { length?: number } = {}

  constructor(
    readonly name: string,
    readonly returnType: TReturnType,
    returnTypeOptions: { length?: number } = {},
  ) {
    this._returnTypeOptions = { ...returnTypeOptions }
  }

  /** Set the length qualifier on the return type (e.g. for VARCHAR2). */
  returnLength(n: number): this {
    this._returnTypeOptions.length = n
    return this
  }

  /**
   * Declare named IN parameters with automatic `p_` names. Functions only
   * accept IN parameters because their callers use expression syntax.
   */
  parameters<TParameters extends FunctionParameters>(
    definitions: TParameters,
  ): InputParameters<TParameters['in']> {
    const parameters = {} as InputParameters<TParameters['in']>
    for (const [key, input] of Object.entries(definitions.in)) {
      const definition = input as ParameterInput
      const parameter = new Param(
        inputParameterName(key),
        inputParameterType(definition),
        'IN',
        parameterOptions(definition),
        inputParameterOdbType(definition),
      )
      this._params.push(parameter)
      Object.assign(parameters, { [key]: parameter })
    }
    return parameters
  }

  /**
   * Define the function body (local variables + executable statements).
   * If omitted the body will emit `RETURN NULL;`.
   */
  body(build: (body: ProcedureBody) => void): this {
    this._body = new ProcedureBody(this.returnType, this._returnTypeOptions.length)
    build(this._body)
    return this
  }

  /** Build an unqualified call suitable for use by another member of this package. */
  invoke(...args: PlsqlRenderable[]): PlsqlExpression<TReturnType> {
    return new PlsqlExpression(this.returnType, `${this.name}(${args.map(renderPlsql).join(', ')})`)
  }

  toNode(): FunctionNode {
    return {
      kind: 'function',
      name: this.name,
      params: this._params.map((p) => p.toNode()),
      returnType: this.returnType,
      returnTypeOptions: { ...this._returnTypeOptions },
      body: this._body?.toNode(),
    }
  }
}

// ── Package ───────────────────────────────────────────────────────────────────

export type Package<
  TMembers extends Record<string, PackageMemberDefinition> = Record<string, never>,
> = PackageShape<TMembers> & {
  readonly name: string
  readonly objectName: string
  readonly isBlueGreen: true
  proc<TParameters extends ProcedureParameters>(
    name: string,
    parameters: TParameters,
    build: (context: ProcedureBuildContext<TParameters>) => void,
  ): ProcedureDefinition<TParameters>
  privateProc(name: string, build?: (proc: Procedure) => void): Procedure
  func<TReturnType extends PlsqlType | string = PlsqlType | string>(
    name: string,
    returnType: TReturnType | OdbTypeDescriptor<TReturnType>,
    build?: (fn: PlsqlFunction<TReturnType>) => void,
  ): PlsqlFunction<TReturnType>
  privateFunc<TReturnType extends PlsqlType | string = PlsqlType | string>(
    name: string,
    returnType: TReturnType | OdbTypeDescriptor<TReturnType>,
    build?: (fn: PlsqlFunction<TReturnType>) => void,
  ): PlsqlFunction<TReturnType>
  privateConstant<TType extends PlsqlType | string>(
    name: string,
    type: TType | OdbTypeDescriptor<TType>,
    source: string | { value: PlsqlExpressionValue },
  ): PlsqlExpression<TType>
  privateVariable<TType extends PlsqlType | string>(
    name: string,
    type: TType | OdbTypeDescriptor<TType>,
  ): LocalVar<TType>
  subtype<TName extends string>(
    name: TName,
    type: OdbTypeDescriptor<PlsqlType | string>,
    range?: readonly [number, number],
  ): OdbTypeDescriptor<TName>
  call<TMemberName extends keyof TMembers>(
    member: TMemberName,
    ...args: PlsqlRenderable[]
  ): PackageMemberReturnValue<TMembers[TMemberName]>
  procedure<TMemberName extends keyof TMembers>(member: TMemberName): TMembers[TMemberName]
  application(): OdbApplication
  toSQLUp(options?: PackageSqlOptions): string
  toSQLDown(options?: PackageSqlOptions): string
}

export class PackageImpl<
  TMembers extends Record<string, PackageMemberDefinition> = Record<string, never>,
> {
  private _procedures: ProcedureDefinition<any>[] = []
  private _functions: PlsqlFunction<any>[] = []
  private _privateProcedures: Procedure[] = []
  private _privateFunctions: PlsqlFunction<any>[] = []
  private _privateConstants: PrivateConstantNode[] = []
  private _privateVariables: LocalVarNode[] = []
  private _subtypes: SubtypeNode[] = []
  private _memberLookup: Record<string, PackageMemberDefinition> = {}

  /**
   * Marks this artifact for blue/green deployment. The migration layer creates
   * the package under a colored physical name and repoints a stable synonym,
   * so live callers (ORDS handlers, jobs) are never blocked by a recompile.
   */
  readonly isBlueGreen = true as const

  constructor(
    readonly name: string,
    private readonly serviceDefaults: OdbPackageOptions = {},
  ) {}

  /** Public (synonym) name callers use — the stable identity across colors. */
  get objectName(): string {
    return this.name
  }

  private registerInvoker(alias: string, member: PackageMemberDefinition): void {
    this._memberLookup[alias] = member
    this._memberLookup[alias.toUpperCase()] = member
    Object.defineProperty(this, alias, {
      value: (...args: PlsqlRenderable[]) => this.invoke(alias, ...args),
      configurable: true,
      enumerable: true,
      writable: false,
    })
  }

  private invoke(
    alias: string,
    ...args: PlsqlRenderable[]
  ): PackageMemberReturnValue<PackageMemberDefinition> {
    const member = this._memberLookup[alias] ?? this._memberLookup[alias.toUpperCase()]
    if (!member) {
      throw new Error(`Unknown package member: ${alias}`)
    }

    const renderedArgs = args.map(renderPlsql)
    const rendered = renderedArgs.join(', ')
    if (!(member instanceof PlsqlFunction)) {
      const cursors: Record<string, OrdsResultColumnNode[]> = {}
      member.cursorColumnsByPosition().forEach((columns, index) => {
        const arg = renderedArgs[index]
        if (columns && arg !== undefined) cursors[arg.toUpperCase()] = columns
      })
      return new PlsqlStatement(
        `${this.name}.${member.name}(${rendered})`,
        Object.keys(cursors).length > 0 ? cursors : undefined,
        member.cursorPaginationsForArguments(renderedArgs),
      ) as PackageMemberReturnValue<PackageMemberDefinition>
    }
    return new PlsqlExpression(
      member.returnType,
      `${this.name}.${member.name}(${rendered})`,
    ) as PackageMemberReturnValue<PackageMemberDefinition>
  }

  proc<TParameters extends ProcedureParameters>(
    name: string,
    parameters: TParameters,
    build: (context: ProcedureBuildContext<TParameters>) => void,
  ): ProcedureDefinition<TParameters> {
    const procedure = new Procedure(name, this.serviceDefaults)
    const definition = new ProcedureDefinition(procedure, procedure.parameters(parameters))
    procedure.body((body) => build({ params: definition.parameters, body }))
    this._procedures.push(definition)
    return definition
  }

  privateProc(name: string, build?: (proc: Procedure) => void): Procedure {
    const p = new Procedure(name)
    build?.(p)
    this._privateProcedures.push(p)
    return p
  }

  func<TReturnType extends PlsqlType | string = PlsqlType | string>(
    name: string,
    returnType: TReturnType | OdbTypeDescriptor<TReturnType>,
    build?: (fn: PlsqlFunction<TReturnType>) => void,
  ): PlsqlFunction<TReturnType> {
    const definition = typeof returnType === 'object' ? returnType : { type: returnType }
    const f = new PlsqlFunction(name, definition.type, { length: definition.length })
    build?.(f)
    this._functions.push(f)
    return f
  }

  privateFunc<TReturnType extends PlsqlType | string = PlsqlType | string>(
    name: string,
    returnType: TReturnType | OdbTypeDescriptor<TReturnType>,
    build?: (fn: PlsqlFunction<TReturnType>) => void,
  ): PlsqlFunction<TReturnType> {
    const definition = typeof returnType === 'object' ? returnType : { type: returnType }
    const f = new PlsqlFunction(name, definition.type, { length: definition.length })
    build?.(f)
    this._privateFunctions.push(f)
    return f
  }

  /**
   * Declare a body-private constant from a named SQL-generation substitution
   * or an inline `{ value }` literal/expression.
   */
  privateConstant<TType extends PlsqlType | string>(
    name: string,
    type: TType | OdbTypeDescriptor<TType>,
    source: string | { value: PlsqlExpressionValue },
  ): PlsqlExpression<TType> {
    const definition = typeof type === 'object' ? type : { type }
    this._privateConstants.push({
      name,
      type: definition.type,
      length: definition.length,
      substitution: typeof source === 'string' ? source : undefined,
      value:
        typeof source === 'string'
          ? undefined
          : isPlsqlValue(source.value)
            ? source.value.toSQL()
            : renderPlsqlLiteral(source.value),
    })
    return new PlsqlExpression(definition.type, name)
  }

  privateVariable<TType extends PlsqlType | string>(
    name: string,
    type: TType | OdbTypeDescriptor<TType>,
  ): LocalVar<TType> {
    const definition = typeof type === 'object' ? type : { type }
    const variable = new LocalVar(name, definition.type, { length: definition.length })
    this._privateVariables.push(variable.toNode())
    return variable
  }

  subtype<TName extends string>(
    name: TName,
    type: OdbTypeDescriptor<PlsqlType | string>,
    range?: readonly [number, number],
  ): OdbTypeDescriptor<TName> {
    if (!/^[A-Za-z][A-Za-z0-9_$#]*$/.test(name)) {
      throw new Error(`subtype: invalid subtype name ${name}.`)
    }
    if (range && (!range.every(Number.isInteger) || range[0] > range[1])) {
      throw new Error('subtype: range must contain ordered integer bounds.')
    }
    if (this._subtypes.some((subtype) => subtype.name.toUpperCase() === name.toUpperCase())) {
      throw new Error(`subtype: duplicate subtype ${name}.`)
    }
    this._subtypes.push({ name, type: emitPlsqlType(type.type, type), range })
    return { type: name }
  }

  /**
   * Build a typed call expression to a member of this package, e.g.
   * `pck_api_settings.get_value('APP_VERSION')`. The return type is inferred
   * from the declared function (defaults to VARCHAR2). Callers reference the
   * package by name and rely on definer rights for schema resolution.
   *
   * @example
   * body.query(
   *   odbQuery().selectFrom('dual').select(settings.call('get_value', odbLiteral('APP_VERSION'))).into(pVersion))
   */
  call<TMemberName extends keyof TMembers>(
    member: TMemberName,
    ...args: PlsqlRenderable[]
  ): PackageMemberReturnValue<TMembers[TMemberName]> {
    return this.invoke(member as string, ...args) as PackageMemberReturnValue<TMembers[TMemberName]>
  }

  procedure<TMemberName extends keyof TMembers>(member: TMemberName): TMembers[TMemberName] {
    return this._memberLookup[member as string] as TMembers[TMemberName]
  }

  application(): OdbApplication {
    return {
      kind: 'package',
      name: this.name,
      procedures: this._procedures.map((procedure) => procedure.toNode()),
      functions: this._functions.map((f) => f.toNode()),
      privateProcedures: this._privateProcedures.map((p) => p.toNode()),
      privateFunctions: this._privateFunctions.map((f) => f.toNode()),
      privateConstants: this._privateConstants.map((constant) => ({ ...constant })),
      privateVariables: this._privateVariables.map((variable) => ({ ...variable })),
      subtypes: this._subtypes.map((subtype) => ({ ...subtype })),
    }
  }

  toSQLUp(options: PackageSqlOptions = {}): string {
    return emitApplicationSql(this, options)
  }

  toSQLDown(options: PackageSqlOptions = {}): string {
    const name = qualifyName(options.physicalName ?? this.name, options.schema)
    return [
      `BEGIN`,
      `  EXECUTE IMMEDIATE 'DROP PACKAGE ${name}';`,
      `EXCEPTION WHEN OTHERS THEN`,
      `  IF SQLCODE != -4043 THEN RAISE; END IF;`,
      `END;`,
      `/`,
    ].join('\n')
  }
}

/** Emit package specification and body SQL from a plain application contract. */
export function emitApplicationSql(
  application: ApplicationLike,
  options: PackageSqlOptions = {},
): string {
  const node = applicationNode(application)
  return [emitPackageSpec(node, options), '/', emitPackageBody(node, options), '/'].join('\n')
}

// ── SQL emission ──────────────────────────────────────────────────────────────

function qualifyName(name: string, schema?: string): string {
  return schema ? `${schema}.${name}` : name
}

function emitPackageSpec(pkg: OdbApplication, options: PackageSqlOptions = {}): string {
  const identifier = options.physicalName ?? pkg.name
  const name = qualifyName(identifier, options.schema)
  const orReplace = options.orReplace !== false ? 'OR REPLACE ' : ''
  const lines: string[] = [`CREATE ${orReplace}PACKAGE ${name} AS`]

  for (const subtype of pkg.subtypes ?? []) {
    const range = subtype.range ? ` RANGE ${subtype.range[0]}..${subtype.range[1]}` : ''
    lines.push(`  SUBTYPE ${subtype.name} IS ${subtype.type}${range};`)
  }

  for (const proc of pkg.procedures) {
    lines.push(`  ${routineSignature(proc)};`)
  }

  for (const fn of pkg.functions) {
    lines.push(`  ${routineSignature(fn)};`)
  }

  lines.push(`END ${identifier};`)
  return lines.join('\n')
}

function emitPackageBody(pkg: OdbApplication, options: PackageSqlOptions = {}): string {
  const identifier = options.physicalName ?? pkg.name
  const name = qualifyName(identifier, options.schema)
  const orReplace = options.orReplace !== false ? 'OR REPLACE ' : ''
  const lines: string[] = [`CREATE ${orReplace}PACKAGE BODY ${name} AS`]

  for (const constant of pkg.privateConstants ?? []) {
    const value =
      constant.substitution !== undefined
        ? options.substitutions?.[constant.substitution]
        : undefined
    const renderedValue =
      constant.value ?? (value === undefined ? undefined : renderPlsqlLiteral(value))
    if (renderedValue === undefined) {
      throw new Error(`Package ${pkg.name}: missing substitution ${constant.substitution}.`)
    }
    lines.push(
      `  ${constant.name} CONSTANT ${emitPlsqlType(constant.type, { length: constant.length })} := ${renderedValue};`,
    )
  }

  for (const variable of pkg.privateVariables ?? []) {
    lines.push(`  ${emitLocalVarDecl(variable)}`)
  }

  emitRoutineDeclarations(lines, pkg.privateProcedures, pkg.privateFunctions, '  ')

  for (const proc of pkg.privateProcedures ?? []) {
    lines.push(emitProcedureImpl(proc))
  }

  for (const fn of pkg.privateFunctions ?? []) {
    lines.push(emitFunctionImpl(fn))
  }

  for (const proc of pkg.procedures) {
    lines.push(emitProcedureImpl(proc))
  }

  for (const fn of pkg.functions) {
    lines.push(emitFunctionImpl(fn))
  }

  lines.push(`END ${identifier};`)
  return lines.join('\n')
}

function emitProcedureImpl(proc: ProcedureNode): string {
  return emitProcedureImplAt(proc, '  ')
}

function routineSignature(routine: ProcedureNode | FunctionNode): string {
  const params = routine.params.map(emitParamDef).join(', ')
  const name = `${routine.name}${params ? `(${params})` : ''}`
  return routine.kind === 'procedure'
    ? `PROCEDURE ${name}`
    : `FUNCTION ${name} RETURN ${emitParamType(routine.returnType)}`
}

function emitRoutineDeclarations(
  lines: string[],
  procedures: ProcedureNode[] | undefined,
  functions: FunctionNode[] | undefined,
  indent: string,
): void {
  for (const routine of [...(procedures ?? []), ...(functions ?? [])]) {
    lines.push(`${indent}${routineSignature(routine)};`)
  }
}

function emitBodyDeclarations(lines: string[], body: ProcedureBodyNode, indent: string): void {
  for (const decl of body.declarations) lines.push(`${indent}${emitLocalVarDecl(decl)}`)
  for (const exception of body.exceptions ?? []) {
    lines.push(`${indent}${exception.name} EXCEPTION;`)
    lines.push(`${indent}PRAGMA EXCEPTION_INIT(${exception.name}, ${exception.number});`)
  }
  emitRoutineDeclarations(lines, body.localProcedures, body.localFunctions, indent)
  for (const proc of body.localProcedures ?? []) lines.push(emitProcedureImplAt(proc, indent))
  for (const fn of body.localFunctions ?? []) lines.push(emitFunctionImplAt(fn, indent))
}

function emitProcedureImplAt(proc: ProcedureNode, indent: string): string {
  const sig = `${indent}${routineSignature(proc)} IS`

  if (!proc.body) {
    return [sig, `${indent}BEGIN`, `${indent}  NULL;`, `${indent}END ${proc.name};`].join('\n')
  }

  const lines: string[] = [sig]

  if (proc.autonomous) lines.push(`${indent}  PRAGMA AUTONOMOUS_TRANSACTION;`)

  emitBodyDeclarations(lines, proc.body, `${indent}  `)

  lines.push(`${indent}BEGIN`)
  lines.push(...emitStatementBlock(proc.body.statements, `${indent}  `))
  emitExceptionSection(lines, proc.body.exceptionHandlers, indent)
  lines.push(`${indent}END ${proc.name};`)
  return lines.join('\n')
}

function emitFunctionImpl(fn: FunctionNode): string {
  return emitFunctionImplAt(fn, '  ')
}

function emitFunctionImplAt(fn: FunctionNode, indent: string): string {
  const sig = `${indent}${routineSignature(fn)} IS`

  if (!fn.body) {
    return [sig, `${indent}BEGIN`, `${indent}  RETURN NULL;`, `${indent}END ${fn.name};`].join('\n')
  }

  const lines: string[] = [sig]

  emitBodyDeclarations(lines, fn.body, `${indent}  `)

  lines.push(`${indent}BEGIN`)

  if (fn.body.statements.length === 0) {
    lines.push(`${indent}  RETURN NULL;`)
  } else {
    lines.push(...emitStatementBlock(fn.body.statements, `${indent}  `))
  }

  emitExceptionSection(lines, fn.body.exceptionHandlers, indent)
  lines.push(`${indent}END ${fn.name};`)
  return lines.join('\n')
}

/** Build a SQL*Plus-compatible anonymous block using typed declarations and statements. */
export function odbBlock(build: (body: ProcedureBody) => void): string {
  const body = new ProcedureBody()
  build(body)
  return `${emitAnonymousBlock(body.toNode())}\n/`
}

/** Build an anonymous block suitable for embedding as a procedure statement. */
export function odbBlockStatement(build: (body: ProcedureBody) => void): PlsqlStatement {
  const body = new ProcedureBody()
  build(body)
  return new PlsqlStatement(emitAnonymousBlock(body.toNode(), false))
}

function emitAnonymousBlock(body: ProcedureBodyNode, terminate = true): string {
  const lines: string[] = []
  emitBodyDeclarations(lines, body, '  ')
  if (lines.length > 0) lines.unshift('DECLARE')
  lines.push('BEGIN', ...emitStatementBlock(body.statements, '  '))
  emitExceptionSection(lines, body.exceptionHandlers, '')
  lines.push(terminate ? 'END;' : 'END')
  return lines.join('\n')
}

function validateSavepointName(name: string): void {
  if (!/^[A-Za-z][A-Za-z0-9_$#]{0,127}$/.test(name))
    throw new Error('Savepoint name must be a valid Oracle identifier of up to 128 characters.')
}

/** Emit a block of statements at the given indent, or `NULL;` when empty. */
function emitStatementBlock(statements: StatementNode[], indent: string): string[] {
  if (statements.length === 0) return [`${indent}NULL;`]
  return statements.flatMap((stmt) => emitStatement(stmt, indent))
}

/** Append an `EXCEPTION` section when the body declares any handlers. */
function emitExceptionSection(
  lines: string[],
  handlers: ExceptionHandlerNode[] | undefined,
  indent: string,
): void {
  if (!handlers || handlers.length === 0) return
  lines.push(`${indent}EXCEPTION`)
  for (const handler of handlers) {
    lines.push(`${indent}  WHEN ${handler.when} THEN`)
    lines.push(...emitStatementBlock(handler.statements, `${indent}    `))
  }
}

function emitStatement(stmt: StatementNode, indent: string): string[] {
  switch (stmt.kind) {
    case 'assign':
      return [`${indent}${stmt.target} := ${stmt.value};`]
    case 'return':
      return [stmt.value !== undefined ? `${indent}RETURN ${stmt.value};` : `${indent}RETURN;`]
    case 'null':
      return [`${indent}NULL;`]
    case 'commit':
      return [`${indent}COMMIT;`]
    case 'rollback':
      return [`${indent}ROLLBACK${stmt.savepoint ? ` TO ${stmt.savepoint}` : ''};`]
    case 'savepoint':
      return [`${indent}SAVEPOINT ${stmt.name};`]
    case 'raise':
      return [`${indent}RAISE${stmt.exception ? ` ${stmt.exception}` : ''};`]
    case 'raise-application-error':
      return [`${indent}raise_application_error(${stmt.number}, ${stmt.message});`]
    case 'call':
    case 'query':
      return [`${indent}${stmt.sql};`]
    case 'open-for':
      return [`${indent}OPEN ${stmt.cursor} FOR ${stmt.query};`]
    case 'raw':
      return [`${indent}${stmt.sql.trimEnd().endsWith(';') ? stmt.sql : `${stmt.sql};`}`]
    case 'if': {
      const lines: string[] = []
      stmt.branches.forEach((branch, index) => {
        lines.push(`${indent}${index === 0 ? 'IF' : 'ELSIF'} ${branch.condition} THEN`)
        lines.push(...emitStatementBlock(branch.statements, `${indent}  `))
      })
      if (stmt.elseStatements) {
        lines.push(`${indent}ELSE`)
        lines.push(...emitStatementBlock(stmt.elseStatements, `${indent}  `))
      }
      lines.push(`${indent}END IF;`)
      return lines
    }
    case 'for-range':
      return [
        `${indent}FOR ${stmt.index} IN ${stmt.from}..${stmt.to} LOOP`,
        ...emitStatementBlock(stmt.statements, `${indent}  `),
        `${indent}END LOOP;`,
      ]
    case 'while':
      return [
        `${indent}WHILE ${stmt.condition} LOOP`,
        ...emitStatementBlock(stmt.statements, `${indent}  `),
        `${indent}END LOOP;`,
      ]
    case 'for-query':
      return [
        `${indent}FOR ${stmt.record} IN (${stmt.query}) LOOP`,
        ...emitStatementBlock(stmt.statements, `${indent}  `),
        `${indent}END LOOP;`,
      ]
    case 'block': {
      const lines = [`${indent}BEGIN`, ...emitStatementBlock(stmt.statements, `${indent}  `)]
      emitExceptionSection(lines, stmt.exceptionHandlers, indent)
      lines.push(`${indent}END;`)
      return lines
    }
    case 'case': {
      const lines = [`${indent}CASE`]
      for (const branch of stmt.branches) {
        lines.push(`${indent}  WHEN ${branch.condition} THEN`)
        lines.push(...emitStatementBlock(branch.statements, `${indent}    `))
      }
      if (stmt.elseStatements) {
        lines.push(`${indent}  ELSE`)
        lines.push(...emitStatementBlock(stmt.elseStatements, `${indent}    `))
      }
      lines.push(`${indent}END CASE;`)
      return lines
    }
  }
}

// ── Factory ───────────────────────────────────────────────────────────────────

export const odbPackage: {
  <TMembers extends Record<string, PackageMemberDefinition>>(
    name: string,
    build?: (pkg: PackageImpl<any>) => TMembers | void,
  ): Package<TMembers>
  <TMembers extends Record<string, PackageMemberDefinition>>(
    name: string,
    options: OdbPackageOptions,
    build?: (pkg: PackageImpl<any>) => TMembers | void,
  ): Package<TMembers>
} = function <TMembers extends Record<string, PackageMemberDefinition>>(
  name: string,
  optionsOrBuild?: OdbPackageOptions | ((pkg: PackageImpl<any>) => TMembers | void),
  build?: (pkg: PackageImpl<any>) => TMembers | void,
): Package<TMembers> {
  const options = typeof optionsOrBuild === 'function' ? {} : (optionsOrBuild ?? {})
  const packageBuild = typeof optionsOrBuild === 'function' ? optionsOrBuild : build
  const pkg = new PackageImpl<TMembers>(name, options)
  const result = packageBuild?.(pkg)

  if (result && typeof result === 'object') {
    for (const [key, member] of Object.entries(result)) {
      pkg['registerInvoker'](key, member as PackageMemberDefinition)
    }
  }

  return pkg as unknown as Package<TMembers>
}
