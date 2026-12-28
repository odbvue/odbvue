import {
  cond,
  defineService,
  odbAIModels,
  odbDbmsLob,
  odbDbmsVector,
  odbJson,
  odbLiteral,
  odbOracle,
  odbOracleText,
  odbQuery,
  resultField,
  odbSettings,
  odbTable,
  odbType,
  plsqlExpr,
  settingsStore,
  type Package,
} from '@odbvue/odb'
import { knbModelCatalog, knbCollections, knbDocuments, knbChunks, knbVectors } from './schema.js'
import type { registerModelHelpers } from './models.js'
import { readableDocumentCollections } from './collections.js'

export function registerRetrieval(
  pkg: Pick<Package, 'proc'>,
  helpers: ReturnType<typeof registerModelHelpers>,
) {
  const {
    modelPrefixes,
    validateEmbedding,
    modelInputLimit,
    modelTokenizer,
    tokenBudget,
    modelObject,
    requireInstalledModel,
  } = helpers
  const chatSearch = pkg.proc(
    'chat_search',
    {
      in: { actorId: odbType.guid(), question: odbType.string(4000), collectionId: odbType.guid() },
      out: { items: odbType.resultset() },
    },
    ({ params: { actorId, question, collectionId, items }, body }) => {
      const chunks = knbChunks.as('c')
      const documents = knbDocuments.as('d')
      const vectors = knbVectors.as('v')
      const collections = knbCollections.as('chat_collection')
      const {
        model,
        modelValue,
        meta,
        embedding,
        passagePrefix,
        queryPrefix,
        limit,
        perDocument,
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
        mode,
        vectorLimit,
        textLimit,
        rrfK,
        textQuery,
        textToken,
        textPosition,
        textEnabled,
      } = body.variables({
        model: odbType.string(128),
        modelValue: odbSettings.types.value,
        meta: odbSettings.types.meta,
        embedding: odbType.clob(),
        passagePrefix: odbType.string(64),
        queryPrefix: odbType.string(64),
        limit: odbType.number(),
        perDocument: odbType.number(),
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
        mode: odbType.string(16),
        vectorLimit: odbType.number(),
        textLimit: odbType.number(),
        rrfK: odbType.number(),
        textQuery: odbType.string(4000),
        textToken: odbType.string(4000),
        textPosition: odbType.integer(),
        textEnabled: odbType.integer(),
      })
      body.ifThen(cond.isNull(odbOracle.trim(question)), (invalid) =>
        invalid.invalid('KNOBA_SEARCH_INVALID'),
      )
      body.query(
        odbQuery()
          .selectFrom(settingsStore)
          .select(odbOracle.toNumber(odbDbmsLob.substr(settingsStore.value, 2000, 1)))
          .into(limit)
          .where(cond.eq(settingsStore.id, 'KNOBA_RETRIEVAL_LIMIT')),
      )
      body.ifThen(
        cond.or([
          cond.isNull(limit),
          cond.lt(limit, 1),
          cond.gt(limit, 100),
          cond.ne(limit, odbOracle.trunc(limit)),
        ]),
        (invalid) =>
          invalid.raiseApplicationError(-20001, odbLiteral('Invalid Knoba retrieval limit')),
      )
      body.query(
        odbQuery()
          .selectFrom(settingsStore)
          .select(odbOracle.toNumber(odbDbmsLob.substr(settingsStore.value, 2000, 1)))
          .into(perDocument)
          .where(cond.eq(settingsStore.id, 'KNOBA_RETRIEVAL_MAX_PER_DOCUMENT')),
      )
      body.ifThen(
        cond.or([
          cond.isNull(perDocument),
          cond.lt(perDocument, 1),
          cond.gt(perDocument, 100),
          cond.ne(perDocument, odbOracle.trunc(perDocument)),
        ]),
        (invalid) =>
          invalid.raiseApplicationError(-20001, odbLiteral('Invalid Knoba per-document limit')),
      )
      body.query(
        odbQuery()
          .selectFrom(settingsStore)
          .select(odbOracle.upper(odbOracle.trim(odbDbmsLob.substr(settingsStore.value, 16, 1))))
          .into(mode)
          .where(cond.eq(settingsStore.id, 'KNOBA_SEARCH_MODE')),
      )
      body.ifThen(
        cond.or([
          cond.isNull(mode),
          cond.not(cond.regexpLike(mode, '^(SEMANTIC|KEYWORD|HYBRID)$', 'c')),
        ]),
        (invalid) => invalid.raiseApplicationError(-20001, odbLiteral('Invalid Knoba search mode')),
      )
      for (const [setting, value, maximum] of [
        ['KNOBA_VECTOR_CANDIDATE_LIMIT', vectorLimit, 1000],
        ['KNOBA_TEXT_CANDIDATE_LIMIT', textLimit, 1000],
        ['KNOBA_RRF_K', rrfK, 10000],
      ] as const) {
        body.query(
          odbQuery()
            .selectFrom(settingsStore)
            .select(odbOracle.toNumber(odbDbmsLob.substr(settingsStore.value, 2000, 1)))
            .into(value)
            .where(cond.eq(settingsStore.id, setting)),
        )
        body.ifThen(
          cond.or([
            cond.isNull(value),
            cond.lt(value, 1),
            cond.gt(value, maximum),
            cond.ne(value, odbOracle.trunc(value)),
          ]),
          (invalid) => invalid.raiseApplicationError(-20001, odbLiteral(`Invalid ${setting}`)),
        )
      }
      body.set(textEnabled, 0)
      body.set(textQuery, 'knobatextplaceholder')
      body.ifThen(cond.ne(mode, 'SEMANTIC'), (text) => {
        text.ifThen(cond.gt(odbOracle.lengthb(question), 3900), (invalid) =>
          invalid.invalid('KNOBA_TEXT_QUERY_TOO_LONG'),
        )
        text.set(textQuery, null)
        text.set(textPosition, 1)
        text.set(
          textToken,
          odbOracle.regexpSubstr(question, odbLiteral('[[:alnum:]][[:alnum:]_-]*'), {
            position: 1,
            occurrence: textPosition,
          }),
        )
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
          next.set(
            textToken,
            odbOracle.regexpSubstr(question, odbLiteral('[[:alnum:]][[:alnum:]_-]*'), {
              position: 1,
              occurrence: textPosition,
            }),
          )
        })
        text.ifThen(
          cond.isNotNull(textQuery),
          (valid) => valid.set(textEnabled, 1),
          (empty) => empty.set(textQuery, 'knobatextplaceholder'),
        )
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
        semantic.query(
          odbQuery()
            .selectFrom(settingsStore)
            .select(settingsStore.value)
            .into(metricsJson)
            .where(cond.eq(settingsStore.id, 'KNOBA_MODEL_DISTANCE_METRICS')),
        )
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
            invalid.raiseApplicationError(
              -20001,
              odbLiteral('Invalid Knoba model distance metric'),
            ),
        )
        semantic.query(
          odbQuery()
            .selectFrom(settingsStore)
            .select(settingsStore.value)
            .into(thresholdJson)
            .where(cond.eq(settingsStore.id, 'KNOBA_RETRIEVAL_MAX_DISTANCE')),
        )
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
          cond.gt(odbOracle.lengthb(plsqlExpr.concat(queryPrefix, question)), maxInputBytes),
          (invalid) => invalid.invalid('KNOBA_QUERY_TOO_LONG'),
        )
        semantic.call(modelTokenizer.invoke(model, vocabularyName, maxInputTokens))
        semantic.ifThen(cond.isNotNull(vocabularyName), (tokenized) => {
          tokenized.call(
            tokenBudget.invoke(
              plsqlExpr.concat(queryPrefix, question),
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
            odbOracle.toClob(plsqlExpr.concat(queryPrefix, question)),
            embedding,
          ),
        )
        semantic.call(modelObject.invoke(model, observedModelObjectId))
        semantic.ifThen(cond.ne(observedModelObjectId, currentModelObjectId), (invalid) =>
          invalid.raiseApplicationError(-20001, odbLiteral('Model changed during search; retry')),
        )
        semantic.call(validateEmbedding.invoke(model, embedding, odbOracle.null(), queryDimensions))
      })
      const metricDistance = odbOracle.caseWhen(
        cond.eq(distanceMetric, 'EUCLIDEAN'),
        odbDbmsVector.distance(
          odbDbmsVector.column(vectors.name, 'embedding'),
          odbDbmsVector.toVector(embedding),
          'EUCLIDEAN',
        ),
        odbOracle.caseWhen(
          cond.eq(distanceMetric, 'DOT'),
          odbDbmsVector.distance(
            odbDbmsVector.column(vectors.name, 'embedding'),
            odbDbmsVector.toVector(embedding),
            'DOT',
          ),
          odbDbmsVector.distance(
            odbDbmsVector.column(vectors.name, 'embedding'),
            odbDbmsVector.toVector(embedding),
            'COSINE',
          ),
          'NUMBER',
        ),
        'NUMBER',
      )
      const distance = odbOracle.caseWhen(
        cond.and([
          cond.eq(documents.embeddingDimensions, queryDimensions),
          cond.eq(documents.modelObjectId, currentModelObjectId),
          cond.eq(
            odbOracle.nvl(documents.passagePrefix, odbOracle.chr(1)),
            odbOracle.nvl(passagePrefix, odbOracle.chr(1)),
          ),
        ]),
        metricDistance,
        odbOracle.null(),
        'NUMBER',
      )
      const vectorCandidates = odbTable('vector_candidates', (table) => ({
        chunkId: table.guid().notNull(),
        distance: table.number(),
      })).as('vc')
      const textCandidates = odbTable('text_candidates', (table) => ({
        chunkId: table.guid().notNull(),
        textScore: table.number().notNull(),
      })).as('tc')
      const vectorRanks = odbTable('vector_ranks', (table) => ({
        chunkId: table.guid().notNull(),
        distance: table.number(),
        vectorRank: table.number().notNull(),
      })).as('vr')
      const textRanks = odbTable('text_ranks', (table) => ({
        chunkId: table.guid().notNull(),
        textRank: table.number().notNull(),
      })).as('tr')
      const vectorCandidatesQuery = odbQuery()
        .selectFrom(chunks)
        .join(documents, cond.eq(chunks.documentId, documents.id))
        .join(vectors, cond.eq(vectors.chunkId, chunks.id))
        .selectAs(chunks.id, resultField('chunkId', 'guid', { nullable: false }))
        .selectAs(distance, resultField('distance', 'number'))
        .where(cond.ne(mode, 'KEYWORD'))
        .where(cond.and([cond.eq(documents.status, 'READY'), cond.eq(chunks.modelName, model)]))
        .where(cond.exists(readableDocumentCollections(documents.id, actorId, collectionId)))
        .where(cond.eq(documents.embeddingDimensions, queryDimensions))
        .where(cond.eq(documents.modelObjectId, currentModelObjectId))
        .where(
          cond.eq(
            odbOracle.nvl(documents.passagePrefix, odbOracle.chr(1)),
            odbOracle.nvl(passagePrefix, odbOracle.chr(1)),
          ),
        )
        .where(cond.or([cond.isNull(maxDistance), cond.lte(distance, maxDistance)]))
        .orderBy(distance, 'asc')
        .orderBy(chunks.id, 'asc')
        .limit(vectorLimit)
      const textScore = odbOracleText.score()
      const textCandidatesQuery = odbQuery()
        .selectFrom(chunks)
        .join(documents, cond.eq(chunks.documentId, documents.id))
        .selectAs(chunks.id, resultField('chunkId', 'guid', { nullable: false }))
        .selectAs(textScore, resultField('textScore', 'number', { nullable: false }))
        .where(cond.ne(mode, 'SEMANTIC'))
        .where(cond.eq(textEnabled, 1))
        .where(cond.eq(documents.status, 'READY'))
        .where(cond.exists(readableDocumentCollections(documents.id, actorId, collectionId)))
        .where(cond.gt(odbOracleText.contains(chunks.content, textQuery), 0))
        .orderBy(textScore, 'desc')
        .orderBy(chunks.id, 'asc')
        .limit(textLimit)
      const vectorRankQuery = odbQuery()
        .selectFromSubquery(vectorCandidates, vectorCandidatesQuery)
        .selectAs(vectorCandidates.chunkId, resultField('chunkId', 'guid', { nullable: false }))
        .selectAs(vectorCandidates.distance, resultField('distance', 'number'))
        .selectAs(
          odbOracle.rowNumberOrdered([
            { expression: vectorCandidates.distance },
            { expression: vectorCandidates.chunkId },
          ]),
          resultField('vectorRank', 'number', { nullable: false }),
        )
      const textRankQuery = odbQuery()
        .selectFromSubquery(textCandidates, textCandidatesQuery)
        .selectAs(textCandidates.chunkId, resultField('chunkId', 'guid', { nullable: false }))
        .selectAs(
          odbOracle.rowNumberOrdered([
            { expression: textCandidates.textScore, direction: 'desc' },
            { expression: textCandidates.chunkId },
          ]),
          resultField('textRank', 'number', { nullable: false }),
        )
      const score = plsqlExpr.add(
        odbOracle.caseWhen(
          cond.isNotNull(vectorRanks.vectorRank),
          plsqlExpr.divide(1, plsqlExpr.group(plsqlExpr.add(rrfK, vectorRanks.vectorRank))),
          odbLiteral(0),
          'NUMBER',
        ),
        odbOracle.caseWhen(
          cond.isNotNull(textRanks.textRank),
          plsqlExpr.divide(1, plsqlExpr.group(plsqlExpr.add(rrfK, textRanks.textRank))),
          odbLiteral(0),
          'NUMBER',
        ),
      )
      const ranked = odbTable('ranked_passages', (table) => ({
        id: table.guid().notNull(),
        documentId: table.guid().notNull(),
        collectionId: table.guid().notNull(),
        collectionName: table.string(200).notNull(),
        chunkIndex: table.number().notNull(),
        sourceOffset: table.number().notNull(),
        sourceLength: table.number().notNull(),
        content: table.clob().notNull(),
        fileName: table.string(255).notNull(),
        mimeType: table.string(200).notNull(),
        distance: table.number(),
        score: table.number().notNull(),
        documentRank: table.number().notNull(),
      })).as('r')
      const candidates = odbQuery()
        .selectFromSubquery(vectorRanks, vectorRankQuery)
        .fullJoinSubquery(textRanks, textRankQuery, cond.eq(vectorRanks.chunkId, textRanks.chunkId))
        .join(chunks, cond.eq(chunks.id, odbOracle.nvl(vectorRanks.chunkId, textRanks.chunkId)))
        .join(documents, cond.eq(chunks.documentId, documents.id))
        .join(
          collections,
          cond.eq(
            collections.id,
            odbOracle.scalarSubquery(
              'VARCHAR2',
              readableDocumentCollections(documents.id, actorId, collectionId, true),
            ),
          ),
        )
        .selectAs(chunks.id, ranked.id)
        .selectAs(chunks.documentId, ranked.documentId)
        .selectAs(collections.id, resultField('collectionId', 'guid', { nullable: false }))
        .selectAs(
          collections.collectionName,
          resultField('collectionName', 'string', { nullable: false }),
        )
        .selectAs(chunks.chunkIndex, ranked.chunkIndex)
        .selectAs(chunks.sourceOffset, ranked.sourceOffset)
        .selectAs(chunks.sourceLength, ranked.sourceLength)
        .selectAs(chunks.content, ranked.content)
        .selectAs(documents.fileName, ranked.fileName)
        .selectAs(documents.mimeType, ranked.mimeType)
        .selectAs(vectorRanks.distance, resultField('distance', 'number'))
        .selectAs(score, resultField('score', 'number', { nullable: false }))
        .selectAs(
          odbOracle.rowNumberOrdered(
            [{ expression: score, direction: 'desc' }, { expression: chunks.id }],
            chunks.documentId,
          ),
          resultField('documentRank', 'number', { nullable: false }),
        )
      body.openFor(
        items,
        odbQuery()
          .selectFromSubquery(ranked, candidates)
          .selectAs(ranked.id, resultField('id', 'guid', { nullable: false }))
          .selectAs(ranked.documentId, resultField('documentId', 'guid', { nullable: false }))
          .selectAs(ranked.collectionId, resultField('collectionId', 'guid', { nullable: false }))
          .selectAs(
            ranked.collectionName,
            resultField('collectionName', 'string', { nullable: false }),
          )
          .selectAs(ranked.chunkIndex, resultField('chunkIndex', 'number', { nullable: false }))
          .selectAs(ranked.sourceOffset, resultField('sourceOffset', 'number', { nullable: false }))
          .selectAs(ranked.sourceLength, resultField('sourceLength', 'number', { nullable: false }))
          .selectAs(ranked.content, resultField('content', 'clob', { nullable: false }))
          .selectAs(ranked.fileName, resultField('fileName', 'string', { nullable: false }))
          .selectAs(ranked.mimeType, resultField('mimeType', 'string', { nullable: false }))
          .selectAs(ranked.distance, resultField('distance', 'number'))
          .selectAs(ranked.score, resultField('score', 'number', { nullable: false }))
          .where(cond.lte(ranked.documentRank, perDocument))
          .orderBy(ranked.score, 'desc')
          .orderBy(ranked.id, 'asc')
          .limit(limit),
      )
    },
  )
  defineService(chatSearch, {
    auth: {
      match: 'any',
      roles: ['knowledge-chat', 'knowledge-read-all', 'knowledge-admin', 'admin'],
    },
    method: 'POST',
    path: '/chat/search',
    module: 'knoba',
    basePath: '/knoba',
    context: { userId: chatSearch.parameters.actorId },
    body: {
      question: chatSearch.parameters.question,
      collectionId: chatSearch.parameters.collectionId,
    },
    response: { items: chatSearch.parameters.items },
  })
}
