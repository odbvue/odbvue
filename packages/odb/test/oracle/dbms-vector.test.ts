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

  describe('typed document extraction', () => {
    it('renders binary plain text and HTML extraction with safe arguments', () => {
      expect(odbDbmsVectorChain.toText(odbLiteral("a'b")).toSQL()).toBe(
        `DBMS_VECTOR_CHAIN.UTL_TO_TEXT('a''b', JSON('{"plaintext":"true","format":"BINARY"}'))`,
      )
      expect(odbDbmsVectorChain.toText(odbLiteral('x'), { plaintext: false }).toSQL()).toBe(
        `DBMS_VECTOR_CHAIN.UTL_TO_TEXT('x', JSON('{"plaintext":"false","format":"BINARY"}'))`,
      )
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
