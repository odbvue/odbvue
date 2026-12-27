import {
  PlsqlExpression,
  PlsqlStatement,
  renderPlsql,
  type PlsqlRenderable,
} from '../../schema/attribute.js'

/** Oracle Text document extraction through DBMS_VECTOR_CHAIN. */
export const odbDbmsVectorChain = {
  toText(data: PlsqlRenderable, options: { plaintext?: boolean } = {}): PlsqlExpression<'CLOB'> {
    const plaintext = options.plaintext === false ? 'false' : 'true'
    return new PlsqlExpression(
      'CLOB',
      `DBMS_VECTOR_CHAIN.UTL_TO_TEXT(${renderPlsql(data)}, JSON('{"plaintext":"${plaintext}","format":"BINARY"}'))`,
    )
  },

  chunks(
    data: PlsqlRenderable,
    options: {
      by: PlsqlRenderable
      max: PlsqlRenderable
      overlap: PlsqlRenderable
      split: PlsqlRenderable
      normalize: PlsqlRenderable
      limit: PlsqlRenderable
      vocabulary?: PlsqlRenderable
    },
  ): { readonly name: string } {
    const params = [
      ['by', options.by],
      ['max', options.max],
      ['overlap', options.overlap],
      ['split', options.split],
      ['normalize', options.normalize],
      ['limit', options.limit],
    ]
    if (options.vocabulary !== undefined) params.push(['vocabulary', options.vocabulary])
    const jsonOptions = options.vocabulary === undefined ? '' : ' ABSENT ON NULL'
    const values = params.map(([key, value]) => `'${key}' VALUE ${renderPlsql(value)}`).join(', ')
    return {
      name: `TABLE(DBMS_VECTOR_CHAIN.UTL_TO_CHUNKS(${renderPlsql(data)}, JSON_OBJECT(${values}${jsonOptions} RETURNING JSON)))`,
    }
  },

  createVocabulary(options: {
    tableName: PlsqlRenderable
    columnName: PlsqlRenderable
    vocabularyName: PlsqlRenderable
    format: PlsqlRenderable
    cased: boolean
  }): PlsqlStatement {
    return new PlsqlStatement(
      `DBMS_VECTOR_CHAIN.CREATE_VOCABULARY(JSON_OBJECT('table_name' VALUE ${renderPlsql(options.tableName)}, 'column_name' VALUE ${renderPlsql(options.columnName)}, 'vocabulary_name' VALUE ${renderPlsql(options.vocabularyName)}, 'format' VALUE ${renderPlsql(options.format)}, 'cased' VALUE JSON('${options.cased ? 'true' : 'false'}') RETURNING JSON))`,
    )
  },
}
