import {
  cond,
  odbDbmsVector,
  odbLiteral,
  odbOracle,
  odbOracleText,
  odbQuery,
  odbTable,
  plsqlExpr,
  resultField,
  type PlsqlReference,
} from '@odbvue/odb'
import { readableDocumentCollections } from '../collections.js'
import { knbChunks, knbCollections, knbDocuments, knbVectors } from '../schema.js'
import type { prepareQueryEmbedding } from './preparation.js'

const chunks = knbChunks.as('c')
const documents = knbDocuments.as('d')
const vectors = knbVectors.as('v')
const collections = knbCollections.as('search_collection')

type Access = { actorId: PlsqlReference; collectionId: PlsqlReference; mode: PlsqlReference }

export function buildVectorCandidates({
  actorId,
  collectionId,
  mode,
  limit,
  model,
  embedding,
  passagePrefix,
  maxDistance,
  queryDimensions,
  distanceMetric,
  currentModelObjectId,
}: Access & { limit: PlsqlReference } & ReturnType<typeof prepareQueryEmbedding>) {
  const vectorDistance = (metric: 'COSINE' | 'EUCLIDEAN' | 'DOT') =>
    odbDbmsVector.distance(
      odbDbmsVector.column(vectors.name, 'embedding'),
      odbDbmsVector.toVector(embedding),
      metric,
    )
  // Vectors are comparable only when they were produced the same way as the search text's.
  const compatible = [
    cond.eq(documents.embeddingDimensions, queryDimensions),
    cond.eq(documents.modelObjectId, currentModelObjectId),
    cond.eq(
      odbOracle.nvl(documents.passagePrefix, odbOracle.chr(1)),
      odbOracle.nvl(passagePrefix, odbOracle.chr(1)),
    ),
  ]
  const distance = odbOracle.caseWhen(
    cond.and(compatible),
    odbOracle.caseWhen(
      cond.eq(distanceMetric, 'EUCLIDEAN'),
      vectorDistance('EUCLIDEAN'),
      odbOracle.caseWhen(
        cond.eq(distanceMetric, 'DOT'),
        vectorDistance('DOT'),
        vectorDistance('COSINE'),
        'NUMBER',
      ),
      'NUMBER',
    ),
    odbOracle.null(),
    'NUMBER',
  )
  const query = odbQuery()
    .selectFrom(chunks)
    .join(documents, cond.eq(chunks.documentId, documents.id))
    .join(vectors, cond.eq(vectors.chunkId, chunks.id))
    .selectAs(chunks.id, resultField('chunkId', 'guid', { nullable: false }))
    .selectAs(distance, resultField('distance', 'number'))
    .where(cond.ne(mode, 'KEYWORD'))
    .where(cond.and([cond.eq(documents.status, 'READY'), cond.eq(chunks.modelName, model)]))
    .where(cond.exists(readableDocumentCollections(documents.id, actorId, collectionId)))
  for (const condition of compatible) query.where(condition)
  return query
    .where(cond.or([cond.isNull(maxDistance), cond.lte(distance, maxDistance)]))
    .orderBy(distance, 'asc')
    .orderBy(chunks.id, 'asc')
    .limit(limit)
}

export function buildTextCandidates({
  actorId,
  collectionId,
  mode,
  limit,
  textQuery,
  textEnabled,
}: Access & { limit: PlsqlReference; textQuery: PlsqlReference; textEnabled: PlsqlReference }) {
  const textScore = odbOracleText.score()
  return odbQuery()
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
    .limit(limit)
}

const rankedPassages = odbTable('ranked_passages', (table) => ({
  id: table.guid().primaryKey(),
  documentId: table.guid().notNull(),
  collectionId: table.guid().notNull(),
  collectionName: table.string(200).notNull(),
  chunkIndex: table.number().notNull(),
  sourceOffset: table.number().notNull(),
  sourceLength: table.number().notNull(),
  content: table.clob().notNull(),
  fileName: table.string(255).notNull(),
  mimeType: table.string(200).notNull(),
  fileSize: table.number().notNull(),
  distance: table.number(),
  score: table.number().notNull(),
  documentRank: table.number().notNull(),
})).as('r')

/** Fuse both candidate lists with reciprocal rank fusion and rank passages within documents. */
export function buildHybridRanking({
  actorId,
  collectionId,
  rrfK,
  vectorCandidatesQuery,
  textCandidatesQuery,
}: {
  actorId: PlsqlReference
  collectionId: PlsqlReference
  rrfK: PlsqlReference
  vectorCandidatesQuery: ReturnType<typeof buildVectorCandidates>
  textCandidatesQuery: ReturnType<typeof buildTextCandidates>
}) {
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
  return odbQuery()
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
    .selectAs(chunks.id, rankedPassages.id)
    .selectAs(chunks.documentId, rankedPassages.documentId)
    .selectAs(collections.id, resultField('collectionId', 'guid', { nullable: false }))
    .selectAs(
      collections.collectionName,
      resultField('collectionName', 'string', { nullable: false }),
    )
    .selectAs(chunks.chunkIndex, rankedPassages.chunkIndex)
    .selectAs(chunks.sourceOffset, rankedPassages.sourceOffset)
    .selectAs(chunks.sourceLength, rankedPassages.sourceLength)
    .selectAs(chunks.content, rankedPassages.content)
    .selectAs(documents.fileName, rankedPassages.fileName)
    .selectAs(documents.mimeType, rankedPassages.mimeType)
    .selectAs(documents.fileSize, rankedPassages.fileSize)
    .selectAs(vectorRanks.distance, resultField('distance', 'number'))
    .selectAs(score, resultField('score', 'number', { nullable: false }))
    .selectAs(
      odbOracle.rowNumberOrdered(
        [{ expression: score, direction: 'desc' }, { expression: chunks.id }],
        chunks.documentId,
      ),
      resultField('documentRank', 'number', { nullable: false }),
    )
}

/** The best passage of each document, or the top passages of one selected document. */
export function buildDocumentResults({
  ranking,
  documentId,
  perDocument,
  limit,
}: {
  ranking: ReturnType<typeof buildHybridRanking>
  documentId: PlsqlReference
  perDocument: PlsqlReference
  limit: PlsqlReference
}) {
  return odbQuery()
    .selectFromSubquery(rankedPassages, ranking)
    .select([
      rankedPassages.id,
      rankedPassages.documentId,
      rankedPassages.collectionId,
      rankedPassages.collectionName,
      rankedPassages.chunkIndex,
      rankedPassages.sourceOffset,
      rankedPassages.sourceLength,
      rankedPassages.content,
      rankedPassages.fileName,
      rankedPassages.mimeType,
      rankedPassages.fileSize,
      rankedPassages.distance,
      rankedPassages.score,
    ])
    .selectAs(
      odbOracle.rowNumberOrdered([
        { expression: rankedPassages.score, direction: 'desc' },
        { expression: rankedPassages.id },
      ]),
      resultField('position', 'number', { nullable: false }),
    )
    .where(
      cond.or([
        cond.and([cond.isNull(documentId), cond.eq(rankedPassages.documentRank, 1)]),
        cond.and([
          cond.eq(rankedPassages.documentId, documentId),
          cond.lte(rankedPassages.documentRank, perDocument),
        ]),
      ]),
    )
    .orderBy(rankedPassages.score, 'desc')
    .orderBy(rankedPassages.id, 'asc')
    .limit(limit)
}
