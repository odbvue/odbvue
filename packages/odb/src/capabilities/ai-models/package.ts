import { cond, odbLiteral, type PlsqlReference } from '../../schema/attribute.js'
import { odbPackage, odbType, type ProcedureBody } from '../../schema/package.js'
import { odbQuery } from '../../query/index.js'
import { odbDbmsCloud, odbDbmsLob, odbDbmsVector, odbOracle, odbZip } from '../../oracle/index.js'
import { aiModelCatalog, aiModels } from './tables.js'
import { defineHuggingFaceMetadataRequest } from './huggingface/http.js'
import { defineHuggingFaceDiscovery } from './huggingface/discovery.js'
import { defineHuggingFaceInstallation } from './huggingface/installation.js'

/** Validate an Oracle model name and a credential-free Object Storage artifact URL. */
export function validateModelInstallRequest(
  body: ProcedureBody,
  modelName: PlsqlReference,
  uri: PlsqlReference,
  extension: 'onnx' | 'zip',
) {
  body.ifThen(
    cond.or([
      cond.isNull(modelName),
      cond.not(cond.regexpLike(modelName, '^[A-Za-z][A-Za-z0-9_$#]{0,122}$', 'c')),
    ]),
    (invalid) => invalid.invalid('AI_MODEL_NAME_INVALID', 'modelName'),
  )
  body.ifThen(
    cond.or([
      cond.isNull(uri),
      cond.not(
        cond.regexpLike(
          uri,
          `^https://([a-z0-9-]+[.])*objectstorage[.][a-z0-9-]+[.](oraclecloud[.]com|oci[.]customer-oci[.]com)/[^[:space:]?#]*[.]${extension}$`,
          'i',
        ),
      ),
    ]),
    (invalid) => invalid.invalid('AI_MODEL_URI_INVALID', 'uri'),
  )
}

export const odbAIModels = odbPackage('pck_ai_models', (pkg) => {
  const huggingFaceMetadata = defineHuggingFaceMetadataRequest(pkg)
  const huggingFace = defineHuggingFaceDiscovery(pkg, huggingFaceMetadata)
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
    ({ params: { after, limit, items }, body }) => {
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
          .paginate({ cursor: after, limit }),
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
      validateModelInstallRequest(body, modelName, uri, 'onnx')
      body.block((load) => {
        load.call(odbDbmsVector.loadCloudModel(odbOracle.upper(modelName), uri))
        load.whenOthers((failed) =>
          failed.raiseApplicationError(
            -20001,
            odbLiteral(
              'ONNX model installation failed; check the model, database grants and network access',
            ),
          ),
        )
      })
    },
  )

  const installZip = pkg.proc(
    'install_zip',
    {
      in: {
        modelName: odbType.string(123),
        uri: odbType.string(4000),
        entryName: odbType.string(255),
      },
    },
    ({ params: { modelName, uri, entryName }, body }) => {
      const { archive, model, entries } = body.variables({
        archive: odbType.blob(),
        model: odbType.blob(),
        entries: odbZip.entriesType,
      })
      const maxBytes = 1610612736
      validateModelInstallRequest(body, modelName, uri, 'zip')
      body.ifThen(
        cond.or([
          cond.isNull(entryName),
          cond.not(cond.regexpLike(entryName, '^[A-Za-z0-9_.-]+[.]onnx$', 'i')),
        ]),
        (invalid) => invalid.invalid('AI_MODEL_ENTRY_INVALID'),
      )
      body.block((load) => {
        load.set(archive, odbDbmsCloud.getObject(uri, maxBytes))
        load.ifThen(
          cond.or([cond.isNull(archive), cond.gt(odbDbmsLob.getLength(archive), maxBytes)]),
          (invalid) => invalid.invalid('AI_MODEL_ARCHIVE_TOO_LARGE'),
        )
        load.set(entries, odbZip.entries(archive))
        load.ifThen(cond.eq(odbZip.contains(entries, entryName), false), (missing) =>
          missing.invalid('AI_MODEL_ARCHIVE_ENTRY_MISSING'),
        )
        load.ifThen(
          cond.or([
            cond.lte(odbZip.uncompressedLength(entries, entryName), 0),
            cond.gt(odbZip.uncompressedLength(entries, entryName), maxBytes),
          ]),
          (invalid) => invalid.invalid('AI_MODEL_TOO_LARGE'),
        )
        load.set(model, odbZip.file(archive, entries, entryName))
        load.ifThen(
          cond.or([
            cond.isNull(model),
            cond.ne(odbDbmsLob.getLength(model), odbZip.uncompressedLength(entries, entryName)),
          ]),
          (invalid) => invalid.invalid('AI_MODEL_ARCHIVE_INVALID'),
        )
        load.call(odbDbmsVector.loadModel(odbOracle.upper(modelName), model))
        for (const lob of [model, archive]) {
          load.ifThen(cond.eq(odbDbmsLob.isTemporary(lob), 1), (temporary) =>
            temporary.call(odbDbmsLob.freeTemporary(lob)),
          )
        }
        load.whenOthers((failed) =>
          failed.raiseApplicationError(
            -20001,
            odbLiteral(
              'ONNX archive installation failed; check the model, database grants and network access',
            ),
          ),
        )
      })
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

  const { installHuggingFace, installHuggingFaceFrom } = defineHuggingFaceInstallation(
    pkg,
    huggingFaceMetadata,
    embed,
  )

  return {
    listCatalog,
    install,
    installZip,
    installHuggingFace,
    installHuggingFaceFrom,
    resolveHuggingFace: huggingFace.resolve,
    searchHuggingFace: huggingFace.search,
    refreshHuggingFace: huggingFace.refresh,
    embed,
  }
})
