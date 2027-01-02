import {
  cond,
  odbAIModels,
  odbDbmsLob,
  odbJson,
  odbLiteral,
  odbOracle,
  odbQuery,
  odbSettings,
  odbType,
  plsqlExpr,
  type PlsqlReference,
  type ProcedureBody,
} from '@odbvue/odb'
import type { registerModelHelpers } from '../models.js'
import { knbModelCatalog } from '../schema.js'

export function readSearchSettings(body: ProcedureBody, rankingMethod: PlsqlReference) {
  const { retrievalLimit, perDocument, mode, vectorLimit, textLimit, rrfK } = body.variables({
    retrievalLimit: odbType.number(),
    perDocument: odbType.number(),
    mode: odbType.string(16),
    vectorLimit: odbType.number(),
    textLimit: odbType.number(),
    rrfK: odbType.number(),
  })
  odbSettings.readStoredInteger(body, {
    id: 'KNOBA_RETRIEVAL_LIMIT',
    into: retrievalLimit,
    min: 1,
    max: 100,
    onInvalid: (invalid) =>
      invalid.raiseApplicationError(-20001, odbLiteral('Invalid Knoba retrieval limit')),
  })
  odbSettings.readStoredInteger(body, {
    id: 'KNOBA_RETRIEVAL_MAX_PER_DOCUMENT',
    into: perDocument,
    min: 1,
    max: 100,
    onInvalid: (invalid) =>
      invalid.raiseApplicationError(-20001, odbLiteral('Invalid Knoba per-document limit')),
  })
  odbSettings.readStoredString(body, {
    id: 'KNOBA_SEARCH_MODE',
    into: mode,
    length: 16,
    transform: (value) => odbOracle.upper(odbOracle.trim(value)),
  })
  body.ifThen(
    cond.or([
      cond.isNull(mode),
      cond.not(cond.regexpLike(mode, '^(SEMANTIC|KEYWORD|HYBRID)$', 'c')),
    ]),
    (invalid) => invalid.raiseApplicationError(-20001, odbLiteral('Invalid Knoba search mode')),
  )
  body.set(
    rankingMethod,
    odbOracle.caseWhen(
      cond.eq(mode, 'SEMANTIC'),
      odbLiteral('SEMANTIC_RANK'),
      odbOracle.caseWhen(
        cond.eq(mode, 'KEYWORD'),
        odbLiteral('KEYWORD_RANK'),
        odbLiteral('HYBRID_RRF'),
        'VARCHAR2',
      ),
      'VARCHAR2',
    ),
  )
  for (const [setting, value, maximum] of [
    ['KNOBA_VECTOR_CANDIDATE_LIMIT', vectorLimit, 1000],
    ['KNOBA_TEXT_CANDIDATE_LIMIT', textLimit, 1000],
    ['KNOBA_RRF_K', rrfK, 10000],
  ] as const) {
    odbSettings.readStoredInteger(body, {
      id: setting,
      into: value,
      min: 1,
      max: maximum,
      onInvalid: (invalid) =>
        invalid.raiseApplicationError(-20001, odbLiteral(`Invalid ${setting}`)),
    })
  }
  return { retrievalLimit, perDocument, mode, vectorLimit, textLimit, rrfK }
}

/** Turn the search text into a bounded Oracle Text `{term} OR {term}` query. */
export function buildTextQuery(
  body: ProcedureBody,
  { searchText, mode }: { searchText: PlsqlReference; mode: PlsqlReference },
) {
  const { textQuery, textToken, textPosition, textEnabled } = body.variables({
    textQuery: odbType.string(4000),
    textToken: odbType.string(4000),
    textPosition: odbType.integer(),
    textEnabled: odbType.integer(),
  })
  const nextToken = () =>
    odbOracle.regexpSubstr(searchText, odbLiteral('[[:alnum:]][[:alnum:]_-]*'), {
      position: 1,
      occurrence: textPosition,
    })
  body.set(textEnabled, 0)
  body.set(textQuery, 'knobatextplaceholder')
  body.ifThen(cond.ne(mode, 'SEMANTIC'), (text) => {
    text.ifThen(cond.gt(odbOracle.lengthb(searchText), 3900), (invalid) =>
      invalid.invalid('KNOBA_TEXT_QUERY_TOO_LONG'),
    )
    text.set(textQuery, null)
    text.set(textPosition, 1)
    text.set(textToken, nextToken())
    text.while(cond.isNotNull(textToken), (next) => {
      next.ifThen(
        cond.or([
          cond.gt(textPosition, 32),
          cond.gt(
            plsqlExpr.add(
              odbOracle.nvl(odbOracle.lengthb(textQuery), odbLiteral(0)),
              plsqlExpr.add(odbOracle.lengthb(textToken), 7),
            ),
            3900,
          ),
        ]),
        (invalid) => invalid.invalid('KNOBA_TEXT_QUERY_TOO_LONG'),
      )
      next.ifThen(
        cond.isNull(textQuery),
        (first) => first.set(textQuery, plsqlExpr.concat('{', textToken, '}')),
        (more) => more.set(textQuery, plsqlExpr.concat(textQuery, ' OR {', textToken, '}')),
      )
      next.set(textPosition, plsqlExpr.add(textPosition, 1))
      next.set(textToken, nextToken())
    })
    text.ifThen(
      cond.isNotNull(textQuery),
      (valid) => valid.set(textEnabled, 1),
      (empty) => empty.set(textQuery, 'knobatextplaceholder'),
    )
  })
  return { textQuery, textEnabled }
}

/** Resolve the active model and embed the search text, unless the mode is keyword-only. */
export function prepareQueryEmbedding(
  body: ProcedureBody,
  {
    modelPrefixes,
    validateEmbedding,
    modelInputLimit,
    modelTokenizer,
    tokenBudget,
    modelObject,
    requireInstalledModel,
  }: ReturnType<typeof registerModelHelpers>,
  { searchText, mode }: { searchText: PlsqlReference; mode: PlsqlReference },
) {
  const {
    model,
    modelValue,
    meta,
    embedding,
    passagePrefix,
    queryPrefix,
    thresholdJson,
    thresholds,
    maxDistance,
    queryDimensions,
    distanceMetric,
    maxInputBytes,
    vocabularyName,
    maxInputTokens,
    tokensFit,
    currentModelObjectId,
    observedModelObjectId,
    metricsJson,
    metrics,
  } = body.variables({
    model: odbType.string(128),
    modelValue: odbSettings.types.value,
    meta: odbSettings.types.meta,
    embedding: odbType.clob(),
    passagePrefix: odbType.string(64),
    queryPrefix: odbType.string(64),
    thresholdJson: odbType.clob(),
    thresholds: odbJson.object,
    maxDistance: odbType.number(),
    queryDimensions: odbType.number(),
    distanceMetric: odbType.string(16),
    maxInputBytes: odbType.number(),
    vocabularyName: odbType.string(128),
    maxInputTokens: odbType.number(),
    tokensFit: odbType.boolean(),
    currentModelObjectId: odbType.number(),
    observedModelObjectId: odbType.number(),
    metricsJson: odbType.clob(),
    metrics: odbJson.object,
  })
  body.ifThen(cond.ne(mode, 'KEYWORD'), (semantic) => {
    semantic.call(odbSettings.read(odbLiteral('KNOBA_ACTIVE_MODEL'), modelValue, meta))
    semantic.set(model, odbDbmsLob.substr(modelValue, 128, 1))
    semantic.call(requireInstalledModel.invoke(model))
    semantic.call(modelObject.invoke(model, currentModelObjectId))
    semantic.block((lookup) => {
      lookup.query(
        odbQuery()
          .selectFrom(knbModelCatalog)
          .select(knbModelCatalog.distanceMetric)
          .into(distanceMetric)
          .where(cond.eq(knbModelCatalog.modelName, model)),
      )
      lookup.when('NO_DATA_FOUND', (custom) => custom.set(distanceMetric, 'COSINE'))
    })
    odbSettings.readStoredValue(semantic, {
      id: 'KNOBA_MODEL_DISTANCE_METRICS',
      into: metricsJson,
    })
    semantic.set(metrics, odbJson.parse(metricsJson))
    semantic.call(odbJson.onError(metrics, odbLiteral(1)))
    semantic.ifThen(cond.eq(odbJson.has(metrics, model), true), (configured) =>
      configured.set(distanceMetric, odbJson.getString(metrics, model)),
    )
    semantic.ifThen(
      cond.or([
        cond.isNull(distanceMetric),
        cond.not(cond.regexpLike(distanceMetric, '^(COSINE|EUCLIDEAN|DOT)$', 'c')),
      ]),
      (invalid) =>
        invalid.raiseApplicationError(-20001, odbLiteral('Invalid Knoba model distance metric')),
    )
    odbSettings.readStoredValue(semantic, {
      id: 'KNOBA_RETRIEVAL_MAX_DISTANCE',
      into: thresholdJson,
    })
    semantic.set(thresholds, odbJson.parse(thresholdJson))
    semantic.call(odbJson.onError(thresholds, odbLiteral(1)))
    semantic.set(maxDistance, null)
    semantic.ifThen(cond.eq(odbJson.has(thresholds, model), true), (configured) => {
      configured.set(maxDistance, odbJson.getNumber(thresholds, model))
      configured.ifThen(
        cond.or([
          cond.isNull(maxDistance),
          cond.and([cond.ne(distanceMetric, 'DOT'), cond.lt(maxDistance, 0)]),
          cond.and([cond.eq(distanceMetric, 'COSINE'), cond.gt(maxDistance, 2)]),
        ]),
        (invalid) =>
          invalid.raiseApplicationError(-20001, odbLiteral('Invalid Knoba distance threshold')),
      )
    })
    semantic.call(modelPrefixes.invoke(model, passagePrefix, queryPrefix))
    semantic.call(modelInputLimit.invoke(model, maxInputBytes))
    semantic.ifThen(
      cond.gt(odbOracle.lengthb(plsqlExpr.concat(queryPrefix, searchText)), maxInputBytes),
      (invalid) => invalid.invalid('KNOBA_QUERY_TOO_LONG'),
    )
    semantic.call(modelTokenizer.invoke(model, vocabularyName, maxInputTokens))
    semantic.ifThen(cond.isNotNull(vocabularyName), (tokenized) => {
      tokenized.call(
        tokenBudget.invoke(
          plsqlExpr.concat(queryPrefix, searchText),
          vocabularyName,
          plsqlExpr.subtract(maxInputTokens, 32),
          tokensFit,
        ),
      )
      tokenized.ifThen(cond.eq(tokensFit, false), (invalid) =>
        invalid.invalid('KNOBA_QUERY_TOO_LONG'),
      )
    })
    semantic.call(
      odbAIModels.embed(
        model,
        odbOracle.toClob(plsqlExpr.concat(queryPrefix, searchText)),
        embedding,
      ),
    )
    semantic.call(modelObject.invoke(model, observedModelObjectId))
    semantic.ifThen(cond.ne(observedModelObjectId, currentModelObjectId), (invalid) =>
      invalid.raiseApplicationError(-20001, odbLiteral('Model changed during search; retry')),
    )
    semantic.call(validateEmbedding.invoke(model, embedding, odbOracle.null(), queryDimensions))
  })
  return {
    model,
    embedding,
    passagePrefix,
    maxDistance,
    queryDimensions,
    distanceMetric,
    currentModelObjectId,
  }
}
