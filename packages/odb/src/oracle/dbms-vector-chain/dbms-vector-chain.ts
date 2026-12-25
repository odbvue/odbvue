import { PlsqlExpression, renderPlsql, type PlsqlRenderable } from '../../schema/attribute.js'

/** Oracle Text document extraction through DBMS_VECTOR_CHAIN. */
export const odbDbmsVectorChain = {
  toText(data: PlsqlRenderable, options: { plaintext?: boolean } = {}): PlsqlExpression<'CLOB'> {
    const plaintext = options.plaintext === false ? 'false' : 'true'
    return new PlsqlExpression(
      'CLOB',
      `DBMS_VECTOR_CHAIN.UTL_TO_TEXT(${renderPlsql(data)}, JSON('{"plaintext":"${plaintext}","format":"BINARY"}'))`,
    )
  },
}
