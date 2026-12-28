import {
  storageFiles,
  storageRefs,
  storageTransfers,
  storageUsage,
  storageS3Endpoints,
  cond,
  defineService,
  odbOracle,
  odbLiteral,
  odbQuery,
  odbStorage,
  odbTable,
  odbType,
  PlsqlExpression,
  resultField,
  type Package,
  type ProcedureBuildContext,
} from '@odbvue/odb'
import { searchPageInputs, findUserId } from './shared.js'

export function registerStorage(pkg: Pick<Package, 'proc'>) {
  const listStorageParameters = {
    in: {
      ...searchPageInputs,
      ownerId: odbType.guid(),
    },
    out: { items: odbType.resultset() },
  }
  const openStorageFiles = ({
    params: { after, limit, search, ownerId, items },
    body,
  }: ProcedureBuildContext<typeof listStorageParameters>) => {
    const term = odbOracle.lower(odbOracle.trim(search))
    body.openFor(
      items,
      odbQuery()
        .selectFrom(storageFiles)
        .select([
          storageFiles.id,
          storageFiles.ownerId,
          storageFiles.fileName,
          storageFiles.mimeType,
          storageFiles.fileSize,
          storageFiles.backend,
          storageFiles.status,
          storageFiles.createdAt,
        ])
        .where(
          cond.or([
            cond.isNull(term),
            cond.gt(odbOracle.instr(odbOracle.lower(storageFiles.fileName), term), 0),
            cond.gt(odbOracle.instr(odbOracle.lower(storageFiles.ownerId), term), 0),
          ]),
        )
        .where(cond.or([cond.isNull(ownerId), cond.eq(storageFiles.ownerId, ownerId)]))
        .orderBy(storageFiles.createdAt, 'desc')
        .orderBy(storageFiles.id, 'desc')
        .paginate({ cursor: after, limit }),
    )
  }

  const listStorage = pkg.proc('list_storage', listStorageParameters, openStorageFiles)
  defineService(listStorage, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/storage',
    summary: 'List stored file metadata, optionally searched by filename or owner ID',
    query: {
      cursor: listStorage.parameters.after,
      limit: listStorage.parameters.limit,
      search: listStorage.parameters.search,
      ownerId: listStorage.parameters.ownerId,
    },
    response: { items: listStorage.parameters.items },
  })

  const listUserStorage = pkg.proc(
    'list_user_storage',
    {
      in: { id: odbType.guid(), ...searchPageInputs },
      out: { items: odbType.resultset() },
    },
    ({ params: { id, after, limit, search, items }, body }) => {
      const { foundId } = body.variables({ foundId: odbType.guid() })
      const term = odbOracle.lower(odbOracle.trim(search))
      body.query(findUserId(id).into(foundId))
      body.openFor(
        items,
        odbQuery()
          .selectFrom(storageFiles)
          .select([
            storageFiles.id,
            storageFiles.ownerId,
            storageFiles.fileName,
            storageFiles.mimeType,
            storageFiles.fileSize,
            storageFiles.backend,
            storageFiles.status,
            storageFiles.createdAt,
          ])
          .where(
            cond.and([
              cond.eq(storageFiles.ownerId, id),
              cond.or([
                cond.isNull(term),
                cond.gt(odbOracle.instr(odbOracle.lower(storageFiles.fileName), term), 0),
              ]),
            ]),
          )
          .orderBy(storageFiles.createdAt, 'desc')
          .orderBy(storageFiles.id, 'desc')
          .paginate({ cursor: after, limit }),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('ADMIN_USER_NOT_FOUND'))
    },
  )
  defineService(listUserStorage, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/users/:id/storage',
    summary: 'List metadata for files owned by one user',
    uri: { id: listUserStorage.parameters.id },
    query: {
      cursor: listUserStorage.parameters.after,
      limit: listUserStorage.parameters.limit,
      search: listUserStorage.parameters.search,
    },
    response: { items: listUserStorage.parameters.items },
  })

  const storageEndpoints = odbTable('storage_endpoints', (t) => ({
    id: t.string(32).primaryKey(),
    backend: t.string(3).notNull(),
    fileCount: t.number().notNull(),
    totalBytes: t.number().notNull(),
    endpointName: t.string('name', 64).notNull(),
    endpoint: t.string(2048),
    region: t.string(128),
    bucket: t.string(63),
    prefix: t.string(256),
  }))

  const listStorageEndpoints = pkg.proc(
    'list_storage_endpoints',
    {
      in: searchPageInputs,
      out: { items: odbType.resultset() },
    },
    ({ params: { after, limit, search, items }, body }) => {
      const term = odbOracle.lower(odbOracle.trim(search))
      const usage = storageUsage.as('u')
      const endpoint = storageS3Endpoints.as('e')
      const endpoints = odbQuery()
        .selectFrom(usage)
        .leftJoin(endpoint, cond.eq(endpoint.id, usage.s3EndpointId))
        .select([
          usage.id,
          usage.backend,
          usage.fileCount,
          usage.totalBytes,
          endpoint.endpoint,
          endpoint.region,
          endpoint.bucket,
          endpoint.prefix,
        ])
        .selectAs(
          odbOracle.nvl(endpoint.endpointName, odbLiteral('DB')),
          resultField('name', 'string'),
        )
      body.openFor(
        items,
        odbQuery()
          .selectFromSubquery(storageEndpoints, endpoints)
          .where(
            cond.or([
              cond.isNull(term),
              cond.gt(odbOracle.instr(odbOracle.lower(storageEndpoints.endpointName), term), 0),
              cond.gt(odbOracle.instr(odbOracle.lower(storageEndpoints.endpoint), term), 0),
              cond.gt(odbOracle.instr(odbOracle.lower(storageEndpoints.bucket), term), 0),
            ]),
          )
          .orderBy(storageEndpoints.id)
          .paginate({ cursor: after, limit }),
      )
    },
  )
  defineService(listStorageEndpoints, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/storage/endpoints',
    summary: 'List database and S3 endpoint managed file counts and byte totals',
    query: {
      cursor: listStorageEndpoints.parameters.after,
      limit: listStorageEndpoints.parameters.limit,
      search: listStorageEndpoints.parameters.search,
    },
    response: { items: listStorageEndpoints.parameters.items },
  })

  const getStorage = pkg.proc(
    'get_storage',
    {
      in: { id: odbStorage.types.id },
      out: {
        storageId: storageFiles.id,
        ownerId: storageFiles.ownerId,
        fileName: storageFiles.fileName,
        mimeType: storageFiles.mimeType,
        fileSize: storageFiles.fileSize,
        backend: storageFiles.backend,
        status: storageFiles.status,
        checksumSha256: { ...odbType.string(64), nullable: true },
        createdAt: odbType.string(32),
        hotUntil: { ...odbType.string(32), nullable: true },
        migratedAt: { ...odbType.string(32), nullable: true },
        lastAccessedAt: { ...odbType.string(32), nullable: true },
        meta: odbStorage.types.meta,
        references: odbType.resultset(),
        transfers: odbType.resultset(),
      },
    },
    ({ params, body }) => {
      const utcTimestamp = (column: { toSQL(): string }) =>
        new PlsqlExpression(
          'VARCHAR2',
          `TO_CHAR(${column.toSQL()}, 'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"')`,
        )
      body.query(
        odbQuery()
          .selectFrom(storageFiles)
          .select([
            storageFiles.id,
            storageFiles.ownerId,
            storageFiles.fileName,
            storageFiles.mimeType,
            storageFiles.fileSize,
            storageFiles.backend,
            storageFiles.status,
            storageFiles.checksumSha256,
            storageFiles.meta,
          ])
          .selectAs(utcTimestamp(storageFiles.createdAt), resultField('createdAt', 'string'))
          .selectAs(
            utcTimestamp(storageFiles.hotUntil),
            resultField('hotUntil', 'string', { nullable: true }),
          )
          .selectAs(
            utcTimestamp(storageFiles.migratedAt),
            resultField('migratedAt', 'string', { nullable: true }),
          )
          .selectAs(
            utcTimestamp(storageFiles.lastAccessedAt),
            resultField('lastAccessedAt', 'string', { nullable: true }),
          )
          .into(
            params.storageId,
            params.ownerId,
            params.fileName,
            params.mimeType,
            params.fileSize,
            params.backend,
            params.status,
            params.checksumSha256,
            params.createdAt,
            params.hotUntil,
            params.migratedAt,
            params.lastAccessedAt,
            params.meta,
          )
          .where(cond.eq(storageFiles.id, params.id)),
      )
      body.openFor(
        params.references,
        odbQuery()
          .selectFrom(storageRefs)
          .select([
            storageRefs.entityType,
            storageRefs.entityId,
            storageRefs.relationship,
            storageRefs.createdAt,
          ])
          .where(cond.eq(storageRefs.idStorage, params.id))
          .orderBy(storageRefs.entityType)
          .orderBy(storageRefs.entityId)
          .orderBy(storageRefs.relationship),
      )
      body.openFor(
        params.transfers,
        odbQuery()
          .selectFrom(storageTransfers)
          .select([
            storageTransfers.id,
            storageTransfers.operation,
            storageTransfers.status,
            storageTransfers.attempts,
            storageTransfers.nextAttemptAt,
            storageTransfers.startedAt,
            storageTransfers.completedAt,
            storageTransfers.error,
            storageTransfers.createdAt,
          ])
          .where(cond.eq(storageTransfers.storageId, params.id))
          .orderBy(storageTransfers.createdAt, 'desc')
          .orderBy(storageTransfers.id, 'desc'),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('ADMIN_STORAGE_NOT_FOUND'))
    },
  )
  defineService(getStorage, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/storage/:id',
    summary: 'Read file metadata, references and transfer history without file content',
    uri: { id: getStorage.parameters.id },
    response: {
      id: getStorage.parameters.storageId,
      ownerId: getStorage.parameters.ownerId,
      fileName: getStorage.parameters.fileName,
      mimeType: getStorage.parameters.mimeType,
      fileSize: getStorage.parameters.fileSize,
      backend: getStorage.parameters.backend,
      status: getStorage.parameters.status,
      checksumSha256: getStorage.parameters.checksumSha256,
      createdAt: getStorage.parameters.createdAt,
      hotUntil: getStorage.parameters.hotUntil,
      migratedAt: getStorage.parameters.migratedAt,
      lastAccessedAt: getStorage.parameters.lastAccessedAt,
      meta: getStorage.parameters.meta,
      references: getStorage.parameters.references,
      transfers: getStorage.parameters.transfers,
    },
  })
}
