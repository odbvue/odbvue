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
import { knbCatalogSetup, knbModelCatalog } from '../knoba-model-catalog.js'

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
  chunkSize: table.number().precision(10),
  chunkOverlap: table.number().precision(10),
  passagePrefix: table.string(64),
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
      body.query(
        odbQuery()
          .selectFrom(knbModelCatalog)
          .select([knbModelCatalog.passagePrefix, knbModelCatalog.queryPrefix])
          .into(passage, query)
          .where(cond.eq(knbModelCatalog.modelName, modelName)),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.set(passage, null).set(query, null))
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
        })
        body.query(
          odbQuery()
            .selectFrom(knbDocuments)
            .select([knbDocuments.ownerId, knbDocuments.storageId, knbDocuments.extractedText])
            .into(owner, storage, text)
            .where(cond.eq(knbDocuments.id, documentId))
            .where(cond.ne(knbDocuments.status, 'DELETED'))
            .forUpdate(),
        )
        body.ifThen(cond.isNull(text), (extract) => {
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
              .set({ extractedText: text })
              .where(cond.eq(knbDocuments.id, documentId)),
          )
        })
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
      maxExtractedChars,
      maxChunks,
      batchSize,
      remaining,
      totalChunks,
      offset,
      index,
      chunk,
      chunkId,
      error,
      finished,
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
      maxExtractedChars: odbType.number(),
      maxChunks: odbType.number(),
      batchSize: odbType.number(),
      remaining: odbType.integer(),
      totalChunks: odbType.integer(),
      offset: odbType.integer(),
      index: odbType.integer(),
      chunk: odbType.string(32767),
      chunkId: odbType.guid(),
      error: odbType.string(2000),
      finished: odbType.boolean(),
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
              knbJobs.passagePrefix,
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
                      .set({ parentId: jobId })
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
                  indexing.call(extractDocument.invoke(documentId))
                  indexing.query(
                    odbQuery()
                      .selectFrom(knbDocuments)
                      .select(knbDocuments.extractedText)
                      .into(text)
                      .where(cond.eq(knbDocuments.id, documentId))
                      .where(cond.ne(knbDocuments.status, 'DELETED'))
                      .forUpdate(),
                  )
                  indexing.ifThen(
                    cond.isNull(job.column('total_chunks')),
                    (prepare) => {
                      prepare.call(modelPrefixes.invoke(model, passagePrefix, queryPrefix))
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
                      prepare.ifThen(
                        cond.or([
                          cond.isNull(model),
                          cond.isNull(chunkSize),
                          cond.isNull(overlap),
                          cond.lt(chunkSize, 1),
                          cond.gt(chunkSize, 4000),
                          cond.ne(chunkSize, odbOracle.trunc(chunkSize)),
                          cond.lt(overlap, 0),
                          cond.gte(overlap, chunkSize),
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
                      prepare.query(
                        odbQuery()
                          .deleteFrom(knbChunks)
                          .where(cond.eq(knbChunks.documentId, documentId)),
                      )
                      prepare.set(offset, 1).set(index, 0).set(finished, false)
                      prepare.while(
                        cond.and([
                          cond.lte(offset, odbDbmsLob.getLength(text)),
                          cond.eq(finished, false),
                        ]),
                        (chunking) => {
                          chunking.set(chunk, odbDbmsLob.substr(text, chunkSize, offset))
                          chunking.ifThen(cond.isNull(chunk), (invalid) =>
                            invalid.raiseApplicationError(
                              -20001,
                              odbLiteral('Unable to generate a complete text chunk'),
                            ),
                          )
                          chunking.ifThen(cond.gte(index, maxChunks), (invalid) =>
                            invalid.raiseApplicationError(
                              -20001,
                              plsqlExpr.concat(
                                'Document exceeds the configured chunk limit: ',
                                maxChunks,
                              ),
                            ),
                          )
                          chunking.set(
                            chunkId,
                            odbOracle.lower(odbOracle.rawToHex(odbOracle.sysGuid())),
                          )
                          chunking.insertInto(knbChunks, {
                            id: chunkId,
                            documentId,
                            chunkIndex: index,
                            content: chunk,
                            modelName: model,
                          })
                          chunking.set(index, plsqlExpr.add(index, 1))
                          chunking.ifThen(
                            cond.gt(
                              plsqlExpr.add(offset, odbOracle.length2(chunk)),
                              odbDbmsLob.getLength(text),
                            ),
                            (last) => last.set(finished, true),
                            (more) =>
                              more.set(
                                offset,
                                plsqlExpr.add(
                                  offset,
                                  odbOracle.length2(
                                    odbOracle.substr(
                                      chunk,
                                      1,
                                      plsqlExpr.call(
                                        'NUMBER',
                                        'GREATEST',
                                        plsqlExpr.subtract(odbOracle.length(chunk), overlap),
                                        odbLiteral(1),
                                      ),
                                    ),
                                  ),
                                ),
                              ),
                          )
                        },
                      )
                      prepare.set(totalChunks, index)
                      prepare.query(
                        odbQuery()
                          .updateTable(knbJobs)
                          .set({
                            modelName: model,
                            chunkSize,
                            chunkOverlap: overlap,
                            passagePrefix,
                            totalChunks,
                            embeddingBatchSize: batchSize,
                          })
                          .where(cond.eq(knbJobs.id, jobId)),
                      )
                    },
                    (resume) => {
                      resume.set(model, job.column('model_name'))
                      resume.set(passagePrefix, job.column('passage_prefix'))
                      resume.set(totalChunks, job.column('total_chunks'))
                      resume.set(batchSize, job.column('embedding_batch_size'))
                    },
                  )

                  const pendingChunks = knbChunks.as('pending_chunk')
                  const pendingVectors = knbVectors.as('pending_vector')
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
                      batch.set(
                        embeddingInput,
                        odbOracle.toClob(
                          plsqlExpr.concat(passagePrefix, pending.column('content')),
                        ),
                      )
                      batch.call(odbAIModels.embed(model, embeddingInput, embedding))
                      batch.ifThen(
                        cond.eq(odbDbmsLob.isTemporary(embeddingInput), 1),
                        (temporary) => temporary.call(odbDbmsLob.freeTemporary(embeddingInput)),
                      )
                      batch.set(embeddingInput, null)
                      batch.ifThen(cond.isNull(embedding), (invalid) =>
                        invalid.raiseApplicationError(
                          -20001,
                          odbLiteral('Model returned an empty embedding'),
                        ),
                      )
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
      const { model } = body.variables({ model: odbType.string(128) })
      body.query(
        odbQuery()
          .selectFrom(settingsStore)
          .select(odbDbmsLob.substr(settingsStore.value, 128, 1))
          .into(model)
          .where(cond.eq(settingsStore.id, 'KNOBA_ACTIVE_MODEL')),
      )
      const documents = knbDocuments.as('d')
      const countWhen = (condition: Parameters<typeof odbOracle.caseWhen>[0]) =>
        odbOracle.count(odbOracle.caseWhen(condition, odbLiteral(1), odbOracle.null(), 'NUMBER'))
      body.query(
        odbQuery()
          .selectFrom(documents)
          .select([
            countWhen(
              cond.and([cond.eq(documents.status, 'READY'), cond.eq(documents.modelName, model)]),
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
      const { model } = body.variables({ model: odbType.string(128) })
      body.query(
        odbQuery()
          .selectFrom(settingsStore)
          .select(odbDbmsLob.substr(settingsStore.value, 128, 1))
          .into(model)
          .where(cond.eq(settingsStore.id, 'KNOBA_ACTIVE_MODEL')),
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
              .set({ status: 'INSTALLED', error: null, updatedAt: odbOracle.utcNow() })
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
      in: { question: odbType.string(4000), limit: odbType.integer() },
      out: { items: odbType.resultset() },
    },
    ({ params: { question, limit, items }, body }) => {
      const chunks = knbChunks.as('c')
      const documents = knbDocuments.as('d')
      const vectors = knbVectors.as('v')
      const { model, meta, embedding, passagePrefix, queryPrefix } = body.variables({
        model: odbSettings.types.value,
        meta: odbSettings.types.meta,
        embedding: odbType.clob(),
        passagePrefix: odbType.string(64),
        queryPrefix: odbType.string(64),
      })
      body.ifThen(
        cond.or([
          cond.isNull(question),
          cond.isNull(limit),
          cond.lt(limit, 1),
          cond.gt(limit, 100),
        ]),
        (invalid) => invalid.invalid('KNOBA_SEARCH_INVALID'),
      )
      body.call(odbSettings.read(odbLiteral('KNOBA_ACTIVE_MODEL'), model, meta))
      body.call(modelPrefixes.invoke(model, passagePrefix, queryPrefix))
      body.call(
        odbAIModels.embed(
          model,
          odbOracle.toClob(plsqlExpr.concat(queryPrefix, question)),
          embedding,
        ),
      )
      body.openFor(
        items,
        odbQuery()
          .selectFrom(chunks)
          .join(documents, cond.eq(chunks.documentId, documents.id))
          .join(vectors, cond.eq(vectors.chunkId, chunks.id))
          .selectAs(chunks.id, knbChunks.id)
          .selectAs(chunks.documentId, knbChunks.documentId)
          .selectAs(chunks.chunkIndex, knbChunks.chunkIndex)
          .selectAs(chunks.content, knbChunks.content)
          .selectAs(documents.fileName, knbDocuments.fileName)
          .selectAs(documents.mimeType, knbDocuments.mimeType)
          .where(cond.and([cond.eq(documents.status, 'READY'), cond.eq(chunks.modelName, model)]))
          .orderBy(`VECTOR_DISTANCE(v.embedding, TO_VECTOR(${embedding.toSQL()}), COSINE)`, 'asc')
          .orderBy(chunks.id, 'asc')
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
    body: { question: chatSearch.parameters.question, limit: chatSearch.parameters.limit },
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
      { id: 'KNOBA_CHUNK_SIZE', value: '800', meta: { label: 'Knoba chunk size', type: 'number' } },
      {
        id: 'KNOBA_CHUNK_OVERLAP',
        value: '120',
        meta: { label: 'Knoba chunk overlap', type: 'number' },
      },
      {
        id: 'KNOBA_RETRIEVAL_LIMIT',
        value: '5',
        meta: { label: 'Knoba retrieval limit', type: 'number' },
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
