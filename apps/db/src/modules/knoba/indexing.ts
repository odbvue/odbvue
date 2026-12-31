import {
  cond,
  defineService,
  odbAIModels,
  odbDbmsLob,
  odbDbmsOutput,
  odbDbmsUtility,
  odbDbmsVectorChain,
  odbEnv,
  odbJson,
  odbLiteral,
  odbOracle,
  odbOracleText,
  odbQuery,
  odbStorage,
  odbType,
  plsqlExpr,
  settingsStore,
  type Package,
} from '@odbvue/odb'
import { knbDocuments, knbChunks, knbJobs, knbModelCatalog, knbVectors } from './schema.js'
import type { registerModelHelpers } from './models.js'
import type { KnobaProcedure } from './services.js'

export function registerIndexWorkers(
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
      sourceKind,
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
      sourceKind: odbType.string(16),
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
                          (unknown) => {
                            unknown.set(sourceKind, null)
                            unknown.block((lookup) => {
                              lookup.query(
                                odbQuery()
                                  .selectFrom(knbModelCatalog)
                                  .select(knbModelCatalog.sourceKind)
                                  .into(sourceKind)
                                  .where(cond.eq(knbModelCatalog.modelName, model)),
                              )
                              lookup.when('NO_DATA_FOUND', (missing) => missing.null())
                            })
                            unknown.ifThen(
                              cond.eq(sourceKind, 'HUGGINGFACE'),
                              (huggingFace) => {
                                huggingFace.set(chunkBy, odbLiteral('characters'))
                                huggingFace.ifThen(cond.eq(chunkSplit, 'sentence'), (sentence) =>
                                  sentence.set(chunkSplit, odbLiteral('recursively')),
                                )
                              },
                              (other) => other.set(chunkBy, odbLiteral('words')),
                            )
                          },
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

  pkg.proc('sync_text_index', {}, ({ body }) => {
    body.call(odbOracleText.syncIndex(odbLiteral(`${odbEnv.schemaUsername}.KNB_CHUNKS_TEXT_IDX`)))
  })

  return { refreshBatch }
}

export function registerIndexActions(pkg: Pick<Package, 'proc'>): { reindex: KnobaProcedure } {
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
    auth: { match: 'any', roles: ['knowledge-admin', 'admin'] },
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
    auth: { match: 'any', roles: ['knowledge-admin', 'admin'] },
    method: 'POST',
    path: '/reindex',
    module: 'knoba',
    basePath: '/knoba',
    response: { id: reindex.parameters.id, count: reindex.parameters.count },
  })

  return { reindex }
}
