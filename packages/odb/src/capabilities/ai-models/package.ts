import { cond, odbLiteral } from '../../schema/attribute.js'
import { odbPackage, odbType } from '../../schema/package.js'
import { odbQuery } from '../../query/index.js'
import { odbOracle } from '../../oracle/index.js'
import { aiModelCatalog, aiModels } from './tables.js'

export const odbAIModels = odbPackage('pck_ai_models', (pkg) => {
  const listCatalog = pkg.proc(
    'list_catalog',
    {
      in: { after: odbType.json(), limit: odbType.integer() },
      out: { items: odbType.resultset() },
    },
    ({ params: { after, limit, items }, body }) => {
      body.openFor(
        items,
        odbQuery()
          .selectFrom(aiModelCatalog)
          .select([
            aiModelCatalog.modelName,
            aiModelCatalog.algorithm,
            aiModelCatalog.miningFunction,
          ])
          .where(cond.eq(aiModelCatalog.algorithm, odbLiteral('ONNX')))
          .orderBy(aiModelCatalog.modelName, 'asc')
          .paginate({ cursor: after, limit }),
      )
    },
  )

  pkg.proc(
    'list_registered',
    {
      in: { after: odbType.json(), limit: odbType.integer() },
      out: { items: odbType.resultset() },
    },
    ({ params: { after: _after, limit, items }, body }) => {
      body.openFor(
        items,
        odbQuery()
          .selectFrom(aiModels)
          .select([
            aiModels.id,
            aiModels.modelLabel,
            aiModels.modelName,
            aiModels.sourceUri,
            aiModels.status,
            aiModels.dimensions,
            aiModels.createdAt,
            aiModels.updatedAt,
          ])
          .orderBy(aiModels.modelLabel, 'asc')
          .orderBy(aiModels.id, 'asc')
          .limit(limit),
      )
    },
  )

  pkg.proc(
    'register_model',
    {
      in: {
        name: odbType.string(128),
        modelName: odbType.string(128),
        sourceUri: odbType.string(4000),
      },
      out: { id: odbType.guid() },
    },
    ({ params: { name, modelName, sourceUri, id }, body }) => {
      body.set(id, odbOracle.lower(odbOracle.rawToHex(odbOracle.sysGuid())))
      body.insertInto(aiModels, {
        id,
        modelLabel: name,
        modelName,
        sourceUri,
        status: 'AVAILABLE',
      })
    },
  )

  const install = pkg.proc(
    'install_model',
    { in: { modelName: odbType.string(123), uri: odbType.string(4000) } },
    ({ params: { modelName, uri }, body }) => {
      body.raw(`IF ${modelName.toSQL()} IS NULL OR NOT REGEXP_LIKE(${modelName.toSQL()}, '^[A-Za-z][A-Za-z0-9_$#]{0,122}$', 'c') THEN
        RAISE_APPLICATION_ERROR(-20001, 'Invalid model name');
      END IF;
      IF ${uri.toSQL()} IS NULL OR NOT REGEXP_LIKE(${uri.toSQL()}, '^https://([a-z0-9-]+[.])*objectstorage[.][a-z0-9-]+[.](oraclecloud[.]com|oci[.]customer-oci[.]com)/[^[:space:]?#]*[.]onnx$', 'i') THEN
        RAISE_APPLICATION_ERROR(-20001, 'Model URI must be an Oracle Object Storage HTTPS ONNX URL');
      END IF;
      BEGIN
        DBMS_VECTOR.LOAD_ONNX_MODEL_CLOUD(model_name => UPPER(${modelName.toSQL()}), credential => NULL, uri => ${uri.toSQL()});
      EXCEPTION WHEN OTHERS THEN
        RAISE_APPLICATION_ERROR(-20001, 'ONNX model installation failed; check the model, database grants and network access');
      END;`)
    },
  )

  const embed = pkg.proc(
    'embed',
    {
      in: { modelName: odbType.string(123), text: odbType.clob() },
      out: { embedding: odbType.clob() },
    },
    ({ params: { modelName, text, embedding }, body }) => {
      body.raw(`SELECT FROM_VECTOR(
        DBMS_VECTOR_CHAIN.UTL_TO_EMBEDDING(
          ${text.toSQL()}, JSON_OBJECT('provider' VALUE 'database', 'model' VALUE ${modelName.toSQL()} RETURNING JSON)
        ) RETURNING CLOB
      ) INTO ${embedding.toSQL()} FROM dual;`)
    },
  )

  return { listCatalog, install, embed }
})
