import {
  odbLiteral,
  PlsqlExpression,
  PlsqlStatement,
  renderPlsql,
  type PlsqlRenderable,
} from '../../schema/attribute.js'
import type { Column } from '../../schema/column.js'
import type { Table } from '../../schema/table.js'

function identifier(value: string): string {
  if (!/^[A-Za-z][A-Za-z0-9_$#]{0,127}$/.test(value)) {
    throw new Error('Invalid Oracle Text identifier')
  }
  return value
}

function qualified(schema: string | undefined, name: string): string {
  return schema ? `${identifier(schema)}.${identifier(name)}` : identifier(name)
}

function scoreLabel(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 99) {
    throw new Error('Oracle Text score label must be an integer from 1 to 99')
  }
  return value
}

export const odbOracleText = {
  grantExecute() {
    return {
      toSQLUp({ schema }: { schema?: string } = {}) {
        if (!schema) throw new Error('Oracle Text grants require a schema')
        return `GRANT EXECUTE ON CTXSYS.CTX_DDL TO ${identifier(schema)};`
      },
      toSQLDown() {
        return ''
      },
    }
  },

  worldLexer(name: string) {
    identifier(name)
    return {
      toSQLUp({ schema }: { schema?: string } = {}) {
        const preference = odbLiteral(qualified(schema, name)).toSQL()
        return [
          'BEGIN',
          `  CTXSYS.CTX_DDL.CREATE_PREFERENCE(${preference}, 'WORLD_LEXER');`,
          `  CTXSYS.CTX_DDL.SET_ATTRIBUTE(${preference}, 'PRINTJOINS', '_-');`,
          'END;',
          '/',
        ].join('\n')
      },
      toSQLDown({ schema }: { schema?: string } = {}) {
        return `BEGIN\n  CTXSYS.CTX_DDL.DROP_PREFERENCE(${odbLiteral(qualified(schema, name)).toSQL()});\nEND;\n/`
      },
    }
  },

  contextIndex(
    name: string,
    table: Table<any>,
    column: Pick<Column, 'toNode' | 'typeReference'>,
    lexer: string,
  ) {
    identifier(name)
    identifier(table.name)
    identifier(lexer)
    const node = column.toNode()
    identifier(node.name)
    if (
      !['string', 'clob'].includes(node.type) ||
      column.typeReference() !== `${table.name}.${node.name}%TYPE`
    ) {
      throw new Error('Oracle Text index requires a string or CLOB column owned by the table')
    }
    return {
      toSQLUp({ schema }: { schema?: string } = {}) {
        const params = odbLiteral(
          `LEXER ${qualified(schema, lexer)} STOPLIST CTXSYS.EMPTY_STOPLIST`,
        ).toSQL()
        return `CREATE INDEX ${qualified(schema, name)} ON ${qualified(schema, table.name)} (${node.name}) INDEXTYPE IS CTXSYS.CONTEXT PARAMETERS (${params});`
      },
      toSQLDown({ schema }: { schema?: string } = {}) {
        return `DROP INDEX ${qualified(schema, name)};`
      },
    }
  },

  contains(column: PlsqlRenderable, query: PlsqlRenderable, label = 1): PlsqlExpression<'NUMBER'> {
    return new PlsqlExpression(
      'NUMBER',
      `CONTAINS(${renderPlsql(column)}, ${renderPlsql(query)}, ${scoreLabel(label)})`,
    )
  },

  score(label = 1): PlsqlExpression<'NUMBER'> {
    return new PlsqlExpression('NUMBER', `SCORE(${scoreLabel(label)})`)
  },

  syncIndex(name: PlsqlRenderable): PlsqlStatement {
    return new PlsqlStatement(`CTXSYS.CTX_DDL.SYNC_INDEX(idx_name => ${renderPlsql(name)})`)
  },
}
