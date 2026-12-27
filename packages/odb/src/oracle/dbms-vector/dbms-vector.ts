import {
  PlsqlExpression,
  PlsqlStatement,
  renderPlsql,
  type PlsqlRenderable,
} from '../../schema/attribute.js'

/** Typed model-loading and removal operations provided by DBMS_VECTOR. */
export const odbDbmsVector = {
  column(table: string, name: string): PlsqlExpression<'VECTOR'> {
    const identifier = /^[A-Za-z][A-Za-z0-9_$#]*$/
    if (!identifier.test(table) || !identifier.test(name)) {
      throw new Error('Invalid vector column identifier')
    }
    return new PlsqlExpression('VECTOR', `${table}.${name}`)
  },

  toVector(value: PlsqlRenderable): PlsqlExpression<'VECTOR'> {
    return new PlsqlExpression('VECTOR', `TO_VECTOR(${renderPlsql(value)})`)
  },

  distance(
    left: PlsqlRenderable,
    right: PlsqlRenderable,
    metric: 'COSINE' | 'EUCLIDEAN' | 'DOT',
  ): PlsqlExpression<'NUMBER'> {
    return new PlsqlExpression(
      'NUMBER',
      `VECTOR_DISTANCE(${renderPlsql(left)}, ${renderPlsql(right)}, ${metric})`,
    )
  },

  dropModel(modelName: PlsqlRenderable): PlsqlStatement {
    return new PlsqlStatement(
      `DBMS_VECTOR.DROP_ONNX_MODEL(model_name => ${renderPlsql(modelName)}, force => FALSE)`,
    )
  },

  loadModel(modelName: PlsqlRenderable, model: PlsqlRenderable): PlsqlStatement {
    return new PlsqlStatement(
      `DBMS_VECTOR.LOAD_ONNX_MODEL(model_name => ${renderPlsql(modelName)}, model_data => ${renderPlsql(model)})`,
    )
  },

  loadCloudModel(modelName: PlsqlRenderable, uri: PlsqlRenderable): PlsqlStatement {
    return new PlsqlStatement(
      `DBMS_VECTOR.LOAD_ONNX_MODEL_CLOUD(model_name => ${renderPlsql(modelName)}, credential => NULL, uri => ${renderPlsql(uri)})`,
    )
  },
}
