import { describe, expect, it } from 'vitest'
import { odbDbmsVector } from '../../src/oracle/index.js'
import { odbLiteral } from '../../src/schema/attribute.js'
import { odbPackage, odbType } from '../../src/schema/package.js'

describe('typed ONNX model removal', () => {
  it('preserves qualified model names and safely renders literals without forcing removal', () => {
    expect(odbDbmsVector.dropModel(odbLiteral("APP.MODEL'NAME")).toSQL()).toBe(
      "DBMS_VECTOR.DROP_ONNX_MODEL(model_name => 'APP.MODEL''NAME', force => FALSE)",
    )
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
