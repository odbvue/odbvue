import { describe, expect, it } from 'vitest'
import { odbOracleText } from '../../src/oracle/index.js'
import { odbLiteral } from '../../src/schema/attribute.js'
import { odbTable } from '../../src/schema/table.js'

describe('Oracle Text builders', () => {
  const chunks = odbTable('chunks', (table) => ({
    id: table.guid().primaryKey(),
    content: table.clob().notNull(),
  }))

  it('grants direct package execution to a validated schema', () => {
    const grant = odbOracleText.grantExecute()
    expect(grant.toSQLUp({ schema: 'APP' })).toBe('GRANT EXECUTE ON CTXSYS.CTX_DDL TO APP;')
    expect(grant.toSQLDown()).toBe('')
    expect(() => grant.toSQLUp()).toThrow('require a schema')
    expect(() => grant.toSQLUp({ schema: 'APP; DROP USER APP' })).toThrow()
  })

  it('creates a schema-qualified multilingual context index and preference', () => {
    expect(odbOracleText.worldLexer('text_lexer').toSQLUp({ schema: 'APP' })).toContain(
      "CTXSYS.CTX_DDL.SET_ATTRIBUTE('APP.text_lexer', 'PRINTJOINS', '_-')",
    )
    const index = odbOracleText.contextIndex('text_idx', chunks, chunks.content, 'text_lexer')
    expect(index.toSQLUp({ schema: 'APP' })).toBe(
      "CREATE INDEX APP.text_idx ON APP.chunks (content) INDEXTYPE IS CTXSYS.CONTEXT PARAMETERS ('LEXER APP.text_lexer STOPLIST CTXSYS.EMPTY_STOPLIST');",
    )
    expect(index.toSQLDown({ schema: 'APP' })).toBe('DROP INDEX APP.text_idx;')
  })

  it('rejects unsafe identifiers and unrelated columns', () => {
    const other = odbTable('other', (table) => ({ content: table.clob() }))
    expect(() => odbOracleText.worldLexer("x'bad")).toThrow()
    expect(() => odbOracleText.contextIndex('idx', chunks, other.content, 'lexer')).toThrow()
    expect(() => odbOracleText.contextIndex('idx', chunks, chunks.id, 'lexer')).toThrow()
    expect(() => odbOracleText.score(0)).toThrow()
  })

  it('renders score, contains and synchronization without dynamic SQL', () => {
    expect(odbOracleText.contains(chunks.content, odbLiteral("{rock'n'roll}")).toSQL()).toBe(
      "CONTAINS(content, '{rock''n''roll}', 1)",
    )
    expect(odbOracleText.score().toSQL()).toBe('SCORE(1)')
    expect(odbOracleText.syncIndex(odbLiteral('APP.idx')).toSQL()).toBe(
      "CTXSYS.CTX_DDL.SYNC_INDEX(idx_name => 'APP.idx')",
    )
  })
})
