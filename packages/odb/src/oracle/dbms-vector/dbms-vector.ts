import { PlsqlStatement, renderPlsql, type PlsqlRenderable } from '../../schema/attribute.js'

/** Typed model-loading and removal operations provided by DBMS_VECTOR. */
export const odbDbmsVector = {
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
