import { odbLiteral, plsqlCall, type PlsqlRenderable } from '../../schema/attribute.js'
import { qualify } from '../../schema/ddl.js'
import { odbBlock } from '../../schema/package.js'
import { odbScheduler } from '../scheduler/index.js'
import { MAX_FILE_BYTES } from './constants.js'
import { odbStoragePackage } from './package.js'
import {
  storageFiles,
  storageRefs,
  storageS3Endpoints,
  storageTransfers,
  storageUsage,
} from './tables.js'
import { storageTypes } from './types.js'

const seededTransferJob = odbScheduler.seed({
  name: 'ODB_STORAGE_SYNC',
  action: 'ODB_STORAGE.SYNC',
  schedule: 'FREQ=MINUTELY;INTERVAL=10',
  description: 'Move eligible Oracle BLOB files to S3-compatible object storage',
})

export const odbStorage = {
  transferJob: {
    toSQLUp(options: { schema?: string } = {}): string {
      const seed = seededTransferJob.toSQLUp(options)
      const enable = qualify('odb_scheduler.enable_job', options.schema?.toUpperCase())
      return [
        seed,
        odbBlock((body) => body.call(plsqlCall(enable, odbLiteral('ODB_STORAGE_SYNC')))),
      ].join('\n')
    },
    toSQLDown(options: { schema?: string } = {}): string {
      return seededTransferJob.toSQLDown(options)
    },
  },
  toSQLUp(options: { schema?: string } = {}): string {
    return [
      storageS3Endpoints.toSQLUp(options),
      storageUsage.toSQLUp(options),
      `INSERT INTO ${qualify('odb_storage_usage', options.schema?.toUpperCase())} (id, backend) VALUES ('DB', 'DB');`,
      storageFiles.toSQLUp(options),
      storageRefs.toSQLUp(options),
      storageTransfers.toSQLUp(options),
      odbStoragePackage.toSQLUp(options),
    ].join('\n')
  },
  toSQLDown(options: { schema?: string } = {}): string {
    return [
      odbStoragePackage.toSQLDown(options),
      storageTransfers.toSQLDown(options),
      storageRefs.toSQLDown(options),
      storageFiles.toSQLDown(options),
      storageUsage.toSQLDown(options),
      storageS3Endpoints.toSQLDown(options),
    ].join('\n')
  },
  types: storageTypes,
  maxFileBytes: MAX_FILE_BYTES,
  configureS3(
    name: PlsqlRenderable,
    endpoint: PlsqlRenderable,
    region: PlsqlRenderable,
    bucket: PlsqlRenderable,
    accessKey: PlsqlRenderable,
    secretKey: PlsqlRenderable,
    prefix: PlsqlRenderable,
  ) {
    return odbStoragePackage.configureS3(
      name,
      endpoint,
      region,
      bucket,
      accessKey,
      secretKey,
      prefix,
    )
  },
  useS3(name: PlsqlRenderable) {
    return odbStoragePackage.useS3(name)
  },
  list(
    ownerId: PlsqlRenderable,
    after: PlsqlRenderable,
    limit: PlsqlRenderable,
    items: PlsqlRenderable,
  ) {
    return odbStoragePackage.list(ownerId, after, limit, items)
  },
  write(
    ownerId: PlsqlRenderable,
    fileName: PlsqlRenderable,
    mimeType: PlsqlRenderable,
    content: PlsqlRenderable,
    meta: PlsqlRenderable,
    id: PlsqlRenderable,
  ) {
    return odbStoragePackage.write(ownerId, fileName, mimeType, content, meta, id)
  },
  read(
    ownerId: PlsqlRenderable,
    id: PlsqlRenderable,
    fileName: PlsqlRenderable,
    mimeType: PlsqlRenderable,
    fileSize: PlsqlRenderable,
    content: PlsqlRenderable,
    meta: PlsqlRenderable,
  ) {
    return odbStoragePackage.read(ownerId, id, fileName, mimeType, fileSize, content, meta)
  },
  remove(ownerId: PlsqlRenderable, id: PlsqlRenderable) {
    return odbStoragePackage.remove(ownerId, id)
  },
  retry(ownerId: PlsqlRenderable, transferId: PlsqlRenderable) {
    return odbStoragePackage.retry(ownerId, transferId)
  },
  confirmWriterQuiesced(
    transferId: PlsqlRenderable,
    writerToken: PlsqlRenderable,
    reason: PlsqlRenderable,
  ) {
    return odbStoragePackage.confirmWriterQuiesced(transferId, writerToken, reason)
  },
  reconcile(ownerId: PlsqlRenderable, transferId: PlsqlRenderable) {
    return odbStoragePackage.reconcile(ownerId, transferId)
  },
  sync() {
    return odbStoragePackage.sync()
  },
  ref: {
    add(
      ownerId: PlsqlRenderable,
      id: PlsqlRenderable,
      entityType: PlsqlRenderable,
      entityId: PlsqlRenderable,
      relationship: PlsqlRenderable,
    ) {
      return odbStoragePackage.refAdd(ownerId, id, entityType, entityId, relationship)
    },
    remove(
      ownerId: PlsqlRenderable,
      id: PlsqlRenderable,
      entityType: PlsqlRenderable,
      entityId: PlsqlRenderable,
      relationship: PlsqlRenderable,
    ) {
      return odbStoragePackage.refRemove(ownerId, id, entityType, entityId, relationship)
    },
    list(
      ownerId: PlsqlRenderable,
      id: PlsqlRenderable,
      after: PlsqlRenderable,
      limit: PlsqlRenderable,
      items: PlsqlRenderable,
    ) {
      return odbStoragePackage.refList(ownerId, id, after, limit, items)
    },
  },
}
