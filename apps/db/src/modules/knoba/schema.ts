import { odbTable } from '@odbvue/odb'

export const knbModelCatalog = odbTable('knb_model_catalog', (table) => ({
  id: table.string(64).primaryKey(),
  modelName: table.string(123).notNull(),
  label: table.string(128).notNull(),
  languages: table.string(128).notNull(),
  dimensions: table.number().precision(10),
  maxInputBytes: table.number().precision(10),
  vocabularyName: table.string(128),
  maxInputTokens: table.number().precision(10),
  distanceMetric: table.string(16).notNull().default('COSINE'),
  sizeMb: table.number().notNull(),
  license: table.string(64).notNull(),
  passagePrefix: table.string(64),
  queryPrefix: table.string(64),
  sourceKind: table.string(16).notNull(),
  sourceMetadata: table.clob(),
})).unique('knb_model_catalog_uq_name', (columns) => [columns.modelName])

export const knbVocabularyStage = odbTable('knb_vocabulary_stage', (table) => ({
  token: table.string(4000).notNull(),
})).globalTemporary('preserve')

export const knbModelInstalls = odbTable('knb_model_installs', (table) => ({
  modelName: table.string(123).primaryKey(),
  reindexAfterInstall: table.string(1).notNull().default('N'),
  status: table.string(16).notNull(),
  dimensions: table.number().precision(10),
  error: table.string(2000),
  createdAt: table.timestamp().notNull().defaultUtcTimestamp(),
  updatedAt: table.timestamp(),
}))
  .check('knb_model_installs_status', "status IN ('QUEUED', 'RUNNING', 'INSTALLED', 'FAILED')")
  .index('knb_model_installs_queue', (columns) => [columns.status, columns.createdAt])

export const generalCollectionId = '00000000000000000000000000000000'
export const collectionPermissionPrefix = 'knoba.collection.read.'

export const knbCollections = odbTable('knb_collections', (table) => ({
  id: table.guid().primaryKey(),
  collectionName: table.string(200).notNull(),
  description: table.string(2000),
  ownerId: table.guid(),
  active: table.boolean().notNull().default(true),
  createdAt: table.timestamp().notNull().defaultUtcTimestamp(),
  updatedAt: table.timestamp(),
}))
  .unique('knb_collections_uq_name', (columns) => [columns.collectionName])
  .index('knb_collections_ix_active', (columns) => [columns.active, columns.id])

export const knbDocuments = odbTable('knb_documents', (table) => ({
  id: table.guid().primaryKey(),
  ownerId: table.string(32).notNull(),
  storageId: table.guid().notNull(),
  fileName: table.string(255).notNull(),
  mimeType: table.string(200).notNull(),
  fileSize: table.number().precision(19).notNull(),
  status: table.string(16).notNull().default('QUEUED'),
  modelName: table.string(128),
  extractedText: table.clob(),
  extractionVersion: table.string(32),
  chunkConfig: table.string(256),
  passagePrefix: table.string(64),
  embeddingDimensions: table.number().precision(10),
  modelObjectId: table.number().precision(19),
  error: table.string(2000),
  createdAt: table.timestamp().notNull().defaultUtcTimestamp(),
  updatedAt: table.timestamp(),
}))
  .check(
    'knb_documents_chk_status',
    "status IN ('QUEUED', 'INDEXING', 'READY', 'FAILED', 'DELETED')",
  )
  .index('knb_documents_ix_owner', (columns) => [columns.ownerId, columns.createdAt, columns.id])
  .index('knb_documents_ix_status', (columns) => [columns.status, columns.updatedAt])

export const knbDocumentCollections = odbTable('knb_document_collections', (table) => ({
  documentId: table.guid().notNull(),
  collectionId: table.guid().notNull(),
}))
  .unique('knb_doc_collections_uq', (columns) => [columns.documentId, columns.collectionId])
  .index('knb_doc_collections_ix_collection', (columns) => [
    columns.collectionId,
    columns.documentId,
  ])
  .foreignKey(
    'knb_doc_collections_fk_document',
    (columns) => [columns.documentId],
    knbDocuments,
    (columns) => [columns.id],
  )
  .foreignKey(
    'knb_doc_collections_fk_collection',
    (columns) => [columns.collectionId],
    knbCollections,
    (columns) => [columns.id],
  )

export const knbChunks = odbTable('knb_chunks', (table) => ({
  id: table.guid().primaryKey(),
  documentId: table.guid().notNull(),
  chunkIndex: table.number().precision(10).notNull(),
  sourceOffset: table.number().precision(10).notNull(),
  sourceLength: table.number().precision(10).notNull(),
  content: table.clob().notNull(),
  modelName: table.string(128),
  createdAt: table.timestamp().notNull().defaultUtcTimestamp(),
}))
  .unique('knb_chunks_uq_document_chunk', (columns) => [columns.documentId, columns.chunkIndex])
  .foreignKey(
    'knb_chunks_fk_document',
    (columns) => [columns.documentId],
    knbDocuments,
    (columns) => [columns.id],
  )

/** One search result page, so ranking runs once for both the audit count and the response. */
export const knbSearchResults = odbTable('knb_search_results', (table) => ({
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
  position: table.number().notNull(),
})).globalTemporary('delete')

export const knbJobs = odbTable('knb_index_jobs', (table) => ({
  id: table.guid().primaryKey(),
  parentId: table.guid(),
  documentId: table.guid(),
  modelName: table.string(128),
  modelObjectId: table.number().precision(19),
  chunkSize: table.number().precision(10),
  chunkOverlap: table.number().precision(10),
  passagePrefix: table.string(64),
  vocabularyName: table.string(128),
  maxInputTokens: table.number().precision(10),
  totalChunks: table.number().precision(10),
  embeddingBatchSize: table.number().precision(10),
  jobType: table.string(16).notNull(),
  status: table.string(16).notNull().default('QUEUED'),
  progress: table.number().precision(5).notNull().default(0),
  error: table.string(2000),
  output: table.string(4000),
  startedAt: table.timestamp(),
  completedAt: table.timestamp(),
  createdAt: table.timestamp().notNull().defaultUtcTimestamp(),
}))
  .check('knb_jobs_chk_type', "job_type IN ('INDEX', 'REINDEX')")
  .check(
    'knb_jobs_chk_status',
    "status IN ('QUEUED', 'RUNNING', 'COMPLETE', 'FAILED', 'CANCELLED')",
  )
  .check('knb_jobs_chk_progress', 'progress BETWEEN 0 AND 100')
  .index('knb_jobs_ix_status', (columns) => [columns.status, columns.createdAt, columns.id])
  .index('knb_jobs_ix_parent', (columns) => [columns.parentId])
  .index('knb_jobs_ix_model_reindex', (columns) => [
    columns.modelName,
    columns.jobType,
    columns.createdAt,
    columns.id,
  ])

export const knbVectors = odbTable('knb_chunk_vectors', (table) => ({
  chunkId: table.guid().primaryKey(),
}))
export const miningModelObjects = odbTable('user_objects', (table) => ({
  objectName: table.string(128),
  objectType: table.string(23),
  objectId: table.number(),
}))

export const knbVectorStorage = {
  toSQLUp({ schema }: { schema?: string } = {}) {
    if (!schema) throw new Error('Knoba vector storage requires a schema')
    return `CREATE TABLE ${schema}.knb_chunk_vectors (
      chunk_id CHAR(32 CHAR) PRIMARY KEY,
      embedding VECTOR
    );
    ALTER TABLE ${schema}.knb_chunk_vectors ADD CONSTRAINT knb_chunk_vectors_fk_chunk FOREIGN KEY (chunk_id) REFERENCES ${schema}.knb_chunks(id) ON DELETE CASCADE;`
  },
  toSQLDown({ schema }: { schema?: string } = {}) {
    if (!schema) throw new Error('Knoba vector storage requires a schema')
    return `BEGIN EXECUTE IMMEDIATE 'DROP TABLE ${schema}.knb_chunk_vectors PURGE'; EXCEPTION WHEN OTHERS THEN IF SQLCODE != -942 THEN RAISE; END IF; END;\n/`
  },
}

export const modelGrants = {
  toSQLUp({ schema }: { schema?: string } = {}) {
    if (!schema) throw new Error('Knoba model grants require a schema')
    return `GRANT EXECUTE ON DBMS_CLOUD TO ${schema};
GRANT EXECUTE ON DBMS_VECTOR TO ${schema};
GRANT EXECUTE ON DBMS_VECTOR_CHAIN TO ${schema};
GRANT CREATE MINING MODEL TO ${schema};
GRANT CREATE TABLE TO ${schema};`
  },
  toSQLDown() {
    return ''
  },
}
