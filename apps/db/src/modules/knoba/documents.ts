import {
  cond,
  defineService,
  odbAuth,
  odbDbmsLob,
  odbHttp,
  odbLiteral,
  odbOracle,
  odbQuery,
  resultField,
  odbStorage,
  odbType,
  plsqlExpr,
  storageFiles,
  storageRefs,
  settingsStore,
  type Package,
} from '@odbvue/odb'
import {
  generalCollectionId,
  knbCollections,
  knbDocuments,
  knbDocumentCollections,
  knbChunks,
  knbJobs,
  miningModelObjects,
} from './schema.js'
import type { registerModelHelpers } from './models.js'
import type { registerIndexWorkers } from './indexing.js'
import { readableDocumentCollections } from './collections.js'

export function registerDocuments(
  pkg: Pick<Package, 'proc'>,
  helpers: ReturnType<typeof registerModelHelpers>,
  indexing: ReturnType<typeof registerIndexWorkers>,
) {
  const { modelPrefixes } = helpers
  const { refreshBatch } = indexing
  const status = pkg.proc(
    'read_status',
    {
      in: { actorId: odbType.guid() },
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
      const { model, objectId, passagePrefix, queryPrefix, adminFlag } = body.variables({
        model: odbType.string(128),
        objectId: odbType.number(),
        passagePrefix: odbType.string(64),
        queryPrefix: odbType.string(64),
        adminFlag: odbType.integer(),
      })
      body.set(adminFlag, 0)
      body.ifThen(
        cond.or([
          cond.eq(odbAuth.role.has(params.actorId, odbLiteral('admin')), true),
          cond.eq(odbAuth.role.has(params.actorId, odbLiteral('knowledge-admin')), true),
        ]),
        (admin) => admin.set(adminFlag, 1),
      )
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
          .where(cond.ne(documents.status, 'DELETED'))
          .where(
            cond.or([
              cond.eq(adminFlag, 1),
              cond.exists(readableDocumentCollections(documents.id, params.actorId)),
            ]),
          ),
      )
      body.set(params.reindexing, 0)
      body.ifThen(cond.eq(adminFlag, 1), (admin) =>
        admin.query(
          odbQuery()
            .selectFrom(knbJobs)
            .select(odbOracle.count())
            .into(params.reindexing)
            .where(cond.eq(knbJobs.jobType, 'REINDEX'))
            .where(
              cond.or([cond.eq(knbJobs.status, 'QUEUED'), cond.eq(knbJobs.status, 'RUNNING')]),
            ),
        ),
      )
    },
  )
  defineService(status, {
    auth: {
      match: 'any',
      roles: ['knowledge-search', 'knowledge-read-all', 'knowledge-admin', 'admin'],
    },
    method: 'GET',
    path: '/status',
    module: 'knoba',
    basePath: '/knoba',
    context: { userId: status.parameters.actorId },
    response: {
      readyCount: status.parameters.readyCount,
      queuedCount: status.parameters.queuedCount,
      indexingCount: status.parameters.indexingCount,
      failedCount: status.parameters.failedCount,
      unindexedCount: status.parameters.unindexedCount,
      reindexing: status.parameters.reindexing,
    },
  })

  const listDocuments = pkg.proc(
    'list_documents',
    {
      in: {
        after: odbType.json(),
        limit: odbType.integer(),
        search: odbType.string(255),
        collectionId: odbType.guid(),
      },
      out: { items: odbType.resultset() },
    },
    ({ params: { after, limit, search, collectionId, items }, body }) => {
      const documentCollection = knbCollections.as('document_collection')
      const membership = knbDocumentCollections.as('document_membership')
      const outerDocument = knbDocuments.as('knb_documents')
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
          odbOracle.scalarSubquery(
            'VARCHAR2',
            odbQuery()
              .selectFrom(documentCollection)
              .join(membership, cond.eq(membership.collectionId, documentCollection.id))
              .select(odbOracle.listAgg(documentCollection.collectionName, odbLiteral(', ')))
              .where(cond.eq(membership.documentId, outerDocument.id)),
          ),
          resultField('collectionNames', 'string', { nullable: true }),
        )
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
        .where(
          cond.or([
            cond.isNull(collectionId),
            cond.exists(
              odbQuery()
                .selectFrom(membership)
                .select(membership.documentId)
                .where(cond.eq(membership.documentId, outerDocument.id))
                .where(cond.eq(membership.collectionId, collectionId)),
            ),
          ]),
        )
        .orderBy(knbDocuments.createdAt, 'desc')
        .orderBy(knbDocuments.id, 'desc')
      query = query.where(
        cond.or([cond.isNull(search), cond.regexpLike(knbDocuments.fileName, search)]),
      )
      body.openFor(items, query.paginate({ cursor: after, limit }))
    },
  )
  defineService(listDocuments, {
    auth: { match: 'any', roles: ['knowledge-admin', 'admin'] },
    method: 'GET',
    path: '/documents',
    module: 'knoba',
    basePath: '/knoba',
    query: {
      cursor: listDocuments.parameters.after,
      limit: listDocuments.parameters.limit,
      search: listDocuments.parameters.search,
      collectionId: listDocuments.parameters.collectionId,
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
        collectionId: odbType.guid(),
      },
      out: { id: odbType.guid() },
    },
    ({ params: { ownerId, fileName, mimeType, fileSize, content, collectionId, id }, body }) => {
      const { maxFileSizeMb, storageId, jobId, targetCollection } = body.variables({
        maxFileSizeMb: odbType.number(),
        storageId: odbType.guid(),
        jobId: odbType.guid(),
        targetCollection: odbType.guid(),
      })
      body.block((find) => {
        find.query(
          odbQuery()
            .selectFrom(knbCollections)
            .select(knbCollections.id)
            .into(targetCollection)
            .where(
              cond.eq(
                knbCollections.id,
                odbOracle.nvl(collectionId, odbLiteral(generalCollectionId)),
              ),
            )
            .where(cond.eq(knbCollections.active, true))
            .forUpdate(),
        )
        find.when('NO_DATA_FOUND', (missing) => missing.notFound('KNOBA_COLLECTION_NOT_FOUND'))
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
      body.insertInto(knbDocumentCollections, { documentId: id, collectionId: targetCollection })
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
    auth: { match: 'any', roles: ['knowledge-admin', 'admin'] },
    method: 'POST',
    path: '/documents',
    module: 'knoba',
    basePath: '/knoba',
    body: { content: uploadDocument.parameters.content },
    query: {
      fileName: uploadDocument.parameters.fileName,
      mimeType: uploadDocument.parameters.mimeType,
      fileSize: uploadDocument.parameters.fileSize,
      collectionId: uploadDocument.parameters.collectionId,
    },
    context: { userId: uploadDocument.parameters.ownerId },
    response: {
      id: uploadDocument.parameters.id,
    },
  })

  const listDocumentCollections = pkg.proc(
    'list_document_collections',
    {
      in: {
        id: odbType.guid(),
        after: odbType.json(),
        limit: odbType.integer(),
        search: odbType.string(200),
      },
      out: { items: odbType.resultset() },
    },
    ({ params: { id, after, limit, search, items }, body }) => {
      const { found } = body.variables({ found: odbType.guid() })
      body.query(
        odbQuery()
          .selectFrom(knbDocuments)
          .select(knbDocuments.id)
          .into(found)
          .where(cond.eq(knbDocuments.id, id))
          .where(cond.ne(knbDocuments.status, 'DELETED')),
      )
      const membership = knbDocumentCollections.as('assigned_membership')
      const collection = knbCollections.as('knb_collections')
      const assigned = cond.exists(
        odbQuery()
          .selectFrom(membership)
          .select(membership.documentId)
          .where(cond.eq(membership.documentId, id))
          .where(cond.eq(membership.collectionId, collection.id)),
      )
      const term = odbOracle.lower(odbOracle.trim(search))
      body.openFor(
        items,
        odbQuery()
          .selectFrom(knbCollections)
          .select([knbCollections.id, knbCollections.collectionName, knbCollections.active])
          .selectAs(
            odbOracle.caseWhen(assigned, odbLiteral(1), odbLiteral(0), 'NUMBER'),
            resultField('assigned', 'number', { nullable: false }),
          )
          .where(cond.or([cond.eq(knbCollections.active, true), assigned]))
          .where(
            cond.or([
              cond.isNull(term),
              cond.gt(odbOracle.instr(odbOracle.lower(knbCollections.collectionName), term), 0),
            ]),
          )
          .orderBy(knbCollections.id)
          .paginate({ cursor: after, limit }),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('KNOBA_DOCUMENT_NOT_FOUND'))
    },
  )
  defineService(listDocumentCollections, {
    auth: { match: 'any', roles: ['knowledge-admin', 'admin'] },
    method: 'GET',
    path: '/documents/:id/collections',
    module: 'knoba',
    basePath: '/knoba',
    uri: { id: listDocumentCollections.parameters.id },
    query: {
      cursor: listDocumentCollections.parameters.after,
      limit: listDocumentCollections.parameters.limit,
      search: listDocumentCollections.parameters.search,
    },
    response: { items: listDocumentCollections.parameters.items },
  })

  const setDocumentCollection = pkg.proc(
    'set_document_collection',
    { in: { id: odbType.guid(), collectionId: odbType.guid(), assigned: odbType.boolean() } },
    ({ params: { id, collectionId, assigned }, body }) => {
      const { found, active, present, count } = body.variables({
        found: odbType.guid(),
        active: odbType.integer(),
        present: odbType.integer(),
        count: odbType.integer(),
      })
      body.ifThen(cond.isNull(assigned), (invalid) => invalid.invalid('KNOBA_COLLECTION_INVALID'))
      body.block((find) => {
        find.query(
          odbQuery()
            .selectFrom(knbCollections)
            .select([knbCollections.id, knbCollections.active])
            .into(found, active)
            .where(cond.eq(knbCollections.id, collectionId))
            .forUpdate(),
        )
        find.when('NO_DATA_FOUND', (missing) => missing.notFound('KNOBA_COLLECTION_NOT_FOUND'))
      })
      body.ifThen(cond.and([cond.eq(assigned, true), cond.eq(active, 0)]), (invalid) =>
        invalid.invalid('KNOBA_COLLECTION_INVALID'),
      )
      body.block((find) => {
        find.query(
          odbQuery()
            .selectFrom(knbDocuments)
            .select(knbDocuments.id)
            .into(found)
            .where(cond.eq(knbDocuments.id, id))
            .where(cond.ne(knbDocuments.status, 'DELETED'))
            .forUpdate(),
        )
        find.when('NO_DATA_FOUND', (missing) => missing.notFound('KNOBA_DOCUMENT_NOT_FOUND'))
      })
      body.query(
        odbQuery()
          .selectFrom(knbDocumentCollections)
          .select(odbOracle.count())
          .into(present)
          .where(cond.eq(knbDocumentCollections.documentId, id))
          .where(cond.eq(knbDocumentCollections.collectionId, collectionId)),
      )
      body.ifThen(cond.and([cond.eq(assigned, true), cond.eq(present, 0)]), (add) =>
        add.insertInto(knbDocumentCollections, { documentId: id, collectionId }),
      )
      body.ifThen(cond.and([cond.eq(assigned, false), cond.gt(present, 0)]), (remove) => {
        remove.query(
          odbQuery()
            .selectFrom(knbDocumentCollections)
            .select(odbOracle.count())
            .into(count)
            .where(cond.eq(knbDocumentCollections.documentId, id)),
        )
        remove.ifThen(cond.lte(count, 1), (invalid) =>
          invalid.invalid('KNOBA_DOCUMENT_COLLECTION_REQUIRED'),
        )
        remove.query(
          odbQuery()
            .deleteFrom(knbDocumentCollections)
            .where(cond.eq(knbDocumentCollections.documentId, id))
            .where(cond.eq(knbDocumentCollections.collectionId, collectionId)),
        )
      })
    },
  )
  defineService(setDocumentCollection, {
    auth: { match: 'any', roles: ['knowledge-admin', 'admin'] },
    method: 'PUT',
    path: '/documents/:id/collections',
    module: 'knoba',
    basePath: '/knoba',
    uri: { id: setDocumentCollection.parameters.id },
    body: {
      collectionId: setDocumentCollection.parameters.collectionId,
      assigned: setDocumentCollection.parameters.assigned,
    },
    responseStatus: 204,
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
    auth: { match: 'any', roles: ['knowledge-admin', 'admin'] },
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
    auth: { match: 'any', roles: ['knowledge-admin', 'admin'] },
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
          .deleteFrom(knbDocumentCollections)
          .where(cond.eq(knbDocumentCollections.documentId, id)),
      )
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
    auth: { match: 'any', roles: ['knowledge-admin', 'admin'] },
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
    auth: { match: 'any', roles: ['knowledge-admin', 'admin'] },
    method: 'POST',
    path: '/documents/:id/retry',
    module: 'knoba',
    basePath: '/knoba',
    uri: { id: retryDocument.parameters.id },
    responseStatus: 204,
  })
}
