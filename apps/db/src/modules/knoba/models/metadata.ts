import {
  cond,
  aiModelCatalog,
  odbJson,
  odbLiteral,
  odbOracle,
  odbQuery,
  odbSettings,
  odbType,
  plsqlExpr,
  type Package,
} from '@odbvue/odb'
import { knbModelCatalog, knbModelInstalls, miningModelObjects } from '../schema.js'
import { registerChunkingHelpers } from '../chunking.js'
import type { KnobaProcedure } from '../services.js'

export function registerModelHelpers(pkg: Pick<Package, 'proc'>): {
  incompleteModelInstall: (model: typeof aiModelCatalog.modelName) => ReturnType<typeof cond.exists>
  modelPrefixes: KnobaProcedure
  validateEmbedding: KnobaProcedure
  modelInputLimit: KnobaProcedure
  modelTokenizer: KnobaProcedure
  tokenBudget: KnobaProcedure
  modelObject: KnobaProcedure
  requireInstalledModel: KnobaProcedure
} {
  const incompleteModelInstall = (
    model: typeof aiModelCatalog.modelName,
  ): ReturnType<typeof cond.exists> => {
    const installation = knbModelInstalls.as('pending_install')
    return cond.exists(
      odbQuery()
        .selectFrom(installation)
        .select(installation.modelName)
        .where(cond.eq(installation.modelName, model))
        .where(cond.ne(installation.status, 'INSTALLED')),
    )
  }
  const modelPrefixes = pkg.proc(
    'model_prefixes',
    {
      in: { modelName: odbType.string(128) },
      out: { passage: odbType.string(64), query: odbType.string(64) },
    },
    ({ params: { modelName, passage, query }, body }) => {
      const { configured, values, prefixes } = body.variables({
        configured: odbType.clob(),
        values: odbJson.object,
        prefixes: odbJson.object,
      })
      body.block((lookup) => {
        lookup.query(
          odbQuery()
            .selectFrom(knbModelCatalog)
            .select([knbModelCatalog.passagePrefix, knbModelCatalog.queryPrefix])
            .into(passage, query)
            .where(cond.eq(knbModelCatalog.modelName, modelName)),
        )
        lookup.when('NO_DATA_FOUND', (missing) => missing.set(passage, null).set(query, null))
      })
      odbSettings.readStoredValue(body, { id: 'KNOBA_MODEL_PREFIXES', into: configured })
      body.set(values, odbJson.parse(configured))
      body.call(odbJson.onError(values, odbLiteral(1)))
      body.ifThen(cond.eq(odbJson.has(values, modelName), true), (override) => {
        override.set(prefixes, odbJson.asObject(odbJson.get(values, modelName)))
        override.ifThen(cond.isNull(prefixes), (invalid) =>
          invalid.raiseApplicationError(-20001, odbLiteral('Invalid model prefix metadata')),
        )
        override.call(odbJson.onError(prefixes, odbLiteral(1)))
        override.set(passage, odbJson.getString(prefixes, odbLiteral('passage')))
        override.set(query, odbJson.getString(prefixes, odbLiteral('query')))
        override.ifThen(
          cond.or([cond.regexpLike(passage, '[[:cntrl:]]'), cond.regexpLike(query, '[[:cntrl:]]')]),
          (invalid) =>
            invalid.raiseApplicationError(-20001, odbLiteral('Invalid model prefix metadata')),
        )
      })
    },
  )
  const validateEmbedding = pkg.proc(
    'validate_embedding',
    {
      in: {
        modelName: odbType.string(128),
        embedding: odbType.clob(),
        expected: odbType.number(),
      },
      out: { dimensions: odbType.number() },
    },
    ({ params: { modelName, embedding, expected, dimensions }, body }) => {
      const { array, catalogDimensions } = body.variables({
        array: odbJson.array,
        catalogDimensions: odbType.number(),
      })
      body.ifThen(cond.isNull(embedding), (invalid) =>
        invalid.raiseApplicationError(-20001, odbLiteral('Model returned an empty embedding')),
      )
      body.set(array, odbJson.parseArray(embedding))
      body.set(dimensions, odbJson.getSize(array))
      body.block((lookup) => {
        lookup.query(
          odbQuery()
            .selectFrom(knbModelCatalog)
            .select(knbModelCatalog.dimensions)
            .into(catalogDimensions)
            .where(cond.eq(knbModelCatalog.modelName, modelName)),
        )
        lookup.when('NO_DATA_FOUND', (missing) => {
          missing.block((custom) => {
            custom.query(
              odbQuery()
                .selectFrom(knbModelInstalls)
                .select(knbModelInstalls.dimensions)
                .into(catalogDimensions)
                .where(cond.eq(knbModelInstalls.modelName, modelName))
                .where(cond.eq(knbModelInstalls.status, 'INSTALLED')),
            )
            custom.when('NO_DATA_FOUND', (unknown) => unknown.set(catalogDimensions, null))
          })
        })
      })
      body.ifThen(
        cond.or([
          cond.lte(dimensions, 0),
          cond.and([cond.isNotNull(catalogDimensions), cond.ne(dimensions, catalogDimensions)]),
          cond.and([cond.isNotNull(expected), cond.ne(dimensions, expected)]),
        ]),
        (invalid) =>
          invalid.raiseApplicationError(-20001, odbLiteral('Embedding dimensions mismatch')),
      )
    },
  )
  const { modelTokenizer, tokenBudget } = registerChunkingHelpers(pkg)
  const modelInputLimit = pkg.proc(
    'model_input_limit',
    { in: { modelName: odbType.string(128) }, out: { maxBytes: odbType.number() } },
    ({ params: { modelName, maxBytes }, body }) => {
      const { configured, values, vocabularyName, maxInputTokens, sourceKind } = body.variables({
        configured: odbType.clob(),
        values: odbJson.object,
        vocabularyName: odbType.string(128),
        maxInputTokens: odbType.number(),
        sourceKind: odbType.string(16),
      })
      odbSettings.readStoredValue(body, { id: 'KNOBA_MODEL_MAX_INPUT_BYTES', into: configured })
      body.set(values, odbJson.parse(configured))
      body.call(odbJson.onError(values, odbLiteral(1)))
      body.set(maxBytes, null)
      body.ifThen(
        cond.eq(odbJson.has(values, modelName), true),
        (override) => override.set(maxBytes, odbJson.getNumber(values, modelName)),
        (catalog) => {
          catalog.block((lookup) => {
            lookup.query(
              odbQuery()
                .selectFrom(knbModelCatalog)
                .select([knbModelCatalog.maxInputBytes, knbModelCatalog.sourceKind])
                .into(maxBytes, sourceKind)
                .where(cond.eq(knbModelCatalog.modelName, modelName)),
            )
            lookup.when('NO_DATA_FOUND', (missing) => missing.set(maxBytes, null))
          })
          catalog.ifThen(cond.isNull(maxBytes), (fallback) => {
            fallback.call(modelTokenizer.invoke(modelName, vocabularyName, maxInputTokens))
            fallback.ifThen(
              cond.and([
                cond.isNull(vocabularyName),
                cond.ne(odbOracle.nvl(sourceKind, odbLiteral('OCI')), 'HUGGINGFACE'),
              ]),
              (missing) =>
                missing.raiseApplicationError(
                  -20001,
                  plsqlExpr.concat(
                    'Configure a matching vocabulary and token budget or an explicit input byte limit for model ',
                    modelName,
                    '.',
                  ),
                ),
            )
            fallback.ifThen(
              cond.eq(odbJson.has(values, odbLiteral('*')), true),
              (configuredDefault) =>
                configuredDefault.set(maxBytes, odbJson.getNumber(values, odbLiteral('*'))),
              (defaultLimit) => defaultLimit.set(maxBytes, 512),
            )
          })
        },
      )
      body.ifThen(
        cond.or([
          cond.isNull(maxBytes),
          cond.lt(maxBytes, 1),
          cond.gt(maxBytes, 4000),
          cond.ne(maxBytes, odbOracle.trunc(maxBytes)),
        ]),
        (invalid) =>
          invalid.raiseApplicationError(
            -20001,
            plsqlExpr.concat(
              'Invalid input byte limit for model ',
              modelName,
              ' (KNOBA_MODEL_MAX_INPUT_BYTES overrides, catalog limit, and default must be integers 1-4000).',
            ),
          ),
      )
    },
  )
  const modelObject = pkg.proc(
    'model_object',
    { in: { modelName: odbType.string(128) }, out: { objectId: odbType.number() } },
    ({ params: { modelName, objectId }, body }) => {
      body.query(
        odbQuery()
          .selectFrom(miningModelObjects)
          .select(miningModelObjects.objectId)
          .into(objectId)
          .where(cond.eq(miningModelObjects.objectName, modelName))
          .where(cond.eq(miningModelObjects.objectType, 'MINING MODEL')),
      )
      body.when('NO_DATA_FOUND', (missing) =>
        missing.raiseApplicationError(-20001, odbLiteral('Installed model identity not found')),
      )
    },
  )
  const requireInstalledModel = pkg.proc(
    'require_installed_model',
    { in: { modelName: odbType.string(128) } },
    ({ params: { modelName }, body }) => {
      const { count } = body.variables({ count: odbType.integer() })
      body.ifThen(cond.isNull(modelName), (missing) =>
        missing.raiseApplicationError(
          -20001,
          odbLiteral(
            'No indexing model is configured. Install and select an active model before indexing.',
          ),
        ),
      )
      body.query(
        odbQuery()
          .selectFrom(aiModelCatalog)
          .select(odbOracle.count())
          .into(count)
          .where(cond.eq(aiModelCatalog.modelName, modelName))
          .where(cond.eq(aiModelCatalog.algorithm, 'ONNX'))
          .where(
            cond.not(incompleteModelInstall(aiModelCatalog.as('user_mining_models').modelName)),
          ),
      )
      body.ifThen(cond.ne(count, 1), (missing) =>
        missing.raiseApplicationError(
          -20001,
          odbLiteral(
            'Indexing model is not installed or its installation is incomplete. Install and select a model before retrying.',
          ),
        ),
      )
    },
  )
  return {
    incompleteModelInstall,
    modelPrefixes,
    validateEmbedding,
    modelInputLimit,
    modelTokenizer,
    tokenBudget,
    modelObject,
    requireInstalledModel,
  }
}
