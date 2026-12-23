import {
  cond,
  defineMigration,
  defineService,
  odbAIModels,
  aiModels,
  odbAuth,
  odbDbmsLob,
  odbEnv,
  odbLiteral,
  odbOracle,
  odbPackage,
  odbQuery,
  odbScheduler,
  odbSettings,
  odbStorage,
  odbTable,
  odbType,
  plsqlExpr,
  settingsStore,
  type Package,
} from '@odbvue/odb'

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
  embeddingJson: table.clob(),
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

const knbJobs = odbTable('knb_index_jobs', (table) => ({
  id: table.guid().primaryKey(),
  documentId: table.guid(),
  jobType: table.string(16).notNull(),
  status: table.string(16).notNull().default('QUEUED'),
  progress: table.number().precision(5).notNull().default(0),
  error: table.string(2000),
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
  pkg.proc('index_job', {}, ({ body }) => {
    const {
      owner,
      storage,
      name,
      mimeType,
      size,
      content,
      meta,
      text,
      embedding,
      model,
      chunkSize,
      overlap,
      offset,
      index,
      chunk,
      chunkId,
      destOffset,
      srcOffset,
      langContext,
      warning,
      error,
      finished,
    } = body.variables({
      owner: odbType.guid(),
      storage: odbType.guid(),
      name: odbType.string(255),
      mimeType: odbType.string(200),
      size: odbType.number(),
      content: odbType.blob(),
      meta: odbType.clob(),
      text: odbType.clob(),
      embedding: odbType.clob(),
      model: odbType.string(128),
      chunkSize: odbType.integer(),
      overlap: odbType.integer(),
      offset: odbType.integer(),
      index: odbType.integer(),
      chunk: odbType.string(32767),
      chunkId: odbType.guid(),
      destOffset: odbType.custom('INTEGER'),
      srcOffset: odbType.custom('INTEGER'),
      langContext: odbType.custom('INTEGER'),
      warning: odbType.custom('INTEGER'),
      error: odbType.string(2000),
      finished: odbType.boolean(),
    })
    body.forQuery(
      'j',
      odbQuery()
        .selectFrom(knbJobs)
        .select([knbJobs.id, knbJobs.documentId, knbJobs.jobType])
        .where(cond.eq(knbJobs.status, 'QUEUED'))
        .orderBy(knbJobs.createdAt)
        .orderBy(knbJobs.id)
        .forUpdate({ skipLocked: true }),
      (job, loop) => {
        const jobId = job.column('id')
        const documentId = job.column('document_id')
        loop.savepoint('index_start')
        loop.block((work) => {
          work.query(
            odbQuery()
              .updateTable(knbJobs)
              .set({ status: 'RUNNING', startedAt: odbOracle.utcNow(), error: null })
              .where(cond.eq(knbJobs.id, jobId)),
          )
          work.query(
            odbQuery()
              .selectFrom(settingsStore)
              .select(odbDbmsLob.substr(settingsStore.value, 128, 1))
              .into(model)
              .where(cond.eq(settingsStore.id, 'KNOBA_ACTIVE_MODEL'))
              .forUpdate(),
          )
          work.ifThen(
            cond.eq(job.column('job_type'), 'REINDEX'),
            (reindex) => {
              const documents = knbDocuments.as('d')
              const pending = knbJobs.as('q')
              reindex.query(
                odbQuery()
                  .insertInto(knbJobs)
                  .fromSelect(
                    ['id', 'documentId', 'jobType', 'status', 'progress'],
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
                        documents.id,
                        odbLiteral('INDEX'),
                        odbLiteral('QUEUED'),
                        odbLiteral(0),
                      ])
                      .where(cond.ne(documents.status, 'DELETED'))
                      .where(cond.isNull(pending.id)),
                  ),
              )
              reindex.query(
                odbQuery()
                  .updateTable(knbDocuments)
                  .set({ status: 'QUEUED', error: null, updatedAt: odbOracle.utcNow() })
                  .where(cond.ne(knbDocuments.status, 'DELETED')),
              )
            },
            (indexing) => {
              indexing.query(
                odbQuery()
                  .selectFrom(knbDocuments)
                  .select([knbDocuments.ownerId, knbDocuments.storageId])
                  .into(owner, storage)
                  .where(cond.eq(knbDocuments.id, documentId))
                  .where(cond.ne(knbDocuments.status, 'DELETED'))
                  .forUpdate(),
              )
              indexing.query(
                odbQuery()
                  .updateTable(knbDocuments)
                  .set({ status: 'INDEXING', error: null, updatedAt: odbOracle.utcNow() })
                  .where(cond.eq(knbDocuments.id, documentId)),
              )
              for (const [id, target] of [
                ['KNOBA_CHUNK_SIZE', chunkSize],
                ['KNOBA_CHUNK_OVERLAP', overlap],
              ] as const) {
                indexing.query(
                  odbQuery()
                    .selectFrom(settingsStore)
                    .select(odbOracle.toNumber(odbDbmsLob.substr(settingsStore.value, 10, 1)))
                    .into(target)
                    .where(cond.eq(settingsStore.id, id)),
                )
              }
              indexing.ifThen(
                cond.or([
                  cond.isNull(model),
                  cond.isNull(chunkSize),
                  cond.isNull(overlap),
                  cond.lt(chunkSize, 1),
                  cond.gt(chunkSize, 4000),
                  cond.lt(overlap, 0),
                  cond.gte(overlap, chunkSize),
                ]),
                (invalid) =>
                  invalid.raiseApplicationError(
                    -20001,
                    odbLiteral('Invalid Knoba indexing configuration'),
                  ),
              )
              indexing.call(odbStorage.read(owner, storage, name, mimeType, size, content, meta))
              indexing.ifThen(cond.ne(odbOracle.lower(mimeType), 'text/plain'), (invalid) =>
                invalid.raiseApplicationError(
                  -20001,
                  odbLiteral('Only UTF-8 plain text documents are supported for indexing'),
                ),
              )
              indexing.call(odbDbmsLob.createTemporary(text, true))
              indexing.set(destOffset, 1).set(srcOffset, 1).set(langContext, 0)
              indexing.call(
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
              indexing.ifThen(
                cond.or([cond.ne(warning, 0), cond.eq(odbDbmsLob.getLength(text), 0)]),
                (invalid) =>
                  invalid.raiseApplicationError(
                    -20001,
                    odbLiteral('Document is empty or not valid UTF-8'),
                  ),
              )
              indexing.query(
                odbQuery().deleteFrom(knbChunks).where(cond.eq(knbChunks.documentId, documentId)),
              )
              indexing.set(offset, 1).set(index, 0).set(finished, false)
              indexing.while(
                cond.and([cond.lte(offset, odbDbmsLob.getLength(text)), cond.eq(finished, false)]),
                (chunking) => {
                  chunking.set(chunk, odbDbmsLob.substr(text, chunkSize, offset))
                  chunking.call(odbAIModels.embed(model, odbOracle.toClob(chunk), embedding))
                  chunking.ifThen(cond.isNull(embedding), (invalid) =>
                    invalid.raiseApplicationError(
                      -20001,
                      odbLiteral('Model returned an empty embedding'),
                    ),
                  )
                  chunking.set(chunkId, odbOracle.lower(odbOracle.rawToHex(odbOracle.sysGuid())))
                  chunking.insertInto(knbChunks, {
                    id: chunkId,
                    documentId,
                    chunkIndex: index,
                    content: chunk,
                    modelName: model,
                  })
                  chunking.query(
                    odbQuery()
                      .insertInto('knb_chunk_vectors')
                      .values({
                        chunk_id: chunkId,
                        embedding: plsqlExpr.call('VECTOR', 'TO_VECTOR', embedding),
                      }),
                  )
                  chunking.ifThen(cond.eq(odbDbmsLob.isTemporary(embedding), 1), (temporary) =>
                    temporary.call(odbDbmsLob.freeTemporary(embedding)),
                  )
                  chunking.set(index, plsqlExpr.add(index, 1))
                  chunking.ifThen(
                    cond.gt(
                      plsqlExpr.add(offset, odbOracle.length(chunk)),
                      odbDbmsLob.getLength(text),
                    ),
                    (last) => last.set(finished, true),
                    (more) =>
                      more.set(
                        offset,
                        plsqlExpr.add(
                          offset,
                          plsqlExpr.call(
                            'NUMBER',
                            'GREATEST',
                            plsqlExpr.subtract(odbOracle.length(chunk), overlap),
                            odbLiteral(1),
                          ),
                        ),
                      ),
                  )
                },
              )
              indexing.query(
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
              indexing.call(odbDbmsLob.freeTemporary(text))
            },
          )
          work.query(
            odbQuery()
              .updateTable(knbJobs)
              .set({ status: 'COMPLETE', progress: 100, completedAt: odbOracle.utcNow() })
              .where(cond.eq(knbJobs.id, jobId)),
          )
          work.whenOthers((failed) => {
            failed.set(error, odbOracle.substr(odbOracle.sqlerrm(), 1, 2000))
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
            for (const lob of [text, embedding]) {
              failed.ifThen(cond.eq(odbDbmsLob.isTemporary(lob), 1), (temporary) =>
                temporary.call(odbDbmsLob.freeTemporary(lob)),
              )
            }
          })
        })
        loop.commit()
        loop.return()
      },
    )
  })

  const listDocuments = pkg.proc(
    'list_documents',
    {
      in: {
        ownerId: odbType.guid(),
        after: odbType.json(),
        limit: odbType.integer(),
        search: odbType.string(255),
      },
      out: { items: odbType.resultset() },
    },
    ({ params: { ownerId, after, limit, search, items }, body }) => {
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
        .where(cond.eq(knbDocuments.ownerId, ownerId))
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
    context: { userId: listDocuments.parameters.ownerId },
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
      out: { id: odbType.guid(), storageId: odbType.guid(), jobId: odbType.guid() },
    },
    ({
      params: { ownerId, fileName, mimeType, fileSize, content, id, storageId, jobId },
      body,
    }) => {
      body.ifThen(
        cond.or([
          cond.isNull(content),
          cond.isNull(fileSize),
          cond.ne(fileSize, odbDbmsLob.getLength(content)),
        ]),
        (invalid) => invalid.invalid('KNOBA_FILE_SIZE_MISMATCH'),
      )
      body.set(id, odbOracle.lower(odbOracle.rawToHex(odbOracle.sysGuid())))
      body.set(storageId, odbOracle.lower(odbOracle.rawToHex(odbOracle.sysGuid())))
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
      storageId: uploadDocument.parameters.storageId,
      jobId: uploadDocument.parameters.jobId,
    },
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
            knbJobs.documentId,
            knbJobs.jobType,
            knbJobs.status,
            knbJobs.progress,
            knbJobs.error,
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
      body.set(id, odbOracle.lower(odbOracle.rawToHex(odbOracle.sysGuid())))
      body.set(count, 1)
      body.insertInto(knbJobs, { id, jobType: 'REINDEX', status: 'QUEUED', progress: 0 })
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
      out: { items: odbType.resultset() },
    },
    ({ params: { after, limit, items }, body }) => {
      body.call(odbAIModels.listCatalog(after, limit, items))
    },
  )
  defineService(listModels, {
    auth: { match: 'any', roles: ['knowledge-settings', 'admin'] },
    method: 'GET',
    path: '/models',
    module: 'knoba',
    basePath: '/knoba',
    query: { cursor: listModels.parameters.after, limit: listModels.parameters.limit },
    response: { items: listModels.parameters.items },
  })

  const installModel = pkg.proc(
    'install_model',
    { in: { modelName: odbType.string(123), uri: odbType.string(4000) } },
    ({ params: { modelName, uri }, body }) => {
      body.call(odbAIModels.install(modelName, uri))
    },
  )
  defineService(installModel, {
    auth: { match: 'any', roles: ['knowledge-settings', 'admin'] },
    method: 'POST',
    path: '/models',
    module: 'knoba',
    basePath: '/knoba',
    body: { modelName: installModel.parameters.modelName, uri: installModel.parameters.uri },
  })

  const selectModel = pkg.proc(
    'select_model',
    { in: { modelName: odbType.string(123) }, out: { jobId: odbType.guid() } },
    ({ params: { modelName, jobId }, body }) => {
      body.raw(`DECLARE
        l_count PLS_INTEGER;
      BEGIN
        SELECT COUNT(*) INTO l_count FROM user_mining_models
          WHERE model_name = UPPER(${modelName.toSQL()}) AND algorithm = 'ONNX';
        IF l_count <> 1 THEN RAISE_APPLICATION_ERROR(-20001, 'Installed ONNX model not found'); END IF;
      END;`)
      body.call(
        odbSettings.updateValue(odbLiteral('KNOBA_ACTIVE_MODEL'), odbOracle.upper(modelName)),
      )
      body.set(jobId, odbOracle.lower(odbOracle.rawToHex(odbOracle.sysGuid())))
      body.insertInto(knbJobs, { id: jobId, jobType: 'REINDEX', status: 'QUEUED', progress: 0 })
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
      const { model, meta, embedding } = body.variables({
        model: odbSettings.types.value,
        meta: odbSettings.types.meta,
        embedding: odbType.clob(),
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
      body.call(odbAIModels.embed(model, question, embedding))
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

export const migration = defineMigration('00000000000004_knoba', {
  schema: odbEnv.schemaUsername,
})
  .install(modelGrants)
  .install(aiModels)
  .install(odbAIModels)
  .install(knbDocuments)
  .install(knbChunks)
  .install(knbJobs)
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
  .upRaw(`BEGIN ${odbEnv.schemaUsername}.odb_scheduler.enable_job('KNOBA_INDEXING_JOB'); END;\n/`)
  .upRaw(`INSERT INTO ${odbEnv.schemaUsername}.knb_index_jobs (id, document_id, job_type, status, progress)
    SELECT LOWER(RAWTOHEX(SYS_GUID())), d.id, 'INDEX', 'QUEUED', 0
    FROM ${odbEnv.schemaUsername}.knb_documents d
    WHERE d.status = 'QUEUED'
      AND NOT EXISTS (SELECT 1 FROM ${odbEnv.schemaUsername}.knb_index_jobs j
        WHERE j.document_id = d.id AND j.status IN ('QUEUED', 'RUNNING'));`)
