import {
  cond,
  defineMigration,
  defineService,
  odbAIModels,
  aiModelCatalog,
  aiModels,
  odbAuth,
  odbDbmsLock,
  odbDbmsLob,
  odbDbmsOutput,
  odbDbmsUtility,
  odbDbmsVector,
  odbDbmsVectorChain,
  odbEnv,
  odbHttp,
  odbJson,
  odbLiteral,
  odbOracle,
  odbPackage,
  odbQuery,
  resultField,
  odbScheduler,
  odbSettings,
  odbStorage,
  odbTable,
  odbType,
  plsqlExpr,
  storageFiles,
  storageRefs,
  settingsStore,
  validateModelInstallRequest,
  type Package,
} from '@odbvue/odb'
import { knbCatalogSetup, knbModelCatalog, knbVocabularyStage } from '../knoba-model-catalog.js'

const knbDocuments = odbTable('knb_documents', (table) => ({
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

const knbChunks = odbTable('knb_chunks', (table) => ({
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

const knbModelInstalls = odbTable('knb_model_installs', (table) => ({
  modelName: table.string(123).primaryKey(),
  settingId: table.string(128).notNull(),
  entryName: table.string(255),
  temporarySource: table.string(1).notNull(),
  status: table.string(16).notNull(),
  dimensions: table.number().precision(10),
  error: table.string(2000),
  createdAt: table.timestamp().notNull().defaultUtcTimestamp(),
  updatedAt: table.timestamp(),
}))
  .check('knb_model_installs_status', "status IN ('QUEUED', 'RUNNING', 'INSTALLED', 'FAILED')")
  .check('knb_model_installs_source', "temporary_source IN ('Y', 'N')")
  .index('knb_model_installs_queue', (columns) => [columns.status, columns.createdAt])

const knbVectors = odbTable('knb_chunk_vectors', (table) => ({
  chunkId: table.guid().primaryKey(),
}))
const miningModelObjects = odbTable('user_objects', (table) => ({
  objectName: table.string(128),
  objectType: table.string(23),
  objectId: table.number(),
}))

const knbVectorStorage = {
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

const modelGrants = {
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

export const knobaPackage: Package<Record<never, never>> = odbPackage('pck_knoba', (pkg) => {
  const incompleteModelInstall = (model: typeof aiModelCatalog.modelName) => {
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
      body.query(
        odbQuery()
          .selectFrom(settingsStore)
          .select(settingsStore.value)
          .into(configured)
          .where(cond.eq(settingsStore.id, 'KNOBA_MODEL_PREFIXES')),
      )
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
  const modelInputLimit = pkg.proc(
    'model_input_limit',
    { in: { modelName: odbType.string(128) }, out: { maxBytes: odbType.number() } },
    ({ params: { modelName, maxBytes }, body }) => {
      const { configured, values } = body.variables({
        configured: odbType.clob(),
        values: odbJson.object,
      })
      body.query(
        odbQuery()
          .selectFrom(settingsStore)
          .select(settingsStore.value)
          .into(configured)
          .where(cond.eq(settingsStore.id, 'KNOBA_MODEL_MAX_INPUT_BYTES')),
      )
      body.set(values, odbJson.parse(configured))
      body.call(odbJson.onError(values, odbLiteral(1)))
      body.set(maxBytes, null)
      body.ifThen(
        cond.eq(odbJson.has(values, modelName), true),
        (override) => override.set(maxBytes, odbJson.getNumber(values, modelName)),
        (catalog) =>
          catalog.block((lookup) => {
            lookup.query(
              odbQuery()
                .selectFrom(knbModelCatalog)
                .select(knbModelCatalog.maxInputBytes)
                .into(maxBytes)
                .where(cond.eq(knbModelCatalog.modelName, modelName)),
            )
            lookup.when('NO_DATA_FOUND', (missing) => missing.set(maxBytes, null))
          }),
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
              'Configure max_input_bytes or KNOBA_MODEL_MAX_INPUT_BYTES for model ',
              modelName,
              ' (integer 1-4000).',
            ),
          ),
      )
    },
  )
  const modelTokenizer = pkg.proc(
    'model_tokenizer',
    {
      in: { modelName: odbType.string(128) },
      out: { vocabularyName: odbType.string(128), maxTokens: odbType.number() },
    },
    ({ params: { modelName, vocabularyName, maxTokens }, body }) => {
      body.block((lookup) => {
        lookup.query(
          odbQuery()
            .selectFrom(knbModelCatalog)
            .select([knbModelCatalog.vocabularyName, knbModelCatalog.maxInputTokens])
            .into(vocabularyName, maxTokens)
            .where(cond.eq(knbModelCatalog.modelName, modelName)),
        )
        lookup.when('NO_DATA_FOUND', (missing) =>
          missing.set(vocabularyName, null).set(maxTokens, null),
        )
      })
      body.ifThen(
        cond.or([
          cond.and([cond.isNull(vocabularyName), cond.isNotNull(maxTokens)]),
          cond.and([cond.isNotNull(vocabularyName), cond.isNull(maxTokens)]),
          cond.and([
            cond.isNotNull(maxTokens),
            cond.or([
              cond.lt(maxTokens, 42),
              cond.gt(maxTokens, 1000),
              cond.ne(maxTokens, odbOracle.trunc(maxTokens)),
            ]),
          ]),
        ]),
        (invalid) =>
          invalid.raiseApplicationError(-20001, odbLiteral('Invalid model tokenizer metadata')),
      )
    },
  )
  const tokenBudget = pkg.proc(
    'token_budget',
    {
      in: {
        text: odbType.string(4000),
        vocabularyName: odbType.string(128),
        maxTokens: odbType.number(),
      },
      out: { fits: odbType.boolean() },
    },
    ({ params: { text, vocabularyName, maxTokens, fits }, body }) => {
      const { count } = body.variables({ count: odbType.integer() })
      body.set(count, 0)
      const source = odbDbmsVectorChain.chunks(text, {
        by: odbLiteral('vocabulary'),
        vocabulary: vocabularyName,
        max: maxTokens,
        overlap: odbLiteral(0),
        split: odbLiteral('none'),
        normalize: odbLiteral('none'),
        limit: odbLiteral(4000),
      })
      body.ifThen(cond.isNotNull(text), (nonempty) =>
        nonempty.forQuery(
          'token_chunk',
          odbQuery().selectFrom(source).select('column_value'),
          (_row, chunk) => chunk.set(count, plsqlExpr.add(count, 1)),
        ),
      )
      body.set(fits, cond.lte(count, 1))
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
  const log = pkg.proc(
    'log_output',
    { in: { message: odbType.string(4000) }, inOut: { output: odbType.string(4000) } },
    ({ params: { message, output }, body }) => {
      body.set(
        output,
        odbOracle.substrb(plsqlExpr.concat(output, message, odbOracle.chr(10)), -4000),
      )
      body.call(odbDbmsOutput.putLine(message))
    },
  )

  const recover = pkg
    .proc('recover_index_jobs', {}, ({ body }) => {
      // The caller holds the global model-row lock; any persisted running INDEX job is orphaned.
      const documents = knbDocuments.as('d')
      const jobs = knbJobs.as('j')
      const parents = knbJobs.as('p')
      const children = knbJobs.as('c')
      const { firstId } = body.variables({ firstId: odbType.guid() })
      body.query(
        odbQuery()
          .updateTable(documents)
          .set({ status: 'QUEUED', updatedAt: odbOracle.utcNow() })
          .where(cond.eq(documents.status, 'INDEXING'))
          .where(
            cond.exists(
              odbQuery()
                .selectFrom(jobs)
                .select(jobs.id)
                .where(cond.eq(jobs.documentId, documents.id))
                .where(cond.eq(jobs.jobType, 'INDEX'))
                .where(cond.eq(jobs.status, 'RUNNING')),
            ),
          ),
      )
      body.query(
        odbQuery()
          .updateTable(knbJobs)
          .set({
            status: 'QUEUED',
            output: plsqlExpr.concat(
              odbOracle.substrb(knbJobs.output, -3900),
              'Recovered interrupted execution.',
              odbOracle.chr(10),
            ),
          })
          .where(cond.eq(knbJobs.jobType, 'INDEX'))
          .where(cond.eq(knbJobs.status, 'RUNNING')),
      )
      body.query(
        odbQuery()
          .updateTable(parents)
          .set({ status: 'QUEUED' })
          .where(cond.eq(parents.jobType, 'REINDEX'))
          .where(cond.eq(parents.status, 'RUNNING'))
          .where(
            cond.not(
              cond.exists(
                odbQuery()
                  .selectFrom(children)
                  .select(children.id)
                  .where(cond.eq(children.parentId, parents.id)),
              ),
            ),
          ),
      )
      body.forQuery(
        'duplicate',
        odbQuery()
          .selectFrom(knbJobs)
          .select(knbJobs.id)
          .where(cond.eq(knbJobs.jobType, 'REINDEX'))
          .where(cond.or([cond.eq(knbJobs.status, 'QUEUED'), cond.eq(knbJobs.status, 'RUNNING')]))
          .orderBy(
            odbOracle.caseWhen(
              cond.eq(knbJobs.status, 'RUNNING'),
              odbLiteral(0),
              odbLiteral(1),
              'NUMBER',
            ),
          )
          .orderBy(knbJobs.createdAt)
          .orderBy(knbJobs.id),
        (duplicate, loop) => {
          const id = duplicate.column('id')
          loop.ifThen(
            cond.isNull(firstId),
            (first) => first.set(firstId, id),
            (extra) => {
              extra.query(
                odbQuery()
                  .updateTable(knbJobs)
                  .set({ parentId: firstId })
                  .where(cond.eq(knbJobs.parentId, id)),
              )
              extra.query(
                odbQuery()
                  .updateTable(knbJobs)
                  .set({
                    status: 'CANCELLED',
                    completedAt: odbOracle.utcNow(),
                    error: 'Superseded duplicate reindex batch.',
                    output: plsqlExpr.concat(
                      odbOracle.substrb(knbJobs.output, -3900),
                      'Superseded duplicate reindex batch.',
                      odbOracle.chr(10),
                    ),
                  })
                  .where(cond.eq(knbJobs.id, id)),
              )
              extra.call(
                odbDbmsOutput.putLine(plsqlExpr.concat('Cancelled duplicate reindex batch ', id)),
              )
            },
          )
        },
      )
      body.commit()
      body.whenOthers((failed) => {
        failed.rollback()
        failed.raise()
      })
    })
    .autonomous()

  const start = pkg
    .proc(
      'start_index_job',
      { in: { id: odbType.guid(), documentId: odbType.guid() } },
      ({ params: { id, documentId }, body }) => {
        body.query(
          odbQuery()
            .updateTable(knbJobs)
            .set({
              status: 'RUNNING',
              startedAt: odbOracle.utcNow(),
              error: null,
              output: plsqlExpr.concat(
                odbOracle.substrb(knbJobs.output, -3900),
                'Execution started.',
                odbOracle.chr(10),
              ),
            })
            .where(cond.eq(knbJobs.id, id)),
        )
        body.query(
          odbQuery()
            .updateTable(knbDocuments)
            .set({ status: 'INDEXING', error: null, updatedAt: odbOracle.utcNow() })
            .where(cond.eq(knbDocuments.id, documentId))
            .where(cond.ne(knbDocuments.status, 'DELETED')),
        )
        body.commit()
        body.whenOthers((failed) => {
          failed.rollback()
          failed.raise()
        })
      },
    )
    .autonomous()

  const refreshBatch = pkg.proc('refresh_reindex', {}, ({ body }) => {
    const children = knbJobs.as('c')
    const { total, finished, failures } = body.variables({
      total: odbType.integer(),
      finished: odbType.integer(),
      failures: odbType.integer(),
    })
    const failed = cond.or([
      cond.eq(children.status, 'FAILED'),
      cond.eq(children.status, 'CANCELLED'),
    ])
    const complete = cond.or([cond.eq(children.status, 'COMPLETE'), failed])
    body.forQuery(
      'batch',
      odbQuery()
        .selectFrom(knbJobs)
        .select(knbJobs.id)
        .where(cond.eq(knbJobs.jobType, 'REINDEX'))
        .where(cond.eq(knbJobs.status, 'RUNNING')),
      (batch, loop) => {
        loop.query(
          odbQuery()
            .selectFrom(children)
            .select([
              odbOracle.count(),
              odbOracle.count(
                odbOracle.caseWhen(complete, odbLiteral(1), odbOracle.null(), 'NUMBER'),
              ),
              odbOracle.count(
                odbOracle.caseWhen(failed, odbLiteral(1), odbOracle.null(), 'NUMBER'),
              ),
            ])
            .into(total, finished, failures)
            .where(cond.eq(children.parentId, batch.column('id'))),
        )
        loop.query(
          odbQuery()
            .updateTable(knbJobs)
            .set({
              progress: odbOracle.caseWhen(
                cond.eq(total, 0),
                odbLiteral(100),
                odbOracle.trunc(plsqlExpr.divide(plsqlExpr.multiply(100, finished), total)),
                'NUMBER',
              ),
              status: odbOracle.caseWhen(
                cond.lt(finished, total),
                odbLiteral('RUNNING'),
                odbOracle.caseWhen(
                  cond.gt(failures, 0),
                  odbLiteral('FAILED'),
                  odbLiteral('COMPLETE'),
                  'VARCHAR2',
                ),
                'VARCHAR2',
              ),
              error: odbOracle.caseWhen(
                cond.gt(failures, 0),
                plsqlExpr.concat(failures, ' document job(s) failed or were cancelled.'),
                odbOracle.null(),
                'VARCHAR2',
              ),
              completedAt: odbOracle.caseWhen(
                cond.eq(finished, total),
                odbOracle.utcNow(),
                odbOracle.null(),
                'TIMESTAMP',
              ),
              output: plsqlExpr.concat(
                odbOracle.substrb(knbJobs.output, -3500),
                'Documents finished: ',
                finished,
                '/',
                total,
                '; failed/cancelled: ',
                failures,
                '.',
                odbOracle.chr(10),
              ),
            })
            .where(cond.eq(knbJobs.id, batch.column('id'))),
        )
      },
    )
  })

  const extractDocument = pkg
    .proc(
      'extract_document',
      { in: { documentId: odbType.guid() } },
      ({ params: { documentId }, body }) => {
        const {
          owner,
          storage,
          name,
          mimeType,
          size,
          content,
          meta,
          text,
          destOffset,
          srcOffset,
          langContext,
          warning,
          extractionVersion,
        } = body.variables({
          owner: odbType.guid(),
          storage: odbType.guid(),
          name: odbType.string(255),
          mimeType: odbType.string(200),
          size: odbType.number(),
          content: odbType.blob(),
          meta: odbType.clob(),
          text: odbType.clob(),
          destOffset: odbType.custom('INTEGER'),
          srcOffset: odbType.custom('INTEGER'),
          langContext: odbType.custom('INTEGER'),
          warning: odbType.custom('INTEGER'),
          extractionVersion: odbType.string(32),
        })
        body.query(
          odbQuery()
            .selectFrom(knbDocuments)
            .select([
              knbDocuments.ownerId,
              knbDocuments.storageId,
              knbDocuments.extractedText,
              knbDocuments.extractionVersion,
            ])
            .into(owner, storage, text, extractionVersion)
            .where(cond.eq(knbDocuments.id, documentId))
            .where(cond.ne(knbDocuments.status, 'DELETED'))
            .forUpdate(),
        )
        body.ifThen(
          cond.or([
            cond.isNull(text),
            cond.isNull(extractionVersion),
            cond.ne(extractionVersion, '1'),
          ]),
          (extract) => {
            extract.call(odbStorage.read(owner, storage, name, mimeType, size, content, meta))
            extract.ifThen(
              cond.or([
                cond.regexpLike(odbOracle.lower(name), '\\.(txt|md|csv)$'),
                cond.and([
                  cond.eq(odbOracle.lower(mimeType), 'text/plain'),
                  cond.not(
                    cond.regexpLike(
                      odbOracle.lower(name),
                      '\\.(pdf|doc|docx|xls|xlsx|ppt|pptx|html|htm|rtf)$',
                    ),
                  ),
                ]),
              ]),
              (plain) => {
                plain.call(odbDbmsLob.createTemporary(text, true))
                plain.set(destOffset, 1).set(srcOffset, 1).set(langContext, 0)
                plain.call(
                  odbDbmsLob.convertToClob(
                    text,
                    content,
                    odbDbmsLob.LOBMAXSIZE,
                    destOffset,
                    srcOffset,
                    odbOracle.nlsCharsetId(odbLiteral('AL32UTF8')),
                    langContext,
                    warning,
                  ),
                )
                plain.ifThen(cond.ne(warning, 0), (invalid) =>
                  invalid.raiseApplicationError(-20001, odbLiteral('Document is not valid UTF-8')),
                )
              },
              (rich) => rich.set(text, odbDbmsVectorChain.toText(content)),
            )
            extract.ifThen(
              cond.or([cond.isNull(text), cond.eq(odbDbmsLob.getLength(text), 0)]),
              (invalid) =>
                invalid.raiseApplicationError(
                  -20001,
                  odbLiteral('Document contains no extractable text'),
                ),
            )
            extract.query(
              odbQuery()
                .updateTable(knbDocuments)
                .set({ extractedText: text, extractionVersion: '1', chunkConfig: null })
                .where(cond.eq(knbDocuments.id, documentId)),
            )
          },
        )
        for (const lob of [text, content, meta]) {
          body.ifThen(cond.eq(odbDbmsLob.isTemporary(lob), 1), (temporary) =>
            temporary.call(odbDbmsLob.freeTemporary(lob)),
          )
        }
        body.commit()
        body.whenOthers((failed) => {
          failed.rollback()
          for (const lob of [text, content, meta]) {
            failed.ifThen(cond.eq(odbDbmsLob.isTemporary(lob), 1), (temporary) =>
              temporary.call(odbDbmsLob.freeTemporary(lob)),
            )
          }
          failed.raise()
        })
      },
    )
    .autonomous()

  pkg.proc('index_job', {}, ({ body }) => {
    const {
      text,
      embedding,
      embeddingInput,
      model,
      chunkSize,
      overlap,
      chunkBy,
      chunkSplit,
      chunkNormalize,
      chunkConfig,
      previousChunkConfig,
      previousModel,
      previousPassagePrefix,
      previousModelObjectId,
      currentModelObjectId,
      observedModelObjectId,
      expectedDimensions,
      actualDimensions,
      maxInputBytes,
      vocabularyName,
      maxInputTokens,
      modelTokenBudget,
      tokensFit,
      chunkByteLimit,
      maxExtractedChars,
      maxChunks,
      batchSize,
      remaining,
      totalChunks,
      offset,
      sourceLength,
      index,
      chunk,
      fragment,
      normalizedFragment,
      fragmentStart,
      fragmentLength,
      fragmentOffset,
      lowerBound,
      upperBound,
      middle,
      boundary,
      fragmentOverlap,
      normalizedCount,
      normalizedFits,
      chunkMetadata,
      chunkId,
      error,
      output,
      passagePrefix,
      queryPrefix,
      budgetSeconds,
      deadline,
      foundWork,
    } = body.variables({
      text: odbType.clob(),
      embedding: odbType.clob(),
      embeddingInput: odbType.clob(),
      model: odbType.string(128),
      chunkSize: odbType.number(),
      overlap: odbType.number(),
      chunkBy: odbType.string(32),
      chunkSplit: odbType.string(32),
      chunkNormalize: odbType.string(32),
      chunkConfig: odbType.string(256),
      previousChunkConfig: odbType.string(256),
      previousModel: odbType.string(128),
      previousPassagePrefix: odbType.string(64),
      previousModelObjectId: odbType.number(),
      currentModelObjectId: odbType.number(),
      observedModelObjectId: odbType.number(),
      expectedDimensions: odbType.number(),
      actualDimensions: odbType.number(),
      maxInputBytes: odbType.number(),
      vocabularyName: odbType.string(128),
      maxInputTokens: odbType.number(),
      modelTokenBudget: odbType.number(),
      tokensFit: odbType.boolean(),
      chunkByteLimit: odbType.number(),
      maxExtractedChars: odbType.number(),
      maxChunks: odbType.number(),
      batchSize: odbType.number(),
      remaining: odbType.integer(),
      totalChunks: odbType.integer(),
      offset: odbType.number(),
      sourceLength: odbType.number(),
      index: odbType.integer(),
      chunk: odbType.string(32767),
      fragment: odbType.string(32767),
      normalizedFragment: odbType.string(32767),
      fragmentStart: odbType.number(),
      fragmentLength: odbType.number(),
      fragmentOffset: odbType.number(),
      lowerBound: odbType.number(),
      upperBound: odbType.number(),
      middle: odbType.number(),
      boundary: odbType.number(),
      fragmentOverlap: odbType.number(),
      normalizedCount: odbType.integer(),
      normalizedFits: odbType.boolean(),
      chunkMetadata: odbJson.object,
      chunkId: odbType.guid(),
      error: odbType.string(2000),
      output: odbType.string(4000),
      passagePrefix: odbType.string(64),
      queryPrefix: odbType.string(64),
      budgetSeconds: odbType.number(),
      deadline: odbType.timestamp(),
      foundWork: odbType.boolean(),
    })
    body.query(
      odbQuery()
        .selectFrom(settingsStore)
        .select(odbOracle.toNumber(odbDbmsLob.substr(settingsStore.value, 2000, 1)))
        .into(budgetSeconds)
        .where(cond.eq(settingsStore.id, 'KNOBA_INDEX_BUDGET_SECONDS')),
    )
    body.ifThen(
      cond.or([
        cond.isNull(budgetSeconds),
        cond.lt(budgetSeconds, 1),
        cond.gt(budgetSeconds, 86400),
        cond.ne(budgetSeconds, odbOracle.trunc(budgetSeconds)),
      ]),
      (invalid) =>
        invalid.raiseApplicationError(-20001, odbLiteral('Invalid Knoba indexing time budget')),
    )
    body.set(
      deadline,
      plsqlExpr.add(odbOracle.utcNow(), plsqlExpr.interval(budgetSeconds, 'SECOND')),
    )
    body.set(foundWork, true)
    body.while(
      cond.and([cond.eq(foundWork, true), cond.lt(odbOracle.utcNow(), deadline)]),
      (worker) => {
        worker.block((lock) => {
          const busy = lock.exception('indexing_busy', -54)
          lock.query(
            odbQuery()
              .selectFrom(settingsStore)
              .select(odbDbmsLob.substr(settingsStore.value, 128, 1))
              .into(model)
              .where(cond.eq(settingsStore.id, 'KNOBA_ACTIVE_MODEL'))
              .forUpdate({ nowait: true }),
          )
          lock.when(busy, (skipped) => {
            skipped.call(
              odbDbmsOutput.putLine(
                odbLiteral('Skipped: another indexing operation holds the global lock.'),
              ),
            )
            skipped.return()
          })
        })
        worker.call(recover.invoke())
        worker.set(foundWork, false)
        worker.forQuery(
          'j',
          odbQuery()
            .selectFrom(knbJobs)
            .select([
              knbJobs.id,
              knbJobs.documentId,
              knbJobs.jobType,
              knbJobs.output,
              knbJobs.modelName,
              knbJobs.modelObjectId,
              knbJobs.passagePrefix,
              knbJobs.vocabularyName,
              knbJobs.maxInputTokens,
              knbJobs.totalChunks,
              knbJobs.embeddingBatchSize,
            ])
            .where(cond.eq(knbJobs.status, 'QUEUED'))
            .orderBy(knbJobs.createdAt)
            .orderBy(knbJobs.id)
            .limit(1),
          (job, loop) => {
            const jobId = job.column('id')
            const documentId = job.column('document_id')
            loop
              .set(foundWork, true)
              .set(error, null)
              .set(text, null)
              .set(embedding, null)
              .set(embeddingInput, null)
            loop.call(start.invoke(jobId, documentId))
            loop.set(output, job.column('output'))
            loop.call(log.invoke(plsqlExpr.concat(odbLiteral('Started job '), jobId), output))
            loop.savepoint('index_start')
            loop.block((work) => {
              work.call(requireInstalledModel.invoke(model))
              work.ifThen(
                cond.eq(job.column('job_type'), 'REINDEX'),
                (reindex) => {
                  const documents = knbDocuments.as('d')
                  const pending = knbJobs.as('q')
                  reindex.query(
                    odbQuery()
                      .insertInto(knbJobs)
                      .fromSelect(
                        ['id', 'parentId', 'documentId', 'jobType', 'status', 'progress'],
                        odbQuery()
                          .selectFrom(documents)
                          .leftJoin(
                            pending,
                            cond.and([
                              cond.eq(pending.documentId, documents.id),
                              cond.or([
                                cond.eq(pending.status, 'QUEUED'),
                                cond.eq(pending.status, 'RUNNING'),
                              ]),
                            ]),
                          )
                          .select([
                            odbOracle.lower(odbOracle.rawToHex(odbOracle.sysGuid())),
                            jobId,
                            documents.id,
                            odbLiteral('INDEX'),
                            odbLiteral('QUEUED'),
                            odbLiteral(0),
                          ])
                          .where(cond.ne(documents.status, 'DELETED'))
                          .where(cond.isNull(pending.id)),
                      ),
                  )
                  const children = knbJobs.as('child')
                  reindex.query(
                    odbQuery()
                      .updateTable(children)
                      .set({ parentId: jobId, totalChunks: null })
                      .where(cond.eq(children.jobType, 'INDEX'))
                      .where(cond.eq(children.status, 'QUEUED'))
                      .where(
                        cond.exists(
                          odbQuery()
                            .selectFrom(documents)
                            .select(documents.id)
                            .where(cond.eq(documents.id, children.documentId))
                            .where(cond.ne(documents.status, 'DELETED')),
                        ),
                      ),
                  )
                  reindex.query(
                    odbQuery()
                      .updateTable(documents)
                      .set({ status: 'QUEUED', error: null, updatedAt: odbOracle.utcNow() })
                      .where(cond.ne(documents.status, 'DELETED'))
                      .where(
                        cond.exists(
                          odbQuery()
                            .selectFrom(children)
                            .select(children.id)
                            .where(cond.eq(children.documentId, documents.id))
                            .where(cond.eq(children.parentId, jobId))
                            .where(cond.eq(children.status, 'QUEUED')),
                        ),
                      ),
                  )
                  reindex.call(
                    log.invoke(
                      odbLiteral('Reindex batch expanded; waiting for document jobs.'),
                      output,
                    ),
                  )
                },
                (indexing) => {
                  indexing.ifThen(cond.isNotNull(job.column('total_chunks')), (resume) => {
                    resume.set(model, job.column('model_name'))
                    resume.call(requireInstalledModel.invoke(model))
                  })
                  indexing.call(modelObject.invoke(model, currentModelObjectId))
                  indexing.ifThen(
                    cond.and([
                      cond.isNotNull(job.column('total_chunks')),
                      cond.or([
                        cond.isNull(job.column('model_object_id')),
                        cond.ne(job.column('model_object_id'), currentModelObjectId),
                      ]),
                    ]),
                    (invalid) =>
                      invalid.raiseApplicationError(
                        -20001,
                        odbLiteral('Model changed during indexing; retry the document'),
                      ),
                  )
                  indexing.call(extractDocument.invoke(documentId))
                  indexing.query(
                    odbQuery()
                      .selectFrom(knbDocuments)
                      .select([
                        knbDocuments.extractedText,
                        knbDocuments.chunkConfig,
                        knbDocuments.modelName,
                        knbDocuments.passagePrefix,
                        knbDocuments.embeddingDimensions,
                        knbDocuments.modelObjectId,
                      ])
                      .into(
                        text,
                        previousChunkConfig,
                        previousModel,
                        previousPassagePrefix,
                        expectedDimensions,
                        previousModelObjectId,
                      )
                      .where(cond.eq(knbDocuments.id, documentId))
                      .where(cond.ne(knbDocuments.status, 'DELETED'))
                      .forUpdate(),
                  )
                  indexing.ifThen(
                    cond.isNull(job.column('total_chunks')),
                    (prepare) => {
                      prepare.call(modelPrefixes.invoke(model, passagePrefix, queryPrefix))
                      prepare.call(modelInputLimit.invoke(model, maxInputBytes))
                      prepare.call(modelTokenizer.invoke(model, vocabularyName, maxInputTokens))
                      prepare.set(
                        chunkByteLimit,
                        plsqlExpr.subtract(
                          maxInputBytes,
                          odbOracle.nvl(odbOracle.lengthb(passagePrefix), odbLiteral(0)),
                        ),
                      )
                      prepare.ifThen(cond.lt(chunkByteLimit, 1), (invalid) =>
                        invalid.raiseApplicationError(
                          -20001,
                          odbLiteral('Passage prefix exceeds the model input limit'),
                        ),
                      )
                      for (const [id, target] of [
                        ['KNOBA_CHUNK_SIZE', chunkSize],
                        ['KNOBA_CHUNK_OVERLAP', overlap],
                        ['KNOBA_MAX_EXTRACTED_CHARS', maxExtractedChars],
                        ['KNOBA_MAX_CHUNKS_PER_DOCUMENT', maxChunks],
                        ['KNOBA_EMBEDDING_BATCH_SIZE', batchSize],
                      ] as const) {
                        prepare.query(
                          odbQuery()
                            .selectFrom(settingsStore)
                            .select(
                              odbOracle.toNumber(odbDbmsLob.substr(settingsStore.value, 2000, 1)),
                            )
                            .into(target)
                            .where(cond.eq(settingsStore.id, id)),
                        )
                      }
                      for (const [id, target] of [
                        ['KNOBA_CHUNK_BY', chunkBy],
                        ['KNOBA_CHUNK_SPLIT', chunkSplit],
                        ['KNOBA_CHUNK_NORMALIZE', chunkNormalize],
                      ] as const) {
                        prepare.query(
                          odbQuery()
                            .selectFrom(settingsStore)
                            .select(odbDbmsLob.substr(settingsStore.value, 32, 1))
                            .into(target)
                            .where(cond.eq(settingsStore.id, id)),
                        )
                      }
                      prepare.ifThen(cond.eq(chunkBy, 'auto'), (automatic) =>
                        automatic.ifThen(
                          cond.isNotNull(vocabularyName),
                          (known) => known.set(chunkBy, odbLiteral('vocabulary')),
                          (unknown) => unknown.set(chunkBy, odbLiteral('words')),
                        ),
                      )
                      prepare.set(modelTokenBudget, null)
                      prepare.ifThen(cond.isNotNull(maxInputTokens), (configured) =>
                        configured.set(modelTokenBudget, plsqlExpr.subtract(maxInputTokens, 32)),
                      )
                      prepare.ifThen(
                        cond.or([
                          cond.isNull(model),
                          cond.isNull(chunkSize),
                          cond.isNull(overlap),
                          cond.isNull(chunkBy),
                          cond.not(
                            cond.regexpLike(chunkBy, '^(characters|words|vocabulary)$', 'c'),
                          ),
                          cond.and([
                            cond.eq(chunkBy, 'vocabulary'),
                            cond.or([
                              cond.isNull(vocabularyName),
                              cond.isNull(modelTokenBudget),
                              cond.gt(chunkSize, modelTokenBudget),
                            ]),
                          ]),
                          cond.isNull(chunkSplit),
                          cond.not(
                            cond.regexpLike(
                              chunkSplit,
                              '^(none|space|newline|blankline|recursively|sentence)$',
                              'c',
                            ),
                          ),
                          cond.isNull(chunkNormalize),
                          cond.not(cond.regexpLike(chunkNormalize, '^(none|all)$', 'c')),
                          cond.and([
                            cond.eq(chunkBy, 'characters'),
                            cond.eq(chunkSplit, 'sentence'),
                          ]),
                          cond.and([
                            cond.eq(chunkBy, 'characters'),
                            cond.or([cond.lt(chunkSize, 50), cond.gt(chunkSize, 4000)]),
                          ]),
                          cond.and([
                            cond.or([cond.eq(chunkBy, 'words'), cond.eq(chunkBy, 'vocabulary')]),
                            cond.or([cond.lt(chunkSize, 10), cond.gt(chunkSize, 1000)]),
                          ]),
                          cond.ne(chunkSize, odbOracle.trunc(chunkSize)),
                          cond.lt(overlap, 0),
                          cond.and([
                            cond.ne(overlap, 0),
                            cond.or([
                              cond.lt(
                                plsqlExpr.multiply(overlap, 100),
                                plsqlExpr.multiply(chunkSize, 5),
                              ),
                              cond.gt(
                                plsqlExpr.multiply(overlap, 100),
                                plsqlExpr.multiply(chunkSize, 20),
                              ),
                            ]),
                          ]),
                          cond.ne(overlap, odbOracle.trunc(overlap)),
                          cond.isNull(maxExtractedChars),
                          cond.lt(maxExtractedChars, 1),
                          cond.ne(maxExtractedChars, odbOracle.trunc(maxExtractedChars)),
                          cond.isNull(maxChunks),
                          cond.lt(maxChunks, 1),
                          cond.ne(maxChunks, odbOracle.trunc(maxChunks)),
                          cond.isNull(batchSize),
                          cond.lt(batchSize, 1),
                          cond.gt(batchSize, 1000),
                          cond.ne(batchSize, odbOracle.trunc(batchSize)),
                        ]),
                        (invalid) =>
                          invalid.raiseApplicationError(
                            -20001,
                            odbLiteral('Invalid Knoba indexing configuration'),
                          ),
                      )
                      prepare.ifThen(
                        cond.or([cond.isNull(text), cond.eq(odbDbmsLob.getLength(text), 0)]),
                        (invalid) =>
                          invalid.raiseApplicationError(
                            -20001,
                            odbLiteral('Document contains no extractable text'),
                          ),
                      )
                      prepare.ifThen(
                        cond.gt(odbDbmsLob.getLength(text), maxExtractedChars),
                        (invalid) =>
                          invalid.raiseApplicationError(
                            -20001,
                            plsqlExpr.concat(
                              'Extracted text exceeds the configured character limit: ',
                              maxExtractedChars,
                            ),
                          ),
                      )
                      prepare.set(
                        chunkConfig,
                        plsqlExpr.concat(
                          'native-v3:',
                          chunkBy,
                          ':',
                          chunkSize,
                          ':',
                          overlap,
                          ':',
                          chunkSplit,
                          ':',
                          chunkNormalize,
                          ':',
                          chunkByteLimit,
                          ':',
                          odbOracle.nvl(vocabularyName, odbLiteral('-')),
                          ':',
                          odbOracle.nvl(maxInputTokens, odbLiteral(0)),
                          ':',
                          odbOracle.nvl(odbOracle.lengthb(passagePrefix), odbLiteral(0)),
                          ':',
                          odbOracle.nvl(passagePrefix, odbLiteral('-')),
                        ),
                      )
                      prepare.query(
                        odbQuery()
                          .selectFrom(knbChunks)
                          .select(odbOracle.count())
                          .into(totalChunks)
                          .where(cond.eq(knbChunks.documentId, documentId)),
                      )
                      prepare.ifThen(
                        cond.and([
                          cond.eq(previousChunkConfig, chunkConfig),
                          cond.gt(totalChunks, 0),
                        ]),
                        (reuse) => {
                          reuse.ifThen(cond.gt(totalChunks, maxChunks), (invalid) =>
                            invalid.raiseApplicationError(
                              -20001,
                              plsqlExpr.concat(
                                'Document exceeds the configured chunk limit: ',
                                maxChunks,
                              ),
                            ),
                          )
                          reuse.ifThen(
                            cond.or([
                              cond.ne(odbOracle.nvl(previousModel, odbOracle.chr(1)), model),
                              cond.isNull(previousModelObjectId),
                              cond.ne(previousModelObjectId, currentModelObjectId),
                              cond.ne(
                                odbOracle.nvl(previousPassagePrefix, odbOracle.chr(1)),
                                odbOracle.nvl(passagePrefix, odbOracle.chr(1)),
                              ),
                            ]),
                            (reembed) => {
                              reembed.set(expectedDimensions, null)
                              const documentChunks = knbChunks.as('document_chunk')
                              reembed.query(
                                odbQuery()
                                  .deleteFrom(knbVectors)
                                  .where(
                                    cond.exists(
                                      odbQuery()
                                        .selectFrom(documentChunks)
                                        .select(documentChunks.id)
                                        .where(cond.eq(documentChunks.documentId, documentId))
                                        .where(cond.eq(documentChunks.id, knbVectors.chunkId)),
                                    ),
                                  ),
                              )
                              reembed.query(
                                odbQuery()
                                  .updateTable(knbChunks)
                                  .set({ modelName: model })
                                  .where(cond.eq(knbChunks.documentId, documentId)),
                              )
                            },
                          )
                        },
                        (rechunk) => {
                          rechunk.set(expectedDimensions, null)
                          rechunk.query(
                            odbQuery()
                              .deleteFrom(knbChunks)
                              .where(cond.eq(knbChunks.documentId, documentId)),
                          )
                          rechunk.set(index, 0)
                          const chunkSource = odbDbmsVectorChain.chunks(text, {
                            by: chunkBy,
                            vocabulary: odbOracle.caseWhen(
                              cond.eq(chunkBy, 'vocabulary'),
                              vocabularyName,
                              odbOracle.null(),
                              'VARCHAR2',
                            ),
                            max: chunkSize,
                            overlap,
                            split: chunkSplit,
                            normalize: odbLiteral('none'),
                            limit: odbLiteral(4000),
                          })
                          rechunk.forQuery(
                            'native_chunk',
                            odbQuery()
                              .selectFrom(chunkSource)
                              .select('column_value')
                              .orderBy(
                                odbOracle.toNumber(
                                  odbOracle.jsonValue('column_value', odbLiteral('$.chunk_id'), {
                                    errorOnError: true,
                                  }),
                                ),
                              ),
                            (nativeChunk, chunking) => {
                              chunking.set(
                                chunkMetadata,
                                odbJson.parse(nativeChunk.column('column_value')),
                              )
                              chunking.call(odbJson.onError(chunkMetadata, odbLiteral(1)))
                              chunking.set(
                                chunk,
                                odbJson.getString(chunkMetadata, odbLiteral('chunk_data')),
                              )
                              chunking.set(
                                offset,
                                odbJson.getNumber(chunkMetadata, odbLiteral('chunk_offset')),
                              )
                              chunking.set(
                                sourceLength,
                                odbJson.getNumber(chunkMetadata, odbLiteral('chunk_length')),
                              )
                              chunking.ifThen(
                                cond.or([
                                  cond.isNull(offset),
                                  cond.lt(offset, 1),
                                  cond.isNull(sourceLength),
                                  cond.lt(sourceLength, 1),
                                ]),
                                (invalid) =>
                                  invalid.raiseApplicationError(
                                    -20001,
                                    odbLiteral('Oracle returned invalid chunk location metadata'),
                                  ),
                              )
                              chunking.ifThen(
                                cond.and([
                                  cond.isNotNull(chunk),
                                  cond.regexpLike(chunk, '[^[:space:]]'),
                                ]),
                                (nonempty) => {
                                  nonempty.ifThen(
                                    cond.or([
                                      cond.lt(sourceLength, odbOracle.length2(chunk)),
                                      cond.gt(
                                        plsqlExpr.add(offset, sourceLength),
                                        plsqlExpr.add(odbDbmsLob.getLength(text), 1),
                                      ),
                                      cond.isNull(
                                        odbDbmsLob.substr(text, odbOracle.length2(chunk), offset),
                                      ),
                                      cond.ne(
                                        odbDbmsLob.substr(text, odbOracle.length2(chunk), offset),
                                        chunk,
                                      ),
                                      cond.and([
                                        cond.gt(sourceLength, odbOracle.length2(chunk)),
                                        cond.regexpLike(
                                          odbOracle.substrClob(
                                            text,
                                            plsqlExpr.add(offset, odbOracle.length2(chunk)),
                                            plsqlExpr.subtract(
                                              sourceLength,
                                              odbOracle.length2(chunk),
                                            ),
                                          ),
                                          '[^[:space:]]',
                                        ),
                                      ]),
                                    ]),
                                    (invalid) =>
                                      invalid.raiseApplicationError(
                                        -20001,
                                        odbLiteral(
                                          'Oracle returned inconsistent chunk source offsets',
                                        ),
                                      ),
                                  )
                                  nonempty.set(fragmentStart, 1)
                                  nonempty.while(
                                    cond.lte(fragmentStart, odbOracle.length4(chunk)),
                                    (split) => {
                                      split.set(lowerBound, 0)
                                      split.set(
                                        upperBound,
                                        plsqlExpr.add(
                                          plsqlExpr.subtract(
                                            odbOracle.length4(chunk),
                                            fragmentStart,
                                          ),
                                          1,
                                        ),
                                      )
                                      split.while(cond.lt(lowerBound, upperBound), (search) => {
                                        search.set(
                                          middle,
                                          plsqlExpr.subtract(upperBound, lowerBound),
                                        )
                                        search.set(middle, plsqlExpr.add(middle, 1))
                                        search.set(
                                          middle,
                                          odbOracle.floor(plsqlExpr.divide(middle, 2)),
                                        )
                                        search.set(middle, plsqlExpr.add(lowerBound, middle))
                                        search.ifThen(
                                          cond.lte(
                                            odbOracle.lengthb(
                                              odbOracle.substr4(chunk, fragmentStart, middle),
                                            ),
                                            chunkByteLimit,
                                          ),
                                          (fits) => fits.set(lowerBound, middle),
                                          (tooLong) =>
                                            tooLong.set(upperBound, plsqlExpr.subtract(middle, 1)),
                                        )
                                      })
                                      split.ifThen(cond.eq(lowerBound, 0), (invalid) =>
                                        invalid.raiseApplicationError(
                                          -20001,
                                          odbLiteral(
                                            'A source character exceeds the model input limit',
                                          ),
                                        ),
                                      )
                                      split.set(fragmentLength, lowerBound)
                                      split.ifThen(
                                        cond.lt(
                                          plsqlExpr.subtract(
                                            odbOracle.length4(chunk),
                                            fragmentStart,
                                          ),
                                          fragmentLength,
                                        ),
                                        (last) => last.set(boundary, 0),
                                        (partial) => {
                                          partial.set(
                                            boundary,
                                            odbOracle.instr4(
                                              odbOracle.substr4(
                                                chunk,
                                                fragmentStart,
                                                fragmentLength,
                                              ),
                                              odbLiteral(' '),
                                              -1,
                                            ),
                                          )
                                          partial.ifThen(
                                            cond.gt(
                                              boundary,
                                              odbOracle.floor(plsqlExpr.divide(fragmentLength, 2)),
                                            ),
                                            (word) => word.set(fragmentLength, boundary),
                                          )
                                        },
                                      )
                                      split.set(normalizedFits, false)
                                      split.while(cond.eq(normalizedFits, false), (normalize) => {
                                        normalize.set(
                                          fragment,
                                          odbOracle.substr4(chunk, fragmentStart, fragmentLength),
                                        )
                                        normalize.set(normalizedFragment, fragment)
                                        normalize.ifThen(
                                          cond.and([
                                            cond.eq(chunkNormalize, 'all'),
                                            cond.regexpLike(fragment, '[^[:space:]]'),
                                          ]),
                                          (native) => {
                                            native.set(normalizedCount, 0)
                                            const normalizer = odbDbmsVectorChain.chunks(fragment, {
                                              by: odbLiteral('characters'),
                                              max: odbLiteral(4000),
                                              overlap: odbLiteral(0),
                                              split: odbLiteral('none'),
                                              normalize: chunkNormalize,
                                              limit: odbLiteral(4000),
                                            })
                                            native.forQuery(
                                              'normalized',
                                              odbQuery()
                                                .selectFrom(normalizer)
                                                .select('column_value'),
                                              (row, result) => {
                                                result.set(
                                                  normalizedCount,
                                                  plsqlExpr.add(normalizedCount, 1),
                                                )
                                                result.set(
                                                  chunkMetadata,
                                                  odbJson.parse(row.column('column_value')),
                                                )
                                                result.call(
                                                  odbJson.onError(chunkMetadata, odbLiteral(1)),
                                                )
                                                result.set(
                                                  normalizedFragment,
                                                  odbJson.getString(
                                                    chunkMetadata,
                                                    odbLiteral('chunk_data'),
                                                  ),
                                                )
                                              },
                                            )
                                            native.ifThen(cond.ne(normalizedCount, 1), (invalid) =>
                                              invalid.raiseApplicationError(
                                                -20001,
                                                odbLiteral(
                                                  'Oracle returned invalid normalized passage',
                                                ),
                                              ),
                                            )
                                          },
                                        )
                                        normalize.ifThen(
                                          cond.and([
                                            cond.isNotNull(vocabularyName),
                                            cond.isNotNull(normalizedFragment),
                                          ]),
                                          (tokenized) =>
                                            tokenized.call(
                                              tokenBudget.invoke(
                                                plsqlExpr.concat(passagePrefix, normalizedFragment),
                                                vocabularyName,
                                                modelTokenBudget,
                                                tokensFit,
                                              ),
                                            ),
                                          (unrestricted) => unrestricted.set(tokensFit, true),
                                        )
                                        normalize.ifThen(
                                          cond.or([
                                            cond.gt(
                                              odbOracle.lengthb(normalizedFragment),
                                              chunkByteLimit,
                                            ),
                                            cond.eq(tokensFit, false),
                                          ]),
                                          (tooLong) => {
                                            tooLong.ifThen(cond.lte(fragmentLength, 1), (invalid) =>
                                              invalid.raiseApplicationError(
                                                -20001,
                                                odbLiteral(
                                                  'A normalized character exceeds the model input limit',
                                                ),
                                              ),
                                            )
                                            tooLong.set(
                                              fragmentLength,
                                              odbOracle.floor(plsqlExpr.divide(fragmentLength, 2)),
                                            )
                                          },
                                          (fits) => fits.set(normalizedFits, true),
                                        )
                                      })
                                      split.ifThen(
                                        cond.and([
                                          cond.isNotNull(normalizedFragment),
                                          cond.regexpLike(normalizedFragment, '[^[:space:]]'),
                                        ]),
                                        (passage) => {
                                          passage.ifThen(cond.gte(index, maxChunks), (invalid) =>
                                            invalid.raiseApplicationError(
                                              -20001,
                                              plsqlExpr.concat(
                                                'Document exceeds the configured chunk limit: ',
                                                maxChunks,
                                              ),
                                            ),
                                          )
                                          passage.set(
                                            fragmentOffset,
                                            plsqlExpr.add(
                                              offset,
                                              odbOracle.nvl(
                                                odbOracle.length2(
                                                  odbOracle.substr4(
                                                    chunk,
                                                    1,
                                                    plsqlExpr.subtract(fragmentStart, 1),
                                                  ),
                                                ),
                                                odbLiteral(0),
                                              ),
                                            ),
                                          )
                                          passage.set(
                                            chunkId,
                                            odbOracle.lower(
                                              odbOracle.rawToHex(odbOracle.sysGuid()),
                                            ),
                                          )
                                          passage.insertInto(knbChunks, {
                                            id: chunkId,
                                            documentId,
                                            chunkIndex: index,
                                            sourceOffset: fragmentOffset,
                                            sourceLength: odbOracle.length2(fragment),
                                            content: normalizedFragment,
                                            modelName: model,
                                          })
                                          passage.set(index, plsqlExpr.add(index, 1))
                                        },
                                      )
                                      split.set(fragmentOverlap, 0)
                                      split.ifThen(
                                        cond.lte(
                                          plsqlExpr.add(fragmentStart, fragmentLength),
                                          odbOracle.length4(chunk),
                                        ),
                                        (more) => {
                                          more.set(
                                            fragmentOverlap,
                                            odbOracle.floor(
                                              plsqlExpr.divide(
                                                plsqlExpr.multiply(fragmentLength, overlap),
                                                chunkSize,
                                              ),
                                            ),
                                          )
                                        },
                                      )
                                      split.set(
                                        fragmentStart,
                                        plsqlExpr.subtract(
                                          plsqlExpr.add(fragmentStart, fragmentLength),
                                          fragmentOverlap,
                                        ),
                                      )
                                    },
                                  )
                                },
                              )
                            },
                          )
                          rechunk.ifThen(cond.eq(index, 0), (invalid) =>
                            invalid.raiseApplicationError(
                              -20001,
                              odbLiteral('Document contains no non-empty chunks'),
                            ),
                          )
                          rechunk.set(totalChunks, index)
                        },
                      )
                      prepare.query(
                        odbQuery()
                          .updateTable(knbDocuments)
                          .set({
                            chunkConfig,
                            modelName: model,
                            passagePrefix,
                            embeddingDimensions: expectedDimensions,
                            modelObjectId: currentModelObjectId,
                          })
                          .where(cond.eq(knbDocuments.id, documentId)),
                      )
                      prepare.query(
                        odbQuery()
                          .updateTable(knbJobs)
                          .set({
                            modelName: model,
                            modelObjectId: currentModelObjectId,
                            chunkSize,
                            chunkOverlap: overlap,
                            passagePrefix,
                            vocabularyName,
                            maxInputTokens,
                            totalChunks,
                            embeddingBatchSize: batchSize,
                          })
                          .where(cond.eq(knbJobs.id, jobId)),
                      )
                    },
                    (resume) => {
                      resume.set(model, job.column('model_name'))
                      resume.set(passagePrefix, job.column('passage_prefix'))
                      resume.call(modelTokenizer.invoke(model, vocabularyName, maxInputTokens))
                      resume.ifThen(
                        cond.or([
                          cond.ne(
                            odbOracle.nvl(vocabularyName, odbOracle.chr(1)),
                            odbOracle.nvl(job.column('vocabulary_name'), odbOracle.chr(1)),
                          ),
                          cond.ne(
                            odbOracle.nvl(maxInputTokens, odbLiteral(0)),
                            odbOracle.nvl(job.column('max_input_tokens'), odbLiteral(0)),
                          ),
                        ]),
                        (invalid) =>
                          invalid.raiseApplicationError(
                            -20001,
                            odbLiteral(
                              'Model tokenizer changed during indexing; retry the document',
                            ),
                          ),
                      )
                      resume.set(totalChunks, job.column('total_chunks'))
                      resume.set(batchSize, job.column('embedding_batch_size'))
                    },
                  )

                  const pendingChunks = knbChunks.as('pending_chunk')
                  const pendingVectors = knbVectors.as('pending_vector')
                  indexing.call(modelInputLimit.invoke(model, maxInputBytes))
                  const pendingQuery = () =>
                    odbQuery()
                      .selectFrom(pendingChunks)
                      .leftJoin(pendingVectors, cond.eq(pendingVectors.chunkId, pendingChunks.id))
                      .where(cond.eq(pendingChunks.documentId, documentId))
                      .where(cond.isNull(pendingVectors.chunkId))
                  indexing.forQuery(
                    'pending',
                    pendingQuery()
                      .select([pendingChunks.id, pendingChunks.content])
                      .orderBy(pendingChunks.chunkIndex)
                      .limit(batchSize),
                    (pending, batch) => {
                      batch.call(modelObject.invoke(model, observedModelObjectId))
                      batch.ifThen(
                        cond.ne(observedModelObjectId, currentModelObjectId),
                        (invalid) =>
                          invalid.raiseApplicationError(
                            -20001,
                            odbLiteral('Model changed during indexing; retry the document'),
                          ),
                      )
                      batch.ifThen(
                        cond.gt(
                          odbOracle.lengthb(
                            plsqlExpr.concat(
                              passagePrefix,
                              odbDbmsLob.substr(pending.column('content'), 4000, 1),
                            ),
                          ),
                          maxInputBytes,
                        ),
                        (invalid) =>
                          invalid.raiseApplicationError(
                            -20001,
                            odbLiteral('Passage exceeds the model input limit; reindex required'),
                          ),
                      )
                      batch.set(
                        embeddingInput,
                        odbOracle.toClob(
                          plsqlExpr.concat(passagePrefix, pending.column('content')),
                        ),
                      )
                      batch.call(odbAIModels.embed(model, embeddingInput, embedding))
                      batch.call(modelObject.invoke(model, observedModelObjectId))
                      batch.ifThen(
                        cond.ne(observedModelObjectId, currentModelObjectId),
                        (invalid) =>
                          invalid.raiseApplicationError(
                            -20001,
                            odbLiteral('Model changed during indexing; retry the document'),
                          ),
                      )
                      batch.ifThen(
                        cond.eq(odbDbmsLob.isTemporary(embeddingInput), 1),
                        (temporary) => temporary.call(odbDbmsLob.freeTemporary(embeddingInput)),
                      )
                      batch.set(embeddingInput, null)
                      batch.call(
                        validateEmbedding.invoke(
                          model,
                          embedding,
                          expectedDimensions,
                          actualDimensions,
                        ),
                      )
                      batch.ifThen(cond.isNull(expectedDimensions), (first) => {
                        first.set(expectedDimensions, actualDimensions)
                        first.query(
                          odbQuery()
                            .updateTable(knbDocuments)
                            .set({ embeddingDimensions: expectedDimensions })
                            .where(cond.eq(knbDocuments.id, documentId)),
                        )
                      })
                      batch.query(
                        odbQuery()
                          .insertInto('knb_chunk_vectors')
                          .values({
                            chunk_id: pending.column('id'),
                            embedding: plsqlExpr.call('VECTOR', 'TO_VECTOR', embedding),
                          }),
                      )
                      batch.ifThen(cond.eq(odbDbmsLob.isTemporary(embedding), 1), (temporary) =>
                        temporary.call(odbDbmsLob.freeTemporary(embedding)),
                      )
                      batch.set(embedding, null)
                    },
                  )
                  indexing.query(pendingQuery().select(odbOracle.count()).into(remaining))
                  indexing.ifThen(cond.eq(remaining, 0), (done) => {
                    done.query(
                      odbQuery()
                        .updateTable(knbDocuments)
                        .set({
                          status: 'READY',
                          modelName: model,
                          error: null,
                          updatedAt: odbOracle.utcNow(),
                        })
                        .where(cond.eq(knbDocuments.id, documentId)),
                    )
                  })
                  indexing.query(
                    odbQuery()
                      .updateTable(knbJobs)
                      .set({
                        status: odbOracle.caseWhen(
                          cond.eq(remaining, 0),
                          odbLiteral('COMPLETE'),
                          odbLiteral('QUEUED'),
                          'VARCHAR2',
                        ),
                        progress: odbOracle.trunc(
                          plsqlExpr.subtract(
                            100,
                            plsqlExpr.divide(plsqlExpr.multiply(100, remaining), totalChunks),
                          ),
                        ),
                        completedAt: odbOracle.caseWhen(
                          cond.eq(remaining, 0),
                          odbOracle.utcNow(),
                          odbOracle.null(),
                          'TIMESTAMP',
                        ),
                      })
                      .where(cond.eq(knbJobs.id, jobId)),
                  )
                  indexing.ifThen(cond.eq(odbDbmsLob.isTemporary(text), 1), (temporary) =>
                    temporary.call(odbDbmsLob.freeTemporary(text)),
                  )
                  indexing.call(
                    log.invoke(
                      plsqlExpr.concat(odbLiteral('Remaining chunks: '), remaining),
                      output,
                    ),
                  )
                },
              )
              work.whenOthers((failed) => {
                failed.set(error, odbOracle.substr(odbOracle.sqlerrm(), 1, 2000))
                failed.call(log.invoke(error, output))
                failed.call(odbDbmsOutput.putLine(odbDbmsUtility.formatErrorBacktrace()))
                failed.set(
                  output,
                  odbOracle.substrb(
                    plsqlExpr.concat(
                      output,
                      odbOracle.substrb(odbDbmsUtility.formatErrorBacktrace(), 1, 4000),
                    ),
                    -4000,
                  ),
                )
                failed.rollback('index_start')
                failed.query(
                  odbQuery()
                    .updateTable(knbJobs)
                    .set({ status: 'FAILED', error, completedAt: odbOracle.utcNow() })
                    .where(cond.eq(knbJobs.id, jobId)),
                )
                failed.ifThen(cond.isNotNull(documentId), (document) =>
                  document.query(
                    odbQuery()
                      .updateTable(knbDocuments)
                      .set({ status: 'FAILED', error, updatedAt: odbOracle.utcNow() })
                      .where(cond.eq(knbDocuments.id, documentId)),
                  ),
                )
                for (const lob of [text, embedding, embeddingInput]) {
                  failed.ifThen(cond.eq(odbDbmsLob.isTemporary(lob), 1), (temporary) =>
                    temporary.call(odbDbmsLob.freeTemporary(lob)),
                  )
                }
              })
            })
            loop.query(
              odbQuery().updateTable(knbJobs).set({ output }).where(cond.eq(knbJobs.id, jobId)),
            )
            loop.call(refreshBatch.invoke())
          },
        )
        worker.commit()
      },
    )
    body.ifThen(cond.eq(foundWork, false), (empty) =>
      empty.call(odbDbmsOutput.putLine(odbLiteral('No queued indexing jobs.'))),
    )
  })

  const status = pkg.proc(
    'read_status',
    {
      out: {
        readyCount: odbType.integer(),
        queuedCount: odbType.integer(),
        indexingCount: odbType.integer(),
        failedCount: odbType.integer(),
        unindexedCount: odbType.integer(),
        reindexing: odbType.integer(),
      },
    },
    ({ params, body }) => {
      const { model, objectId, passagePrefix, queryPrefix } = body.variables({
        model: odbType.string(128),
        objectId: odbType.number(),
        passagePrefix: odbType.string(64),
        queryPrefix: odbType.string(64),
      })
      body.query(
        odbQuery()
          .selectFrom(settingsStore)
          .select(odbDbmsLob.substr(settingsStore.value, 128, 1))
          .into(model)
          .where(cond.eq(settingsStore.id, 'KNOBA_ACTIVE_MODEL')),
      )
      body.block((lookup) => {
        lookup.query(
          odbQuery()
            .selectFrom(miningModelObjects)
            .select(miningModelObjects.objectId)
            .into(objectId)
            .where(cond.eq(miningModelObjects.objectName, model))
            .where(cond.eq(miningModelObjects.objectType, 'MINING MODEL')),
        )
        lookup.when('NO_DATA_FOUND', (missing) => missing.set(objectId, null))
      })
      body.ifThen(cond.isNotNull(model), (configured) =>
        configured.call(modelPrefixes.invoke(model, passagePrefix, queryPrefix)),
      )
      const documents = knbDocuments.as('d')
      const countWhen = (condition: Parameters<typeof odbOracle.caseWhen>[0]) =>
        odbOracle.count(odbOracle.caseWhen(condition, odbLiteral(1), odbOracle.null(), 'NUMBER'))
      body.query(
        odbQuery()
          .selectFrom(documents)
          .select([
            countWhen(
              cond.and([
                cond.eq(documents.status, 'READY'),
                cond.eq(documents.modelName, model),
                cond.eq(documents.modelObjectId, objectId),
                cond.eq(
                  odbOracle.nvl(documents.passagePrefix, odbOracle.chr(1)),
                  odbOracle.nvl(passagePrefix, odbOracle.chr(1)),
                ),
              ]),
            ),
            countWhen(cond.eq(documents.status, 'QUEUED')),
            countWhen(cond.eq(documents.status, 'INDEXING')),
            countWhen(cond.eq(documents.status, 'FAILED')),
            countWhen(
              cond.or([
                cond.ne(documents.status, 'READY'),
                cond.isNull(documents.modelName),
                cond.isNull(model),
                cond.ne(documents.modelName, model),
                cond.isNull(objectId),
                cond.isNull(documents.modelObjectId),
                cond.ne(documents.modelObjectId, objectId),
                cond.ne(
                  odbOracle.nvl(documents.passagePrefix, odbOracle.chr(1)),
                  odbOracle.nvl(passagePrefix, odbOracle.chr(1)),
                ),
              ]),
            ),
          ])
          .into(
            params.readyCount,
            params.queuedCount,
            params.indexingCount,
            params.failedCount,
            params.unindexedCount,
          )
          .where(cond.ne(documents.status, 'DELETED')),
      )
      body.query(
        odbQuery()
          .selectFrom(knbJobs)
          .select(odbOracle.count())
          .into(params.reindexing)
          .where(cond.eq(knbJobs.jobType, 'REINDEX'))
          .where(cond.or([cond.eq(knbJobs.status, 'QUEUED'), cond.eq(knbJobs.status, 'RUNNING')])),
      )
    },
  )
  defineService(status, {
    auth: {
      match: 'any',
      roles: ['knowledge-chat', 'knowledge-sources', 'knowledge-settings', 'admin'],
    },
    method: 'GET',
    path: '/status',
    module: 'knoba',
    basePath: '/knoba',
    response: status.parameters,
  })

  const listDocuments = pkg.proc(
    'list_documents',
    {
      in: {
        after: odbType.json(),
        limit: odbType.integer(),
        search: odbType.string(255),
      },
      out: { items: odbType.resultset() },
    },
    ({ params: { after, limit, search, items }, body }) => {
      const { model, objectId, passagePrefix, queryPrefix } = body.variables({
        model: odbType.string(128),
        objectId: odbType.number(),
        passagePrefix: odbType.string(64),
        queryPrefix: odbType.string(64),
      })
      body.query(
        odbQuery()
          .selectFrom(settingsStore)
          .select(odbDbmsLob.substr(settingsStore.value, 128, 1))
          .into(model)
          .where(cond.eq(settingsStore.id, 'KNOBA_ACTIVE_MODEL')),
      )
      body.block((lookup) => {
        lookup.query(
          odbQuery()
            .selectFrom(miningModelObjects)
            .select(miningModelObjects.objectId)
            .into(objectId)
            .where(cond.eq(miningModelObjects.objectName, model))
            .where(cond.eq(miningModelObjects.objectType, 'MINING MODEL')),
        )
        lookup.when('NO_DATA_FOUND', (missing) => missing.set(objectId, null))
      })
      body.ifThen(cond.isNotNull(model), (configured) =>
        configured.call(modelPrefixes.invoke(model, passagePrefix, queryPrefix)),
      )
      let query = odbQuery()
        .selectFrom(knbDocuments)
        .select([
          knbDocuments.id,
          knbDocuments.fileName,
          knbDocuments.mimeType,
          knbDocuments.fileSize,
          knbDocuments.status,
          knbDocuments.error,
          knbDocuments.createdAt,
          knbDocuments.updatedAt,
        ])
        .selectAs(
          odbOracle.caseWhen(
            cond.and([
              cond.eq(knbDocuments.status, 'READY'),
              cond.or([
                cond.isNull(model),
                cond.isNull(knbDocuments.modelName),
                cond.ne(knbDocuments.modelName, model),
                cond.isNull(objectId),
                cond.isNull(knbDocuments.modelObjectId),
                cond.ne(knbDocuments.modelObjectId, objectId),
                cond.ne(
                  odbOracle.nvl(knbDocuments.passagePrefix, odbOracle.chr(1)),
                  odbOracle.nvl(passagePrefix, odbOracle.chr(1)),
                ),
              ]),
            ]),
            odbLiteral('NOT_INDEXED'),
            knbDocuments.status,
            'VARCHAR2',
          ),
          resultField('searchStatus', 'string', { nullable: false }),
        )
        .where(cond.ne(knbDocuments.status, 'DELETED'))
        .orderBy(knbDocuments.createdAt, 'desc')
        .orderBy(knbDocuments.id, 'desc')
      query = query.where(
        cond.or([cond.isNull(search), cond.regexpLike(knbDocuments.fileName, search)]),
      )
      body.openFor(items, query.paginate({ cursor: after, limit }))
    },
  )
  defineService(listDocuments, {
    auth: { match: 'any', roles: ['knowledge-sources', 'admin'] },
    method: 'GET',
    path: '/documents',
    module: 'knoba',
    basePath: '/knoba',
    query: {
      cursor: listDocuments.parameters.after,
      limit: listDocuments.parameters.limit,
      search: listDocuments.parameters.search,
    },
    response: { items: listDocuments.parameters.items },
  })

  const uploadDocument = pkg.proc(
    'upload_document',
    {
      in: {
        ownerId: odbType.guid(),
        fileName: odbType.string(255),
        mimeType: odbType.string(200),
        fileSize: odbType.number(),
        content: odbType.blob(),
      },
      out: { id: odbType.guid() },
    },
    ({ params: { ownerId, fileName, mimeType, fileSize, content, id }, body }) => {
      const { maxFileSizeMb, storageId, jobId } = body.variables({
        maxFileSizeMb: odbType.number(),
        storageId: odbType.guid(),
        jobId: odbType.guid(),
      })
      body.ifThen(
        cond.or([
          cond.isNull(content),
          cond.isNull(fileSize),
          cond.ne(fileSize, odbDbmsLob.getLength(content)),
        ]),
        (invalid) => invalid.invalid('KNOBA_FILE_SIZE_MISMATCH'),
      )
      body.query(
        odbQuery()
          .selectFrom(settingsStore)
          .select(odbOracle.toNumber(odbDbmsLob.substr(settingsStore.value, 2000, 1)))
          .into(maxFileSizeMb)
          .where(cond.eq(settingsStore.id, 'KNOBA_MAX_FILE_SIZE_MB')),
      )
      body.ifThen(
        cond.or([
          cond.isNull(maxFileSizeMb),
          cond.lt(maxFileSizeMb, 1),
          cond.ne(maxFileSizeMb, odbOracle.trunc(maxFileSizeMb)),
        ]),
        (invalid) =>
          invalid.raiseApplicationError(-20001, odbLiteral('Invalid Knoba file size limit')),
      )
      body.ifThen(cond.gt(fileSize, plsqlExpr.multiply(maxFileSizeMb, 1024 * 1024)), (invalid) =>
        invalid.invalid('KNOBA_FILE_TOO_LARGE'),
      )
      body.ifThen(
        cond.or([
          cond.isNull(fileName),
          cond.not(
            cond.regexpLike(
              odbOracle.lower(fileName),
              '\\.(txt|md|csv|pdf|doc|docx|xls|xlsx|ppt|pptx|html|htm|rtf)$',
            ),
          ),
        ]),
        (invalid) => invalid.invalid('KNOBA_UNSUPPORTED_FILE_TYPE'),
      )
      body.set(id, odbOracle.lower(odbOracle.rawToHex(odbOracle.sysGuid())))
      body.set(jobId, odbOracle.lower(odbOracle.rawToHex(odbOracle.sysGuid())))
      body.call(odbStorage.write(ownerId, fileName, mimeType, content, odbLiteral('{}'), storageId))
      body.insertInto(knbDocuments, {
        id,
        ownerId,
        storageId,
        fileName,
        mimeType,
        fileSize,
        status: 'QUEUED',
      })
      body.call(
        odbStorage.ref.add(
          ownerId,
          storageId,
          odbLiteral('knoba.document'),
          id,
          odbLiteral('original'),
        ),
      )
      body.insertInto(knbJobs, { id: jobId, documentId: id, jobType: 'INDEX', status: 'QUEUED' })
    },
  )
  defineService(uploadDocument, {
    auth: { match: 'any', roles: ['knowledge-sources', 'admin'] },
    method: 'POST',
    path: '/documents',
    module: 'knoba',
    basePath: '/knoba',
    body: { content: uploadDocument.parameters.content },
    query: {
      fileName: uploadDocument.parameters.fileName,
      mimeType: uploadDocument.parameters.mimeType,
      fileSize: uploadDocument.parameters.fileSize,
    },
    context: { userId: uploadDocument.parameters.ownerId },
    response: {
      id: uploadDocument.parameters.id,
    },
  })

  const lockIndexing = pkg.proc('lock_indexing', {}, ({ body }) => {
    const { model } = body.variables({ model: odbType.string(128) })
    body.block((lock) => {
      const busy = lock.exception('indexing_busy', -54)
      lock.query(
        odbQuery()
          .selectFrom(settingsStore)
          .select(odbDbmsLob.substr(settingsStore.value, 128, 1))
          .into(model)
          .where(cond.eq(settingsStore.id, 'KNOBA_ACTIVE_MODEL'))
          .forUpdate({ nowait: true }),
      )
      lock.when(busy, (failed) => failed.conflict('KNOBA_INDEXING_BUSY'))
    })
  })

  const downloadDocument = pkg.proc(
    'download_document',
    { in: { id: odbType.guid() } },
    ({ params: { id }, body }) => {
      const { owner, storage, name, mimeType, size, content, meta } = body.variables({
        owner: odbType.guid(),
        storage: odbType.guid(),
        name: odbType.string(255),
        mimeType: odbType.string(200),
        size: odbType.number(),
        content: odbType.blob(),
        meta: odbType.clob(),
      })
      body.block((find) => {
        find.query(
          odbQuery()
            .selectFrom(knbDocuments)
            .select([knbDocuments.ownerId, knbDocuments.storageId])
            .into(owner, storage)
            .where(cond.eq(knbDocuments.id, id))
            .where(cond.ne(knbDocuments.status, 'DELETED')),
        )
        find.when('NO_DATA_FOUND', (missing) => missing.notFound('KNOBA_DOCUMENT_NOT_FOUND'))
      })
      body.call(odbStorage.read(owner, storage, name, mimeType, size, content, meta))
      body.call(odbHttp.download(content, name, mimeType))
      for (const lob of [content, meta]) {
        body.ifThen(cond.eq(odbDbmsLob.isTemporary(lob), 1), (temporary) =>
          temporary.call(odbDbmsLob.freeTemporary(lob)),
        )
      }
      body.whenOthers((failed) => {
        for (const lob of [content, meta]) {
          failed.ifThen(cond.eq(odbDbmsLob.isTemporary(lob), 1), (temporary) =>
            temporary.call(odbDbmsLob.freeTemporary(lob)),
          )
        }
        failed.raise()
      })
    },
  )
  defineService(downloadDocument, {
    auth: { match: 'any', roles: ['knowledge-sources', 'admin'] },
    method: 'GET',
    path: '/documents/:id/download',
    module: 'knoba',
    basePath: '/knoba',
    uri: { id: downloadDocument.parameters.id },
    responseMediaType: 'application/octet-stream',
  })

  const previewDocument = pkg.proc(
    'preview_document',
    { in: { id: odbType.guid() }, out: { items: odbType.resultset() } },
    ({ params: { id, items }, body }) => {
      const { count } = body.variables({ count: odbType.integer() })
      body.query(
        odbQuery()
          .selectFrom(knbDocuments)
          .select(odbOracle.count())
          .into(count)
          .where(cond.eq(knbDocuments.id, id))
          .where(cond.ne(knbDocuments.status, 'DELETED')),
      )
      body.ifThen(cond.eq(count, 0), (missing) => missing.notFound('KNOBA_DOCUMENT_NOT_FOUND'))
      body.openFor(
        items,
        odbQuery()
          .selectFrom(knbDocuments)
          .selectAs(knbDocuments.extractedText, resultField('text', 'clob', { nullable: true }))
          .where(cond.eq(knbDocuments.id, id))
          .where(cond.ne(knbDocuments.status, 'DELETED')),
      )
    },
  )
  defineService(previewDocument, {
    auth: { match: 'any', roles: ['knowledge-sources', 'admin'] },
    method: 'GET',
    path: '/documents/:id/text',
    module: 'knoba',
    basePath: '/knoba',
    uri: { id: previewDocument.parameters.id },
    response: { items: previewDocument.parameters.items },
  })

  const deleteDocument = pkg.proc(
    'delete_document',
    { in: { id: odbType.guid() } },
    ({ params: { id }, body }) => {
      const { owner, storage, count } = body.variables({
        owner: odbType.guid(),
        storage: odbType.guid(),
        count: odbType.integer(),
      })
      body.call(lockIndexing.invoke())
      body.query(
        odbQuery()
          .selectFrom(knbDocuments)
          .select([knbDocuments.ownerId, knbDocuments.storageId])
          .into(owner, storage)
          .where(cond.eq(knbDocuments.id, id))
          .where(cond.ne(knbDocuments.status, 'DELETED'))
          .forUpdate(),
      )
      body.query(
        odbQuery()
          .updateTable(knbJobs)
          .set({ status: 'CANCELLED', completedAt: odbOracle.utcNow(), error: 'Document deleted.' })
          .where(cond.eq(knbJobs.documentId, id))
          .where(cond.or([cond.eq(knbJobs.status, 'QUEUED'), cond.eq(knbJobs.status, 'RUNNING')])),
      )
      body.query(odbQuery().deleteFrom(knbChunks).where(cond.eq(knbChunks.documentId, id)))
      body.query(
        odbQuery()
          .selectFrom(storageFiles)
          .select(odbOracle.count())
          .into(count)
          .where(cond.eq(storageFiles.id, storage))
          .where(cond.eq(storageFiles.ownerId, owner)),
      )
      body.ifThen(cond.gt(count, 0), (file) => {
        file.query(
          odbQuery()
            .selectFrom(storageRefs)
            .select(odbOracle.count())
            .into(count)
            .where(cond.eq(storageRefs.idStorage, storage))
            .where(cond.eq(storageRefs.entityType, 'knoba.document'))
            .where(cond.eq(storageRefs.entityId, id))
            .where(cond.eq(storageRefs.relationship, 'original')),
        )
        file.ifThen(cond.gt(count, 0), (referenced) =>
          referenced.call(
            odbStorage.ref.remove(
              owner,
              storage,
              odbLiteral('knoba.document'),
              id,
              odbLiteral('original'),
            ),
          ),
        )
        file.call(odbStorage.remove(owner, storage))
      })
      body.query(
        odbQuery()
          .updateTable(knbDocuments)
          .set({
            status: 'DELETED',
            extractedText: null,
            error: null,
            updatedAt: odbOracle.utcNow(),
          })
          .where(cond.eq(knbDocuments.id, id)),
      )
      body.call(refreshBatch.invoke())
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('KNOBA_DOCUMENT_NOT_FOUND'))
    },
  )
  defineService(deleteDocument, {
    auth: { match: 'any', roles: ['knowledge-sources', 'admin'] },
    method: 'DELETE',
    path: '/documents/:id',
    module: 'knoba',
    basePath: '/knoba',
    uri: { id: deleteDocument.parameters.id },
    responseStatus: 204,
  })

  const retryDocument = pkg.proc(
    'retry_document',
    { in: { id: odbType.guid() } },
    ({ params: { id }, body }) => {
      const {
        status: documentStatus,
        active,
        jobId,
      } = body.variables({
        status: odbType.string(16),
        active: odbType.integer(),
        jobId: odbType.guid(),
      })
      body.call(lockIndexing.invoke())
      body.query(
        odbQuery()
          .selectFrom(knbDocuments)
          .select(knbDocuments.status)
          .into(documentStatus)
          .where(cond.eq(knbDocuments.id, id))
          .where(cond.ne(knbDocuments.status, 'DELETED'))
          .forUpdate(),
      )
      body.query(
        odbQuery()
          .selectFrom(knbJobs)
          .select(odbOracle.count())
          .into(active)
          .where(cond.eq(knbJobs.documentId, id))
          .where(cond.eq(knbJobs.jobType, 'INDEX'))
          .where(cond.or([cond.eq(knbJobs.status, 'QUEUED'), cond.eq(knbJobs.status, 'RUNNING')])),
      )
      body.ifThen(cond.eq(active, 0), (queue) => {
        queue.set(jobId, odbOracle.lower(odbOracle.rawToHex(odbOracle.sysGuid())))
        queue.insertInto(knbJobs, { id: jobId, documentId: id, jobType: 'INDEX', status: 'QUEUED' })
        queue.query(
          odbQuery()
            .updateTable(knbDocuments)
            .set({ status: 'QUEUED', error: null, updatedAt: odbOracle.utcNow() })
            .where(cond.eq(knbDocuments.id, id)),
        )
      })
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('KNOBA_DOCUMENT_NOT_FOUND'))
    },
  )
  defineService(retryDocument, {
    auth: { match: 'any', roles: ['knowledge-sources', 'admin'] },
    method: 'POST',
    path: '/documents/:id/retry',
    module: 'knoba',
    basePath: '/knoba',
    uri: { id: retryDocument.parameters.id },
    responseStatus: 204,
  })

  const listJobs = pkg.proc(
    'list_jobs',
    {
      in: { after: odbType.json(), limit: odbType.integer() },
      out: { items: odbType.resultset() },
    },
    ({ params: { after, limit, items }, body }) => {
      body.openFor(
        items,
        odbQuery()
          .selectFrom(knbJobs)
          .select([
            knbJobs.id,
            knbJobs.parentId,
            knbJobs.documentId,
            knbJobs.jobType,
            knbJobs.status,
            knbJobs.progress,
            knbJobs.totalChunks,
            knbJobs.error,
            knbJobs.output,
            knbJobs.startedAt,
            knbJobs.completedAt,
            knbJobs.createdAt,
          ])
          .orderBy(knbJobs.createdAt, 'desc')
          .orderBy(knbJobs.id, 'desc')
          .paginate({ cursor: after, limit }),
      )
    },
  )
  defineService(listJobs, {
    auth: { match: 'any', roles: ['knowledge-settings', 'admin'] },
    method: 'GET',
    path: '/jobs',
    module: 'knoba',
    basePath: '/knoba',
    query: { cursor: listJobs.parameters.after, limit: listJobs.parameters.limit },
    response: { items: listJobs.parameters.items },
  })

  const reindex = pkg.proc(
    'reindex',
    { in: {}, out: { id: odbType.guid(), count: odbType.integer() } },
    ({ params: { id, count }, body }) => {
      const { model, active } = body.variables({
        model: odbType.string(128),
        active: odbType.integer(),
      })
      body.block((lock) => {
        const busy = lock.exception('indexing_busy', -54)
        lock.query(
          odbQuery()
            .selectFrom(settingsStore)
            .select(odbDbmsLob.substr(settingsStore.value, 128, 1))
            .into(model)
            .where(cond.eq(settingsStore.id, 'KNOBA_ACTIVE_MODEL'))
            .forUpdate({ nowait: true }),
        )
        lock.when(busy, (failed) => failed.conflict('KNOBA_INDEXING_BUSY'))
      })
      body.query(
        odbQuery()
          .selectFrom(knbJobs)
          .select(odbOracle.count())
          .into(active)
          .where(cond.eq(knbJobs.jobType, 'INDEX'))
          .where(cond.isNotNull(knbJobs.totalChunks))
          .where(cond.or([cond.eq(knbJobs.status, 'QUEUED'), cond.eq(knbJobs.status, 'RUNNING')])),
      )
      body.ifThen(cond.gt(active, 0), (busy) => busy.conflict('KNOBA_INDEXING_BUSY'))
      body.query(
        odbQuery()
          .selectFrom(knbJobs)
          .select(odbOracle.count())
          .into(active)
          .where(cond.eq(knbJobs.jobType, 'REINDEX'))
          .where(cond.or([cond.eq(knbJobs.status, 'QUEUED'), cond.eq(knbJobs.status, 'RUNNING')])),
      )
      body.ifThen(cond.gt(active, 0), (busy) => busy.conflict('KNOBA_REINDEX_ACTIVE'))
      body.set(id, odbOracle.lower(odbOracle.rawToHex(odbOracle.sysGuid())))
      body.set(count, 1)
      body.insertInto(knbJobs, {
        id,
        modelName: model,
        jobType: 'REINDEX',
        status: 'QUEUED',
        progress: 0,
      })
    },
  )
  defineService(reindex, {
    auth: { match: 'any', roles: ['knowledge-settings', 'admin'] },
    method: 'POST',
    path: '/reindex',
    module: 'knoba',
    basePath: '/knoba',
    response: { id: reindex.parameters.id, count: reindex.parameters.count },
  })

  const listModels = pkg.proc(
    'list_models',
    {
      in: { after: odbType.json(), limit: odbType.integer() },
      out: { items: odbType.resultset(), activeModel: odbType.string(128) },
    },
    ({ params: { after, limit, items, activeModel }, body }) => {
      body.query(
        odbQuery()
          .selectFrom(settingsStore)
          .select(odbDbmsLob.substr(settingsStore.value, 128, 1))
          .into(activeModel)
          .where(cond.eq(settingsStore.id, 'KNOBA_ACTIVE_MODEL')),
      )
      const models = aiModelCatalog.as('m')
      const installs = knbModelInstalls.as('i')
      const jobs = knbJobs.as('j')
      const newer = knbJobs.as('newer')
      const name = odbOracle.caseWhen(
        cond.isNotNull(models.modelName),
        models.modelName,
        installs.modelName,
        'VARCHAR2',
      )
      const rows = odbTable('model_rows', (table) => ({
        modelName: table.string(128).primaryKey(),
        status: table.string(32).notNull(),
        error: table.string(2000),
      }))
      const modelStatus = odbOracle.caseWhen(
        cond.eq(installs.status, 'QUEUED'),
        odbLiteral('INSTALL_QUEUED'),
        odbOracle.caseWhen(
          cond.eq(installs.status, 'RUNNING'),
          odbLiteral('INSTALL_RUNNING'),
          odbOracle.caseWhen(
            cond.or([cond.eq(installs.status, 'FAILED'), cond.isNull(models.modelName)]),
            odbLiteral('INSTALL_FAILED'),
            odbOracle.caseWhen(
              cond.eq(jobs.status, 'QUEUED'),
              odbLiteral('REINDEX_QUEUED'),
              odbOracle.caseWhen(
                cond.eq(jobs.status, 'RUNNING'),
                odbLiteral('REINDEX_RUNNING'),
                odbOracle.caseWhen(
                  cond.eq(jobs.status, 'COMPLETE'),
                  odbLiteral('REINDEX_COMPLETE'),
                  odbOracle.caseWhen(
                    cond.or([cond.eq(jobs.status, 'FAILED'), cond.eq(jobs.status, 'CANCELLED')]),
                    odbLiteral('REINDEX_FAILED'),
                    odbLiteral('INSTALLED'),
                    'VARCHAR2',
                  ),
                  'VARCHAR2',
                ),
                'VARCHAR2',
              ),
              'VARCHAR2',
            ),
            'VARCHAR2',
          ),
          'VARCHAR2',
        ),
        'VARCHAR2',
      )
      const source = odbQuery()
        .selectFrom(models)
        .fullJoin(
          installs,
          cond.and([
            cond.eq(models.modelName, installs.modelName),
            cond.eq(models.algorithm, 'ONNX'),
          ]),
        )
        .leftJoin(jobs, cond.and([cond.eq(jobs.modelName, name), cond.eq(jobs.jobType, 'REINDEX')]))
        .leftJoin(
          newer,
          cond.and([
            cond.eq(newer.modelName, jobs.modelName),
            cond.eq(newer.jobType, 'REINDEX'),
            cond.or([
              cond.gt(newer.createdAt, jobs.createdAt),
              cond.and([cond.eq(newer.createdAt, jobs.createdAt), cond.gt(newer.id, jobs.id)]),
            ]),
          ]),
        )
        .selectAs(name, resultField('modelName', 'string', { nullable: false }))
        .selectAs(modelStatus, resultField('status', 'string', { nullable: false }))
        .selectAs(
          odbOracle.caseWhen(
            cond.and([cond.isNotNull(installs.status), cond.ne(installs.status, 'INSTALLED')]),
            installs.error,
            jobs.error,
            'VARCHAR2',
          ),
          resultField('error', 'string'),
        )
        .where(cond.or([cond.isNull(models.modelName), cond.eq(models.algorithm, 'ONNX')]))
        .where(cond.isNull(newer.id))
      body.openFor(
        items,
        odbQuery()
          .selectFromSubquery(rows, source)
          .select([rows.modelName, rows.status, rows.error])
          .orderBy(rows.modelName)
          .paginate({ cursor: after, limit }),
      )
    },
  )
  defineService(listModels, {
    auth: { match: 'any', roles: ['knowledge-settings', 'admin'] },
    method: 'GET',
    path: '/models',
    module: 'knoba',
    basePath: '/knoba',
    query: { cursor: listModels.parameters.after, limit: listModels.parameters.limit },
    response: {
      items: listModels.parameters.items,
      activeModel: listModels.parameters.activeModel,
    },
  })

  const listModelCatalog = pkg.proc(
    'list_model_catalog',
    {
      in: { after: odbType.json(), limit: odbType.integer(), search: odbType.string(255) },
      out: { items: odbType.resultset() },
    },
    ({ params: { after, limit, search, items }, body }) => {
      const catalog = knbModelCatalog.as('knb_model_catalog')
      const settings = settingsStore.as('settings')
      const installations = knbModelInstalls.as('installation')
      const installedModels = aiModelCatalog.as('model')
      const running = cond.exists(
        odbQuery()
          .selectFrom(installations)
          .select(installations.modelName)
          .where(cond.eq(installations.modelName, catalog.modelName))
          .where(
            cond.or([
              cond.eq(installations.status, 'QUEUED'),
              cond.eq(installations.status, 'RUNNING'),
            ]),
          ),
      )
      const installed = cond.exists(
        odbQuery()
          .selectFrom(installedModels)
          .select(installedModels.modelName)
          .where(cond.eq(installedModels.modelName, catalog.modelName)),
      )
      const failed = cond.exists(
        odbQuery()
          .selectFrom(installations)
          .select(installations.modelName)
          .where(cond.eq(installations.modelName, catalog.modelName))
          .where(cond.eq(installations.status, 'FAILED')),
      )
      const configured = cond.exists(
        odbQuery()
          .selectFrom(settings)
          .select(settings.id)
          .where(cond.eq(settings.id, catalog.settingId))
          .where(cond.isNotNull(settings.value)),
      )
      body.openFor(
        items,
        odbQuery()
          .selectFrom(knbModelCatalog)
          .select([
            knbModelCatalog.id,
            knbModelCatalog.modelName,
            knbModelCatalog.label,
            knbModelCatalog.languages,
            knbModelCatalog.dimensions,
            knbModelCatalog.sizeMb,
            knbModelCatalog.license,
          ])
          .selectAs(
            odbOracle.caseWhen(
              running,
              odbLiteral('INSTALLING'),
              odbOracle.caseWhen(
                failed,
                odbLiteral('FAILED'),
                odbOracle.caseWhen(
                  installed,
                  odbLiteral('INSTALLED'),
                  odbOracle.caseWhen(
                    configured,
                    odbLiteral('AVAILABLE'),
                    odbLiteral('UNAVAILABLE'),
                    'VARCHAR2',
                  ),
                  'VARCHAR2',
                ),
                'VARCHAR2',
              ),
              'VARCHAR2',
            ),
            resultField('availability', 'string', { nullable: false }),
          )
          .where(
            cond.or([cond.isNull(search), cond.regexpLike(knbModelCatalog.label, search, 'i')]),
          )
          .orderBy(knbModelCatalog.id)
          .paginate({ cursor: after, limit }),
      )
    },
  )
  defineService(listModelCatalog, {
    auth: { match: 'any', roles: ['knowledge-settings', 'admin'] },
    method: 'GET',
    path: '/models/catalog',
    module: 'knoba',
    basePath: '/knoba',
    query: {
      cursor: listModelCatalog.parameters.after,
      limit: listModelCatalog.parameters.limit,
      search: listModelCatalog.parameters.search,
    },
    response: { items: listModelCatalog.parameters.items },
  })

  const listModelInstalls = pkg.proc(
    'list_model_installs',
    {
      in: { after: odbType.json(), limit: odbType.integer() },
      out: { items: odbType.resultset() },
    },
    ({ params: { after, limit, items }, body }) => {
      body.openFor(
        items,
        odbQuery()
          .selectFrom(knbModelInstalls)
          .select([
            knbModelInstalls.modelName,
            knbModelInstalls.status,
            knbModelInstalls.error,
            knbModelInstalls.updatedAt,
          ])
          .orderBy(knbModelInstalls.modelName)
          .paginate({ cursor: after, limit }),
      )
    },
  )
  defineService(listModelInstalls, {
    auth: { match: 'any', roles: ['knowledge-settings', 'admin'] },
    method: 'GET',
    path: '/models/installs',
    module: 'knoba',
    basePath: '/knoba',
    query: {
      cursor: listModelInstalls.parameters.after,
      limit: listModelInstalls.parameters.limit,
    },
    response: { items: listModelInstalls.parameters.items },
  })

  const installModel = pkg.proc(
    'install_model',
    {
      in: {
        catalogId: odbType.string(64),
        modelName: odbType.string(123),
        uri: odbType.string(2000),
      },
    },
    ({ params: { catalogId, modelName, uri }, body }) => {
      const { name, settingId, entryName, temporarySource, existingStatus, count } = body.variables(
        {
          name: odbType.string(123),
          settingId: odbType.string(128),
          entryName: odbType.string(255),
          temporarySource: odbType.string(1),
          existingStatus: odbType.string(16),
          count: odbType.integer(),
        },
      )
      body.ifThen(
        cond.isNotNull(catalogId),
        (catalog) => {
          catalog.ifThen(cond.or([cond.isNotNull(modelName), cond.isNotNull(uri)]), (invalid) =>
            invalid.invalid('KNOBA_MODEL_SOURCE_INVALID'),
          )
          catalog.block((find) => {
            const modelCatalog = knbModelCatalog.as('catalog')
            const sourceSettings = settingsStore.as('settings')
            find.query(
              odbQuery()
                .selectFrom(modelCatalog)
                .join(sourceSettings, cond.eq(sourceSettings.id, modelCatalog.settingId))
                .select([modelCatalog.modelName, modelCatalog.settingId, modelCatalog.entryName])
                .into(name, settingId, entryName)
                .where(cond.eq(modelCatalog.id, catalogId))
                .where(cond.isNotNull(sourceSettings.value)),
            )
            find.when('NO_DATA_FOUND', (missing) => missing.notFound('KNOBA_MODEL_UNAVAILABLE'))
          })
          catalog.set(temporarySource, odbLiteral('N'))
        },
        (custom) => {
          validateModelInstallRequest(custom, modelName, uri, 'onnx')
          custom.set(name, odbOracle.upper(modelName))
          custom.set(
            settingId,
            plsqlExpr.concat(
              'KNOBA_INSTALL_',
              odbOracle.lower(odbOracle.rawToHex(odbOracle.sysGuid())),
            ),
          )
          custom.set(temporarySource, odbLiteral('Y'))
        },
      )
      body.block((queue) => {
        queue.block((existing) => {
          existing.query(
            odbQuery()
              .selectFrom(knbModelInstalls)
              .select(knbModelInstalls.status)
              .into(existingStatus)
              .where(cond.eq(knbModelInstalls.modelName, name))
              .forUpdate(),
          )
          existing.when('NO_DATA_FOUND', (missing) => missing.set(existingStatus, null))
        })
        queue.ifThen(
          cond.or([cond.eq(existingStatus, 'QUEUED'), cond.eq(existingStatus, 'RUNNING')]),
          (busy) => busy.conflict('KNOBA_MODEL_INSTALL_ACTIVE'),
        )
        queue.query(
          odbQuery()
            .selectFrom(aiModelCatalog)
            .select(odbOracle.count())
            .into(count)
            .where(cond.eq(aiModelCatalog.modelName, name)),
        )
        queue.ifThen(cond.gt(count, 0), (exists) => {
          exists.query(
            odbQuery()
              .selectFrom(aiModelCatalog)
              .select(odbOracle.count())
              .into(count)
              .where(cond.eq(aiModelCatalog.modelName, name))
              .where(cond.eq(aiModelCatalog.algorithm, 'ONNX')),
          )
          exists.ifThen(
            cond.or([
              cond.isNull(existingStatus),
              cond.ne(existingStatus, 'FAILED'),
              cond.eq(count, 0),
            ]),
            (conflict) => conflict.conflict('KNOBA_MODEL_ALREADY_INSTALLED'),
          )
        })
        queue.ifThen(
          cond.isNull(existingStatus),
          (first) =>
            first.insertInto(knbModelInstalls, {
              modelName: name,
              settingId,
              entryName,
              temporarySource,
              status: 'QUEUED',
            }),
          (retry) =>
            retry.query(
              odbQuery()
                .updateTable(knbModelInstalls)
                .set({
                  settingId,
                  entryName,
                  temporarySource,
                  status: 'QUEUED',
                  error: null,
                  updatedAt: odbOracle.utcNow(),
                })
                .where(cond.eq(knbModelInstalls.modelName, name)),
            ),
        )
        queue.ifThen(cond.eq(temporarySource, 'Y'), (custom) =>
          custom.call(
            odbSettings.write(settingId, uri, odbLiteral('{"secret":"Y","type":"string"}')),
          ),
        )
        queue.when('DUP_VAL_ON_INDEX', (busy) => busy.conflict('KNOBA_MODEL_INSTALL_ACTIVE'))
      })
    },
  )
  defineService(installModel, {
    auth: { match: 'any', roles: ['knowledge-settings', 'admin'] },
    method: 'POST',
    path: '/models',
    module: 'knoba',
    basePath: '/knoba',
    body: {
      catalogId: installModel.parameters.catalogId,
      modelName: installModel.parameters.modelName,
      uri: installModel.parameters.uri,
    },
  })

  pkg.proc('install_model_job', {}, ({ body }) => {
    const {
      handle,
      lockResult,
      lockHeld,
      uri,
      meta,
      embedding,
      embeddingArray,
      actualDimensions,
      error,
      output,
      failureCount,
      count,
      createdModel,
    } = body.variables({
      handle: odbType.string(128),
      lockResult: odbType.number(),
      lockHeld: odbType.boolean(),
      uri: odbSettings.types.value,
      meta: odbSettings.types.meta,
      embedding: odbType.clob(),
      embeddingArray: odbJson.array,
      actualDimensions: odbType.number(),
      error: odbType.string(2000),
      output: odbType.string(4000),
      failureCount: odbType.integer(),
      count: odbType.integer(),
      createdModel: odbType.boolean(),
    })
    body.set(lockHeld, false)
    body.set(failureCount, 0)
    body.set(output, null)
    body.call(
      odbDbmsLock.allocate(
        plsqlExpr.concat(
          'KNOBA_MODEL_INSTALL_',
          odbOracle.sysContext(odbLiteral('USERENV'), odbLiteral('CURRENT_SCHEMA')),
        ),
        handle,
      ),
    )
    body.set(lockResult, odbDbmsLock.request(handle))
    body.ifThen(cond.eq(lockResult, 1), (busy) => busy.return())
    body.ifThen(cond.ne(lockResult, 0), (failed) =>
      failed.raiseApplicationError(
        -20001,
        odbLiteral('Unable to acquire the model installation lock'),
      ),
    )
    body.set(lockHeld, true)
    body.query(
      odbQuery()
        .updateTable(knbModelInstalls)
        .set({ status: 'QUEUED', updatedAt: odbOracle.utcNow() })
        .where(cond.eq(knbModelInstalls.status, 'RUNNING')),
    )
    body.commit()
    const pending = knbModelInstalls.as('pending')
    const catalog = knbModelCatalog.as('catalog')
    body.forQuery(
      'installation',
      odbQuery()
        .selectFrom(pending)
        .leftJoin(catalog, cond.eq(catalog.modelName, pending.modelName))
        .select([
          pending.modelName,
          pending.settingId,
          pending.entryName,
          pending.temporarySource,
          catalog.dimensions,
        ])
        .where(cond.eq(pending.status, 'QUEUED'))
        .orderBy(pending.createdAt)
        .orderBy(pending.modelName),
      (installation, loop) => {
        const name = installation.column('model_name')
        const source = installation.column('setting_id')
        const entry = installation.column('entry_name')
        const temporary = installation.column('temporary_source')
        const expectedDimensions = installation.column('dimensions')
        const installationError = odbLiteral(
          'Installation failed. Check the model, database grants and network access.',
        )
        loop.set(uri, null)
        loop.set(meta, null)
        loop.set(embedding, null)
        loop.set(embeddingArray, null)
        loop.set(actualDimensions, null)
        loop.set(createdModel, false)
        loop.set(error, installationError)
        loop.query(
          odbQuery()
            .updateTable(knbModelInstalls)
            .set({ status: 'RUNNING', error: null, updatedAt: odbOracle.utcNow() })
            .where(cond.eq(knbModelInstalls.modelName, name)),
        )
        loop.commit()
        loop.block((work) => {
          work.query(
            odbQuery()
              .selectFrom(aiModelCatalog)
              .select(odbOracle.count())
              .into(count)
              .where(cond.eq(aiModelCatalog.modelName, name))
              .where(cond.eq(aiModelCatalog.algorithm, 'ONNX')),
          )
          work.ifThen(cond.eq(count, 0), (load) => {
            load.call(odbSettings.read(source, uri, meta))
            load.ifThen(
              cond.isNull(entry),
              (onnx) => onnx.call(odbAIModels.install(name, uri)),
              (zip) => zip.call(odbAIModels.installZip(name, uri, entry)),
            )
            load.set(createdModel, true)
          })
          work.set(error, odbLiteral('Installed model could not generate a test embedding.'))
          work.call(odbAIModels.embed(name, odbLiteral('model installation test'), embedding))
          work.ifThen(cond.isNull(embedding), (invalid) => {
            invalid.set(error, odbLiteral('Installed model returned no embedding.'))
            invalid.raiseApplicationError(-20001, error)
          })
          work.set(error, odbLiteral('Installed model returned a malformed embedding.'))
          work.set(embeddingArray, odbJson.parseArray(embedding))
          work.set(actualDimensions, odbJson.getSize(embeddingArray))
          work.ifThen(cond.lte(actualDimensions, 0), (invalid) => {
            invalid.set(error, odbLiteral('Installed model returned an empty embedding.'))
            invalid.raiseApplicationError(-20001, error)
          })
          work.ifThen(
            cond.and([
              cond.isNotNull(expectedDimensions),
              cond.ne(actualDimensions, expectedDimensions),
            ]),
            (invalid) => {
              invalid.set(
                error,
                plsqlExpr.concat(
                  'Embedding dimensions mismatch. Expected ',
                  odbOracle.toChar(expectedDimensions),
                  '; received ',
                  odbOracle.toChar(actualDimensions),
                  '.',
                ),
              )
              invalid.raiseApplicationError(-20001, error)
            },
          )
          work.set(error, installationError)
          work.ifThen(cond.eq(odbDbmsLob.isTemporary(embedding), 1), (temporaryLob) =>
            temporaryLob.call(odbDbmsLob.freeTemporary(embedding)),
          )
          work.set(embedding, null)
          work.ifThen(cond.eq(temporary, 'Y'), (custom) => custom.call(odbSettings.remove(source)))
          work.query(
            odbQuery()
              .updateTable(knbModelInstalls)
              .set({
                status: 'INSTALLED',
                dimensions: actualDimensions,
                error: null,
                updatedAt: odbOracle.utcNow(),
              })
              .where(cond.eq(knbModelInstalls.modelName, name)),
          )
          work.commit()
          work.whenOthers((failed) => {
            failed.rollback()
            failed.ifThen(cond.eq(odbDbmsLob.isTemporary(embedding), 1), (temporaryLob) =>
              temporaryLob.call(odbDbmsLob.freeTemporary(embedding)),
            )
            failed.set(embedding, null)
            failed.ifThen(cond.eq(createdModel, true), (owned) =>
              owned.block((cleanup) => {
                cleanup.query(
                  odbQuery()
                    .selectFrom(aiModelCatalog)
                    .select(odbOracle.count())
                    .into(count)
                    .where(cond.eq(aiModelCatalog.modelName, name))
                    .where(cond.eq(aiModelCatalog.algorithm, 'ONNX')),
                )
                cleanup.ifThen(cond.gt(count, 0), (present) =>
                  present.call(odbDbmsVector.dropModel(name)),
                )
                cleanup.whenOthers((removeFailed) =>
                  removeFailed.set(
                    error,
                    odbOracle.substr(
                      plsqlExpr.concat(
                        error,
                        ' Database model cleanup failed; retry will revalidate the retained model.',
                      ),
                      1,
                      2000,
                    ),
                  ),
                )
              }),
            )
            failed.ifThen(cond.eq(temporary, 'Y'), (custom) =>
              custom.call(odbSettings.remove(source)),
            )
            failed.query(
              odbQuery()
                .updateTable(knbModelInstalls)
                .set({
                  status: 'FAILED',
                  error,
                  updatedAt: odbOracle.utcNow(),
                })
                .where(cond.eq(knbModelInstalls.modelName, name)),
            )
            failed.commit()
            failed.set(failureCount, plsqlExpr.add(failureCount, 1))
            failed.set(
              output,
              odbOracle.substrb(
                plsqlExpr.concat(output, name, ': ', error, odbOracle.chr(10)),
                -4000,
              ),
            )
          })
        })
      },
    )
    body.set(lockResult, odbDbmsLock.release(handle))
    body.ifThen(cond.ne(lockResult, 0), (failed) =>
      failed.raiseApplicationError(
        -20001,
        odbLiteral('Unable to release the model installation lock'),
      ),
    )
    body.set(lockHeld, false)
    body.ifThen(cond.gt(failureCount, 0), (failed) => {
      failed.call(odbDbmsOutput.putLine(output))
      failed.raiseApplicationError(
        -20001,
        plsqlExpr.concat(
          odbOracle.toChar(failureCount),
          ' model installation(s) failed. See installation statuses and job output.',
        ),
      )
    })
    body.whenOthers((failed) => {
      failed.rollback()
      failed.ifThen(cond.eq(lockHeld, true), (locked) => {
        locked.set(lockResult, odbDbmsLock.release(handle))
        locked.ifThen(cond.ne(lockResult, 0), (releaseFailed) =>
          releaseFailed.call(
            odbDbmsOutput.putLine(odbLiteral('Unable to release the model installation lock')),
          ),
        )
      })
      failed.raise()
    })
  })

  const selectModel = pkg.proc(
    'select_model',
    {
      in: { modelName: odbType.string(128) },
      out: { jobId: odbType.guid() },
    },
    ({ params: { modelName, jobId }, body }) => {
      const { count } = body.variables({ count: odbType.integer() })
      body.call(reindex.invoke(jobId, count))
      body.query(
        odbQuery()
          .selectFrom(aiModelCatalog)
          .select(odbOracle.count())
          .into(count)
          .where(cond.eq(aiModelCatalog.modelName, odbOracle.upper(modelName)))
          .where(cond.eq(aiModelCatalog.algorithm, 'ONNX'))
          .where(
            cond.not(incompleteModelInstall(aiModelCatalog.as('user_mining_models').modelName)),
          ),
      )
      body.ifThen(cond.ne(count, 1), (missing) =>
        missing.raiseApplicationError(-20001, odbLiteral('Installed ONNX model not found')),
      )
      body.query(
        odbQuery()
          .updateTable(knbJobs)
          .set({ modelName: odbOracle.upper(modelName) })
          .where(cond.eq(knbJobs.id, jobId)),
      )
      body.call(
        odbSettings.updateValue(odbLiteral('KNOBA_ACTIVE_MODEL'), odbOracle.upper(modelName)),
      )
    },
  )
  defineService(selectModel, {
    auth: { match: 'any', roles: ['knowledge-settings', 'admin'] },
    method: 'PUT',
    path: '/models/active',
    module: 'knoba',
    basePath: '/knoba',
    body: { modelName: selectModel.parameters.modelName },
    response: { jobId: selectModel.parameters.jobId },
  })

  const chatSearch = pkg.proc(
    'chat_search',
    {
      in: { question: odbType.string(4000) },
      out: { items: odbType.resultset() },
    },
    ({ params: { question, items }, body }) => {
      const chunks = knbChunks.as('c')
      const documents = knbDocuments.as('d')
      const vectors = knbVectors.as('v')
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
      body.call(odbSettings.read(odbLiteral('KNOBA_ACTIVE_MODEL'), modelValue, meta))
      body.set(model, odbDbmsLob.substr(modelValue, 128, 1))
      body.call(requireInstalledModel.invoke(model))
      body.call(modelObject.invoke(model, currentModelObjectId))
      body.block((lookup) => {
        lookup.query(
          odbQuery()
            .selectFrom(knbModelCatalog)
            .select(knbModelCatalog.distanceMetric)
            .into(distanceMetric)
            .where(cond.eq(knbModelCatalog.modelName, model)),
        )
        lookup.when('NO_DATA_FOUND', (custom) => custom.set(distanceMetric, 'COSINE'))
      })
      body.query(
        odbQuery()
          .selectFrom(settingsStore)
          .select(settingsStore.value)
          .into(metricsJson)
          .where(cond.eq(settingsStore.id, 'KNOBA_MODEL_DISTANCE_METRICS')),
      )
      body.set(metrics, odbJson.parse(metricsJson))
      body.call(odbJson.onError(metrics, odbLiteral(1)))
      body.ifThen(cond.eq(odbJson.has(metrics, model), true), (configured) =>
        configured.set(distanceMetric, odbJson.getString(metrics, model)),
      )
      body.ifThen(
        cond.or([
          cond.isNull(distanceMetric),
          cond.not(cond.regexpLike(distanceMetric, '^(COSINE|EUCLIDEAN|DOT)$', 'c')),
        ]),
        (invalid) =>
          invalid.raiseApplicationError(-20001, odbLiteral('Invalid Knoba model distance metric')),
      )
      body.query(
        odbQuery()
          .selectFrom(settingsStore)
          .select(settingsStore.value)
          .into(thresholdJson)
          .where(cond.eq(settingsStore.id, 'KNOBA_RETRIEVAL_MAX_DISTANCE')),
      )
      body.set(thresholds, odbJson.parse(thresholdJson))
      body.call(odbJson.onError(thresholds, odbLiteral(1)))
      body.set(maxDistance, null)
      body.ifThen(cond.eq(odbJson.has(thresholds, model), true), (configured) => {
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
      body.call(modelPrefixes.invoke(model, passagePrefix, queryPrefix))
      body.call(modelInputLimit.invoke(model, maxInputBytes))
      body.ifThen(
        cond.gt(odbOracle.lengthb(plsqlExpr.concat(queryPrefix, question)), maxInputBytes),
        (invalid) => invalid.invalid('KNOBA_QUERY_TOO_LONG'),
      )
      body.call(modelTokenizer.invoke(model, vocabularyName, maxInputTokens))
      body.ifThen(cond.isNotNull(vocabularyName), (tokenized) => {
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
      body.call(
        odbAIModels.embed(
          model,
          odbOracle.toClob(plsqlExpr.concat(queryPrefix, question)),
          embedding,
        ),
      )
      body.call(modelObject.invoke(model, observedModelObjectId))
      body.ifThen(cond.ne(observedModelObjectId, currentModelObjectId), (invalid) =>
        invalid.raiseApplicationError(-20001, odbLiteral('Model changed during search; retry')),
      )
      body.call(validateEmbedding.invoke(model, embedding, odbOracle.null(), queryDimensions))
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
      const ranked = odbTable('ranked_passages', (table) => ({
        id: table.guid().notNull(),
        documentId: table.guid().notNull(),
        chunkIndex: table.number().notNull(),
        sourceOffset: table.number().notNull(),
        sourceLength: table.number().notNull(),
        content: table.clob().notNull(),
        fileName: table.string(255).notNull(),
        mimeType: table.string(200).notNull(),
        distance: table.number().notNull(),
        documentRank: table.number().notNull(),
      })).as('r')
      const candidates = odbQuery()
        .selectFrom(chunks)
        .join(documents, cond.eq(chunks.documentId, documents.id))
        .join(vectors, cond.eq(vectors.chunkId, chunks.id))
        .selectAs(chunks.id, ranked.id)
        .selectAs(chunks.documentId, ranked.documentId)
        .selectAs(chunks.chunkIndex, ranked.chunkIndex)
        .selectAs(chunks.sourceOffset, ranked.sourceOffset)
        .selectAs(chunks.sourceLength, ranked.sourceLength)
        .selectAs(chunks.content, ranked.content)
        .selectAs(documents.fileName, ranked.fileName)
        .selectAs(documents.mimeType, ranked.mimeType)
        .selectAs(distance, resultField('distance', 'number', { nullable: false }))
        .selectAs(
          odbOracle.rowNumber(chunks.documentId, [distance, chunks.id]),
          resultField('documentRank', 'number', { nullable: false }),
        )
        .where(cond.and([cond.eq(documents.status, 'READY'), cond.eq(chunks.modelName, model)]))
        .where(cond.eq(documents.embeddingDimensions, queryDimensions))
        .where(cond.eq(documents.modelObjectId, currentModelObjectId))
        .where(
          cond.eq(
            odbOracle.nvl(documents.passagePrefix, odbOracle.chr(1)),
            odbOracle.nvl(passagePrefix, odbOracle.chr(1)),
          ),
        )
        .where(cond.or([cond.isNull(maxDistance), cond.lte(distance, maxDistance)]))
      body.openFor(
        items,
        odbQuery()
          .selectFromSubquery(ranked, candidates)
          .selectAs(ranked.id, resultField('id', 'guid', { nullable: false }))
          .selectAs(ranked.documentId, resultField('documentId', 'guid', { nullable: false }))
          .selectAs(ranked.chunkIndex, resultField('chunkIndex', 'number', { nullable: false }))
          .selectAs(ranked.sourceOffset, resultField('sourceOffset', 'number', { nullable: false }))
          .selectAs(ranked.sourceLength, resultField('sourceLength', 'number', { nullable: false }))
          .selectAs(ranked.content, resultField('content', 'clob', { nullable: false }))
          .selectAs(ranked.fileName, resultField('fileName', 'string', { nullable: false }))
          .selectAs(ranked.mimeType, resultField('mimeType', 'string', { nullable: false }))
          .selectAs(ranked.distance, resultField('distance', 'number', { nullable: false }))
          .where(cond.lte(ranked.documentRank, perDocument))
          .orderBy(ranked.distance, 'asc')
          .orderBy(ranked.id, 'asc')
          .limit(limit),
      )
    },
  )
  defineService(chatSearch, {
    auth: {
      match: 'any',
      roles: ['knowledge-chat', 'admin'],
    },
    method: 'POST',
    path: '/chat/search',
    module: 'knoba',
    basePath: '/knoba',
    body: { question: chatSearch.parameters.question },
    response: { items: chatSearch.parameters.items },
  })

  return {}
})

const queuedDocuments = knbDocuments.as('d')
const queuedJobs = knbJobs.as('j')

export const migration = defineMigration('00000000000004_knoba', {
  schema: odbEnv.schemaUsername,
})
  .install(modelGrants)
  .install(aiModels)
  .install(odbAIModels)
  .install(knbDocuments)
  .install(knbChunks)
  .install(knbJobs)
  .install(knbModelCatalog)
  .install(knbVocabularyStage)
  .install(knbCatalogSetup)
  .install(knbModelInstalls)
  .install(knbVectorStorage)
  .install(knobaPackage)
  .install(odbAuth.role.seed({ name: 'knowledge-chat', description: 'Ask and discover knowledge' }))
  .install(
    odbAuth.role.seed({ name: 'knowledge-sources', description: 'Manage knowledge sources' }),
  )
  .install(
    odbAuth.role.seed({
      name: 'knowledge-settings',
      description: 'Manage knowledge models and indexing',
    }),
  )
  .install(
    odbSettings.seed(
      { id: 'KNOBA_CHUNK_SIZE', value: '160', meta: { label: 'Knoba chunk size', type: 'number' } },
      {
        id: 'KNOBA_CHUNK_OVERLAP',
        value: '24',
        meta: { label: 'Knoba chunk overlap', type: 'number' },
      },
      {
        id: 'KNOBA_CHUNK_BY',
        value: 'auto',
        meta: { label: 'Knoba chunk unit', type: 'string' },
      },
      {
        id: 'KNOBA_CHUNK_SPLIT',
        value: 'sentence',
        meta: { label: 'Knoba chunk splitting', type: 'string' },
      },
      {
        id: 'KNOBA_CHUNK_NORMALIZE',
        value: 'all',
        meta: { label: 'Knoba chunk normalization', type: 'string' },
      },
      {
        id: 'KNOBA_RETRIEVAL_LIMIT',
        value: '5',
        meta: { label: 'Knoba retrieval limit', type: 'number' },
      },
      {
        id: 'KNOBA_RETRIEVAL_MAX_PER_DOCUMENT',
        value: '2',
        meta: { label: 'Knoba passages per document', type: 'number' },
      },
      {
        id: 'KNOBA_RETRIEVAL_MAX_DISTANCE',
        value: '{}',
        meta: { label: 'Knoba maximum distances by model (JSON)', type: 'string' },
      },
      {
        id: 'KNOBA_INDEX_BUDGET_SECONDS',
        value: '55',
        meta: { label: 'Knoba indexing time budget (seconds)', type: 'number' },
      },
      {
        id: 'KNOBA_EMBEDDING_BATCH_SIZE',
        value: '16',
        meta: { label: 'Knoba embedding batch size', type: 'number' },
      },
      {
        id: 'KNOBA_MAX_FILE_SIZE_MB',
        value: '25',
        meta: { label: 'Knoba maximum file size (MiB)', type: 'number' },
      },
      {
        id: 'KNOBA_MAX_EXTRACTED_CHARS',
        value: '500000',
        meta: { label: 'Knoba maximum extracted characters', type: 'number' },
      },
      {
        id: 'KNOBA_MAX_CHUNKS_PER_DOCUMENT',
        value: '1000',
        meta: { label: 'Knoba maximum chunks per document', type: 'number' },
      },
      {
        id: 'KNOBA_ACTIVE_MODEL',
        value: 'DOC_MODEL',
        meta: { label: 'Knoba active embedding model', type: 'string' },
      },
      {
        id: 'KNOBA_MODEL_MAX_INPUT_BYTES',
        value: '{}',
        meta: { label: 'Knoba model input byte limits (JSON)', type: 'string' },
      },
      {
        id: 'KNOBA_MODEL_PREFIXES',
        value: '{}',
        meta: { label: 'Knoba model prefixes (JSON)', type: 'string' },
      },
      {
        id: 'KNOBA_MODEL_DISTANCE_METRICS',
        value: '{}',
        meta: { label: 'Knoba model distance metrics (JSON)', type: 'string' },
      },
    ),
  )
  .install(
    odbScheduler.seed({
      name: 'KNOBA_INDEXING_JOB',
      action: 'pck_knoba.index_job',
      schedule: 'FREQ=MINUTELY;INTERVAL=1',
      description: 'Process queued Knoba document indexing jobs',
    }),
  )
  .install(
    odbScheduler.seed({
      name: 'KNOBA_MODEL_INSTALL_JOB',
      action: 'pck_knoba.install_model_job',
      schedule: 'FREQ=MINUTELY;INTERVAL=1',
      description: 'Install queued Knoba embedding models',
    }),
  )
  .upCall(odbScheduler.captureOutput(odbOracle.null()))
  .upCall(odbScheduler.enable(odbLiteral('KNOBA_INDEXING_JOB')))
  .upCall(odbScheduler.enable(odbLiteral('KNOBA_MODEL_INSTALL_JOB')))
  .upQuery(
    odbQuery()
      .insertInto(knbJobs)
      .fromSelect(
        ['id', 'documentId', 'jobType', 'status', 'progress'],
        odbQuery()
          .selectFrom(queuedDocuments)
          .select([
            odbOracle.lower(odbOracle.rawToHex(odbOracle.sysGuid())),
            queuedDocuments.id,
            odbLiteral('INDEX'),
            odbLiteral('QUEUED'),
            odbLiteral(0),
          ])
          .where(cond.eq(queuedDocuments.status, 'QUEUED'))
          .where(
            cond.not(
              cond.exists(
                odbQuery()
                  .selectFrom(queuedJobs)
                  .resolveSchema(odbEnv.schemaUsername)
                  .select(queuedJobs.id)
                  .where(cond.eq(queuedJobs.documentId, queuedDocuments.id))
                  .where(
                    cond.or([
                      cond.eq(queuedJobs.status, 'QUEUED'),
                      cond.eq(queuedJobs.status, 'RUNNING'),
                    ]),
                  ),
              ),
            ),
          ),
      ),
  )
