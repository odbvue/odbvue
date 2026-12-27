import { describe, expect, it } from 'vitest'
import { odbDbmsVector, odbDbmsVectorChain } from '../../src/oracle/index.js'
import { odbLiteral } from '../../src/schema/attribute.js'
import { odbPackage, odbType } from '../../src/schema/package.js'

describe('typed ONNX model removal', () => {
  it('preserves qualified model names and safely renders literals without forcing removal', () => {
    expect(odbDbmsVector.dropModel(odbLiteral("APP.MODEL'NAME")).toSQL()).toBe(
      "DBMS_VECTOR.DROP_ONNX_MODEL(model_name => 'APP.MODEL''NAME', force => FALSE)",
    )
  })

  it('renders typed vector distances', () => {
    expect(
      odbDbmsVector
        .distance(
          odbDbmsVector.toVector(odbLiteral('[1,2]')),
          odbDbmsVector.toVector(odbLiteral('[3,4]')),
          'COSINE',
        )
        .toSQL(),
    ).toBe("VECTOR_DISTANCE(TO_VECTOR('[1,2]'), TO_VECTOR('[3,4]'), COSINE)")
    expect(odbDbmsVector.column('v', 'embedding').toSQL()).toBe('v.embedding')
    expect(() => odbDbmsVector.column('v; DROP TABLE x', 'embedding')).toThrow()
  })

  describe('typed document extraction', () => {
    it('renders binary plain text and HTML extraction with safe arguments', () => {
      expect(odbDbmsVectorChain.toText(odbLiteral("a'b")).toSQL()).toBe(
        `DBMS_VECTOR_CHAIN.UTL_TO_TEXT('a''b', JSON('{"plaintext":"true","format":"BINARY"}'))`,
      )
      expect(odbDbmsVectorChain.toText(odbLiteral('x'), { plaintext: false }).toSQL()).toBe(
        `DBMS_VECTOR_CHAIN.UTL_TO_TEXT('x', JSON('{"plaintext":"false","format":"BINARY"}'))`,
      )
    })

    it('renders Oracle chunking options as typed JSON values', () => {
      expect(
        odbDbmsVectorChain.chunks(odbLiteral('text'), {
          by: odbLiteral('words'),
          max: odbLiteral(160),
          overlap: odbLiteral(24),
          split: odbLiteral('sentence'),
          normalize: odbLiteral('all'),
          limit: odbLiteral(4000),
        }).name,
      ).toBe(
        "TABLE(DBMS_VECTOR_CHAIN.UTL_TO_CHUNKS('text', JSON_OBJECT('by' VALUE 'words', 'max' VALUE 160, 'overlap' VALUE 24, 'split' VALUE 'sentence', 'normalize' VALUE 'all', 'limit' VALUE 4000 RETURNING JSON)))",
      )
      expect(
        odbDbmsVectorChain.chunks(odbLiteral('text'), {
          by: odbLiteral('vocabulary'),
          max: odbLiteral(160),
          overlap: odbLiteral(24),
          split: odbLiteral('sentence'),
          normalize: odbLiteral('none'),
          limit: odbLiteral(4000),
          vocabulary: odbLiteral('E5_VOCAB'),
        }).name,
      ).toContain("'vocabulary' VALUE 'E5_VOCAB' ABSENT ON NULL RETURNING JSON")
      expect(
        odbDbmsVectorChain
          .createVocabulary({
            tableName: odbLiteral('APP.VOCAB_STAGE'),
            columnName: odbLiteral('TOKEN'),
            vocabularyName: odbLiteral('APP.E5_VOCAB'),
            format: odbLiteral('xlm'),
            cased: true,
          })
          .toSQL(),
      ).toContain("'cased' VALUE JSON('true') RETURNING JSON")
    })
  })

  it('composes model removal with typed procedure parameters and exception propagation', () => {
    const pkg = odbPackage('model_cleanup', (builder) => ({
      remove: builder.proc(
        'remove_model',
        { in: { modelName: odbType.string(123) } },
        ({ params: { modelName }, body }) => body.call(odbDbmsVector.dropModel(modelName)),
      ),
    }))
    const sql = pkg.toSQLUp()
    expect(sql).toContain(
      'DBMS_VECTOR.DROP_ONNX_MODEL(model_name => p_model_name, force => FALSE);',
    )
    expect(sql).not.toContain('EXCEPTION')
  })
})
