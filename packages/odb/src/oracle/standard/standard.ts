import {
  plsqlExpr,
  PlsqlExpression,
  renderPlsql,
  type PlsqlBooleanExpression,
  type PlsqlRenderable,
  type PlsqlType,
} from '../../schema/attribute.js'

function arg(value: PlsqlRenderable | number): string {
  return typeof value === 'number' ? String(value) : renderPlsql(value)
}

function call<T extends string>(
  type: T,
  fn: string,
  args: (PlsqlRenderable | number)[],
): PlsqlExpression<T> {
  return new PlsqlExpression(type, `${fn}(${args.map(arg).join(', ')})`)
}

export type RegexpSubstrOptions = {
  position?: PlsqlRenderable | number
  occurrence?: PlsqlRenderable | number
  matchParameter?: PlsqlRenderable
  subexpression?: PlsqlRenderable | number
}

export type JsonValueOptions = {
  length?: number
  errorOnError?: boolean
  nullOnEmpty?: boolean
}

/** Typed expressions for Oracle SQL built-in functions and pseudocolumns. */
export const odbOracle = {
  /** Use a typed single-column query as a scalar SQL expression. */
  scalarSubquery<T extends PlsqlType>(type: T, query: { toSQL(): string }): PlsqlExpression<T> {
    return new PlsqlExpression(type, `(${query.toSQL()})`)
  },

  /** Concatenate ordered values, truncating rather than failing when the SQL result is too long. */
  listAgg(value: PlsqlRenderable, separator: PlsqlRenderable): PlsqlExpression<'VARCHAR2'> {
    const expression = renderPlsql(value)
    return new PlsqlExpression(
      'VARCHAR2',
      `LISTAGG(${expression}, ${renderPlsql(separator)} ON OVERFLOW TRUNCATE '...' WITH COUNT) WITHIN GROUP (ORDER BY ${expression})`,
    )
  },

  rowNumberOrdered(
    order: readonly { expression: PlsqlRenderable; direction?: 'asc' | 'desc' }[],
    partition?: PlsqlRenderable,
  ): PlsqlExpression<'NUMBER'> {
    if (
      !order.length ||
      order.some((item) => item.direction && !['asc', 'desc'].includes(item.direction))
    ) {
      throw new Error('rowNumberOrdered requires valid ordering')
    }
    const partitionSql = partition ? `PARTITION BY ${renderPlsql(partition)} ` : ''
    return new PlsqlExpression(
      'NUMBER',
      `ROW_NUMBER() OVER (${partitionSql}ORDER BY ${order.map((item) => `${renderPlsql(item.expression)} ${(item.direction ?? 'asc').toUpperCase()}`).join(', ')})`,
    )
  },

  rowNumber(
    partition: PlsqlRenderable,
    order: readonly PlsqlRenderable[],
  ): PlsqlExpression<'NUMBER'> {
    if (order.length === 0) throw new Error('rowNumber requires an ordering')
    return new PlsqlExpression(
      'NUMBER',
      `ROW_NUMBER() OVER (PARTITION BY ${renderPlsql(partition)} ORDER BY ${order.map(renderPlsql).join(', ')})`,
    )
  },

  /** SQL-only JSON merge-patch expression returning CLOB; use with SELECT INTO, not assignment. */
  jsonMergePatch(value: PlsqlRenderable, patch: PlsqlRenderable): PlsqlExpression<'CLOB'> {
    return new PlsqlExpression(
      'CLOB',
      `JSON_MERGEPATCH(${renderPlsql(value)}, ${renderPlsql(patch)} RETURNING CLOB)`,
    )
  },

  /** Read a JSON scalar as VARCHAR2, optionally bounding its length and rejecting errors. */
  jsonValue(
    value: PlsqlRenderable,
    path: PlsqlRenderable,
    options: JsonValueOptions = {},
  ): PlsqlExpression<'VARCHAR2'> {
    if (
      options.length !== undefined &&
      (!Number.isInteger(options.length) || options.length < 1 || options.length > 32767)
    ) {
      throw new Error('odbOracle.jsonValue: length must be an integer from 1 to 32767.')
    }
    const returning = options.length === undefined ? '' : ` RETURNING VARCHAR2(${options.length})`
    const errors = options.errorOnError ? ' ERROR ON ERROR' : ''
    const empty = options.nullOnEmpty ? ' NULL ON EMPTY' : ''
    return new PlsqlExpression(
      'VARCHAR2',
      `JSON_VALUE(${renderPlsql(value)}, ${renderPlsql(path)}${returning}${errors}${empty})`,
    )
  },

  /** `RAWTOHEX(<raw>)` -> VARCHAR2 */
  rawToHex(value: PlsqlRenderable): PlsqlExpression<'VARCHAR2'> {
    return call('VARCHAR2', 'RAWTOHEX', [value])
  },

  /** `HEXTORAW(<hex>)` -> RAW */
  hexToRaw(value: PlsqlRenderable): PlsqlExpression<'RAW'> {
    return call('RAW', 'HEXTORAW', [value])
  },

  /** `SQL%ROWCOUNT`: rows affected by the most recent SQL statement in PL/SQL. */
  rowCount(): PlsqlExpression<'PLS_INTEGER'> {
    return new PlsqlExpression('PLS_INTEGER', 'SQL%ROWCOUNT')
  },

  /** `SYS_GUID()` -> RAW */
  sysGuid(): PlsqlExpression<'RAW'> {
    return new PlsqlExpression('RAW', 'SYS_GUID()')
  },

  /** `SYSTIMESTAMP` -> TIMESTAMP */
  sysTimestamp(): PlsqlExpression<'TIMESTAMP'> {
    return new PlsqlExpression('TIMESTAMP', 'SYSTIMESTAMP')
  },

  /** Current instant as a timezone-less UTC TIMESTAMP. */
  utcNow(): PlsqlExpression<'TIMESTAMP'> {
    return new PlsqlExpression('TIMESTAMP', 'SYS_EXTRACT_UTC(SYSTIMESTAMP)')
  },

  /** `SYS_CONTEXT(<namespace>, <parameter>[, <length>])` -> VARCHAR2 */
  sysContext(
    namespace: PlsqlRenderable,
    parameter: PlsqlRenderable,
    length?: PlsqlRenderable | number,
  ): PlsqlExpression<'VARCHAR2'> {
    return call(
      'VARCHAR2',
      'SYS_CONTEXT',
      length === undefined ? [namespace, parameter] : [namespace, parameter, length],
    )
  },

  /** `LOWER(<value>)` -> VARCHAR2 */
  lower(value: PlsqlRenderable): PlsqlExpression<'VARCHAR2'> {
    return call('VARCHAR2', 'LOWER', [value])
  },

  /** `UPPER(<value>)` -> VARCHAR2 */
  upper(value: PlsqlRenderable): PlsqlExpression<'VARCHAR2'> {
    return call('VARCHAR2', 'UPPER', [value])
  },

  /** `STANDARD_HASH(<value>, <algorithm>)` -> VARCHAR2 */
  standardHash(value: PlsqlRenderable, algorithm: PlsqlRenderable): PlsqlExpression<'VARCHAR2'> {
    return call('VARCHAR2', 'STANDARD_HASH', [value, algorithm])
  },

  /** `TRIM(<value>)` -> VARCHAR2 */
  trim(value: PlsqlRenderable): PlsqlExpression<'VARCHAR2'> {
    return call('VARCHAR2', 'TRIM', [value])
  },

  /** `LENGTH(<value>)` -> NUMBER */
  length(value: PlsqlRenderable): PlsqlExpression<'NUMBER'> {
    return call('NUMBER', 'LENGTH', [value])
  },

  lengthb(value: PlsqlRenderable): PlsqlExpression<'NUMBER'> {
    return call('NUMBER', 'LENGTHB', [value])
  },

  /** `LENGTH2(<value>)` counts UTF-16 code units. */
  length2(value: PlsqlRenderable): PlsqlExpression<'NUMBER'> {
    return call('NUMBER', 'LENGTH2', [value])
  },

  /** `LENGTH4(<value>)` counts Unicode code points. */
  length4(value: PlsqlRenderable): PlsqlExpression<'NUMBER'> {
    return call('NUMBER', 'LENGTH4', [value])
  },

  /** `SUBSTR(<value>, <position>[, <length>])` -> VARCHAR2 */
  substr(
    value: PlsqlRenderable,
    position: PlsqlRenderable | number,
    length?: PlsqlRenderable | number,
  ): PlsqlExpression<'VARCHAR2'> {
    return call(
      'VARCHAR2',
      'SUBSTR',
      length === undefined ? [value, position] : [value, position, length],
    )
  },

  /** Unicode code point substring, without splitting surrogate pairs. */
  substr4(
    value: PlsqlRenderable,
    position: PlsqlRenderable | number,
    length?: PlsqlRenderable | number,
  ): PlsqlExpression<'VARCHAR2'> {
    return call(
      'VARCHAR2',
      'SUBSTR4',
      length === undefined ? [value, position] : [value, position, length],
    )
  },

  /** Character substring of a CLOB, retaining CLOB semantics. */
  substrClob(
    value: PlsqlRenderable,
    position: PlsqlRenderable | number,
    length?: PlsqlRenderable | number,
  ): PlsqlExpression<'CLOB'> {
    return call(
      'CLOB',
      'SUBSTR',
      length === undefined ? [value, position] : [value, position, length],
    )
  },

  /** Byte-bounded substring, including negative positions for diagnostic tails. */
  substrb(
    value: PlsqlRenderable,
    position: PlsqlRenderable | number,
    length?: PlsqlRenderable | number,
  ): PlsqlExpression<'VARCHAR2'> {
    return call(
      'VARCHAR2',
      'SUBSTRB',
      length === undefined ? [value, position] : [value, position, length],
    )
  },

  /** `INSTR(<value>, <search>[, <position>[, <occurrence>]])` -> NUMBER */
  instr(
    value: PlsqlRenderable,
    search: PlsqlRenderable,
    position?: PlsqlRenderable | number,
    occurrence?: PlsqlRenderable | number,
  ): PlsqlExpression<'NUMBER'> {
    const args: (PlsqlRenderable | number)[] = [value, search]
    if (position !== undefined) args.push(position)
    if (occurrence !== undefined) args.push(occurrence)
    return call('NUMBER', 'INSTR', args)
  },

  /** `INSTR4` reports positions in Unicode code points. */
  instr4(
    value: PlsqlRenderable,
    search: PlsqlRenderable,
    position?: PlsqlRenderable | number,
  ): PlsqlExpression<'NUMBER'> {
    const args: (PlsqlRenderable | number)[] = [value, search]
    if (position !== undefined) args.push(position)
    return call('NUMBER', 'INSTR4', args)
  },

  /** `TRANSLATE(<value>, <from>, <to>)` -> VARCHAR2; characters in `from` without a `to` counterpart are removed. */
  translate(
    value: PlsqlRenderable,
    from: PlsqlRenderable,
    to: PlsqlRenderable,
  ): PlsqlExpression<'VARCHAR2'> {
    return call('VARCHAR2', 'TRANSLATE', [value, from, to])
  },

  /** `RPAD(<value>, <length>, <pad>)` -> VARCHAR2 */
  rpad(
    value: PlsqlRenderable,
    length: PlsqlRenderable | number,
    pad: PlsqlRenderable,
  ): PlsqlExpression<'VARCHAR2'> {
    return call('VARCHAR2', 'RPAD', [value, length, pad])
  },

  lpad(
    value: PlsqlRenderable,
    length: PlsqlRenderable | number,
    pad: PlsqlRenderable,
  ): PlsqlExpression<'VARCHAR2'> {
    return call('VARCHAR2', 'LPAD', [value, length, pad])
  },

  /** `MOD(<value>, <divisor>)` -> NUMBER */
  mod(
    value: PlsqlRenderable | number,
    divisor: PlsqlRenderable | number,
  ): PlsqlExpression<'NUMBER'> {
    return call('NUMBER', 'MOD', [value, divisor])
  },

  ceil(value: PlsqlRenderable): PlsqlExpression<'NUMBER'> {
    return call('NUMBER', 'CEIL', [value])
  },

  floor(value: PlsqlRenderable | number): PlsqlExpression<'NUMBER'> {
    return call('NUMBER', 'FLOOR', [value])
  },

  power(
    base: PlsqlRenderable | number,
    exponent: PlsqlRenderable | number,
  ): PlsqlExpression<'NUMBER'> {
    return call('NUMBER', 'POWER', [base, exponent])
  },

  bitAnd(
    left: PlsqlRenderable | number,
    right: PlsqlRenderable | number,
  ): PlsqlExpression<'NUMBER'> {
    return call('NUMBER', 'BITAND', [left, right])
  },

  /** UTC seconds since the Unix epoch, discarding timestamp subseconds. */
  utcEpochSeconds(value: PlsqlRenderable): PlsqlExpression<'NUMBER'> {
    return new PlsqlExpression(
      'NUMBER',
      `(CAST(SYS_EXTRACT_UTC(${renderPlsql(value)}) AS DATE) - DATE '1970-01-01') * 86400`,
    )
  },

  /** Numeric `TRUNC(<value>[, <places>])` -> NUMBER; not the date overload. */
  trunc(
    value: PlsqlRenderable | number,
    places?: PlsqlRenderable | number,
  ): PlsqlExpression<'NUMBER'> {
    return call('NUMBER', 'TRUNC', places === undefined ? [value] : [value, places])
  },

  replace(
    value: PlsqlRenderable,
    search: PlsqlRenderable,
    replacement: PlsqlRenderable,
  ): PlsqlExpression<'VARCHAR2'> {
    return call('VARCHAR2', 'REPLACE', [value, search, replacement])
  },

  rtrim(value: PlsqlRenderable, characters: PlsqlRenderable): PlsqlExpression<'VARCHAR2'> {
    return call('VARCHAR2', 'RTRIM', [value, characters])
  },

  toClob(value: PlsqlRenderable): PlsqlExpression<'CLOB'> {
    return call('CLOB', 'TO_CLOB', [value])
  },

  toBlob(value: PlsqlRenderable): PlsqlExpression<'BLOB'> {
    return call('BLOB', 'TO_BLOB', [value])
  },

  emptyClob(): PlsqlExpression<'CLOB'> {
    return call('CLOB', 'EMPTY_CLOB', [])
  },

  emptyBlob(): PlsqlExpression<'BLOB'> {
    return call('BLOB', 'EMPTY_BLOB', [])
  },

  nlsCharsetId(value: PlsqlRenderable): PlsqlExpression<'INTEGER'> {
    return call('INTEGER', 'NLS_CHARSET_ID', [value])
  },

  toChar(
    value: PlsqlRenderable,
    format?: PlsqlRenderable,
    nls?: PlsqlRenderable,
  ): PlsqlExpression<'VARCHAR2'> {
    const args = [value]
    if (format !== undefined) args.push(format)
    if (nls !== undefined) args.push(nls)
    return call('VARCHAR2', 'TO_CHAR', args)
  },

  atTimeZone(value: PlsqlRenderable, zone: PlsqlRenderable): PlsqlExpression<'TIMESTAMP'> {
    return new PlsqlExpression(
      'TIMESTAMP',
      `(${renderPlsql(value)} AT TIME ZONE ${renderPlsql(zone)})`,
    )
  },

  sqlerrm(): PlsqlExpression<'VARCHAR2'> {
    return new PlsqlExpression('VARCHAR2', 'SQLERRM')
  },

  /** Counts rows without an argument, or non-null values of an expression. */
  count(value?: PlsqlRenderable): PlsqlExpression<'NUMBER'> {
    return value === undefined
      ? new PlsqlExpression('NUMBER', 'COUNT(*)')
      : call('NUMBER', 'COUNT', [value])
  },
  countDistinct(value: PlsqlRenderable): PlsqlExpression<'NUMBER'> {
    return new PlsqlExpression('NUMBER', `COUNT(DISTINCT ${renderPlsql(value)})`)
  },

  /** `CHR(<code>)` -> VARCHAR2 */
  chr(code: PlsqlRenderable | number): PlsqlExpression<'VARCHAR2'> {
    return call('VARCHAR2', 'CHR', [code])
  },

  /** `NVL(<value>, <fallback>)` retains the first argument's type. */
  nvl<T extends PlsqlType | string>(
    value: import('../../schema/attribute.js').PlsqlValue<T>,
    fallback: PlsqlRenderable,
  ): PlsqlExpression<T> {
    return call(value.type, 'NVL', [value, fallback])
  },

  interval: {
    days(value: PlsqlRenderable | number): PlsqlExpression<'INTERVAL DAY TO SECOND'> {
      return plsqlExpr.interval(value, 'DAY')
    },
    seconds(value: PlsqlRenderable | number): PlsqlExpression<'INTERVAL DAY TO SECOND'> {
      return plsqlExpr.interval(value, 'SECOND')
    },
  },

  plus<T extends PlsqlType | string>(
    left: import('../../schema/attribute.js').PlsqlValue<T>,
    right: PlsqlRenderable | number,
  ): PlsqlExpression<T> {
    return plsqlExpr.add(left, right)
  },

  minus(
    left: PlsqlRenderable | number,
    right: PlsqlRenderable | number,
  ): PlsqlExpression<'NUMBER'> {
    return plsqlExpr.subtract(left, right)
  },

  caseWhen<T extends PlsqlType | string>(
    condition: PlsqlBooleanExpression,
    whenTrue: PlsqlRenderable,
    whenFalse: PlsqlRenderable,
    type: T,
  ): PlsqlExpression<T> {
    return new PlsqlExpression(
      type,
      `CASE WHEN ${condition.toSQL()} THEN ${renderPlsql(whenTrue)} ELSE ${renderPlsql(whenFalse)} END`,
    )
  },

  /** `TO_NUMBER(<value>)` -> NUMBER */
  toNumber(
    value: PlsqlRenderable,
    format?: PlsqlRenderable,
    nls?: PlsqlRenderable,
  ): PlsqlExpression<'NUMBER'> {
    const args = [value]
    if (format !== undefined) args.push(format)
    if (nls !== undefined) {
      if (format === undefined) throw new Error('odbOracle.toNumber: nls requires a format.')
      args.push(nls)
    }
    return call('NUMBER', 'TO_NUMBER', args)
  },

  /** `REGEXP_REPLACE(<source>, <pattern>[, <replace>[, <position>[, <occurrence>[, <match_parameter>]]]])` -> VARCHAR2 */
  regexpReplace(
    source: PlsqlRenderable,
    pattern: PlsqlRenderable,
    replace?: PlsqlRenderable,
    position?: PlsqlRenderable | number,
    occurrence?: PlsqlRenderable | number,
    matchParameter?: PlsqlRenderable,
  ): PlsqlExpression<'VARCHAR2'> {
    const args: (PlsqlRenderable | number)[] = [source, pattern]
    if (replace !== undefined) args.push(replace)
    if (position !== undefined) args.push(position)
    if (occurrence !== undefined) args.push(occurrence)
    if (matchParameter !== undefined) args.push(matchParameter)
    return call('VARCHAR2', 'REGEXP_REPLACE', args)
  },

  /** `REGEXP_SUBSTR(<source>, <pattern>[, options])` -> VARCHAR2 */
  regexpSubstr(
    source: PlsqlRenderable,
    pattern: PlsqlRenderable,
    options: RegexpSubstrOptions = {},
  ): PlsqlExpression<'VARCHAR2'> {
    const args: (PlsqlRenderable | number)[] = [source, pattern]
    if (options.position !== undefined) args.push(options.position)
    if (options.occurrence !== undefined) args.push(options.occurrence)
    if (options.matchParameter !== undefined) args.push(options.matchParameter)
    if (options.subexpression !== undefined) args.push(options.subexpression)
    return call('VARCHAR2', 'REGEXP_SUBSTR', args)
  },

  /** `NULL`, for optional Oracle function arguments. */
  null(): PlsqlExpression<'VARCHAR2'> {
    return new PlsqlExpression('VARCHAR2', 'NULL')
  },
}
