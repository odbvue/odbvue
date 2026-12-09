import { odbTable } from '../../schema/table.js'
import { MAX_FILE_BYTES } from './constants.js'

export const storageS3Endpoints = odbTable('odb_storage_s3_endpoints', (table) => ({
  id: table.guid().primaryKey().defaultSysGuid(),
  endpointName: table.string('name', 64).notNull(),
  endpoint: table.string(2048).notNull(),
  region: table.string(128).notNull(),
  bucket: table.string(63).notNull(),
  prefix: table.string(256),
  accessKey: table.clob().notNull(),
  secretKey: table.clob().notNull(),
  createdAt: table.timestamp().notNull().defaultUtcTimestamp(),
}))
  .unique('odb_storage_s3_uq_name', (columns) => [columns.endpointName])
  .check('odb_storage_s3_chk_name', "REGEXP_LIKE(name, '^[a-z0-9][a-z0-9._-]{0,63}$', 'c')")

export const storageFiles = odbTable('odb_storage_files', (table) => ({
  id: table.guid().primaryKey().defaultSysGuid(),
  ownerId: table.string(32).notNull(),
  fileName: table.string(255).notNull(),
  mimeType: table.string(200).notNull(),
  fileSize: table.number().precision(19).notNull(),
  content: table.column('content', 'blob'),
  backend: table.string(3).notNull().default('DB'),
  status: table.string(10).notNull().default('ACTIVE'),
  s3EndpointId: table.guid(),
  objectKey: table.string(1024),
  checksumSha256: table.string(64),
  hotUntil: table.timestamp(),
  retainUntil: table.timestamp(),
  lastAccessedAt: table.timestamp(),
  migratedAt: table.timestamp(),
  meta: table.json().default({}).notNull(),
  createdAt: table.timestamp().notNull().defaultUtcTimestamp(),
}))
  .check('odb_storage_files_chk_size', `file_size BETWEEN 0 AND ${MAX_FILE_BYTES}`)
  .check('odb_storage_files_chk_backend', "backend IN ('DB', 'S3')")
  .check('odb_storage_files_chk_status', "status IN ('ACTIVE', 'MIGRATING', 'ERROR', 'DELETING')")
  .check(
    'odb_storage_files_chk_location',
    "(backend = 'DB' AND (object_key IS NULL OR status IN ('MIGRATING', 'ERROR', 'DELETING'))) OR (backend = 'S3' AND object_key IS NOT NULL)",
  )
  .check(
    'odb_storage_files_chk_s3',
    '(s3_endpoint_id IS NULL AND object_key IS NULL) OR (s3_endpoint_id IS NOT NULL AND object_key IS NOT NULL)',
  )
  .foreignKey(
    'odb_storage_files_fk_s3',
    (columns) => [columns.s3EndpointId],
    storageS3Endpoints,
    (columns) => [columns.id],
  )
  .index('odb_storage_files_ix_s3', (columns) => [columns.s3EndpointId])
  .index('odb_storage_files_ix_owner', (columns) => [columns.ownerId, columns.id])

export const storageUsage = odbTable('odb_storage_usage', (table) => ({
  id: table.string(32).primaryKey(),
  backend: table.string(3).notNull(),
  s3EndpointId: table.guid(),
  fileCount: table.number().precision(19).notNull().default(0),
  totalBytes: table.number().precision(38).notNull().default(0),
}))
  .check(
    'odb_storage_usage_chk_location',
    "(backend = 'DB' AND id = 'DB' AND s3_endpoint_id IS NULL) OR (backend = 'S3' AND s3_endpoint_id IS NOT NULL AND id = s3_endpoint_id)",
  )
  .check('odb_storage_usage_chk_totals', 'file_count >= 0 AND total_bytes >= 0')
  .foreignKey(
    'odb_storage_usage_fk_s3',
    (columns) => [columns.s3EndpointId],
    storageS3Endpoints,
    (columns) => [columns.id],
  )

export const storageRefs = odbTable('odb_storage_refs', (table) => ({
  idStorage: table.guid().primaryKey(),
  entityType: table.string(64).primaryKey(),
  entityId: table.string(256).primaryKey(),
  relationship: table.string(64).primaryKey(),
  createdAt: table.timestamp().notNull().defaultUtcTimestamp(),
}))
  .foreignKey(
    'odb_storage_refs_fk_storage',
    (columns) => [columns.idStorage],
    storageFiles,
    (columns) => [columns.id],
  )
  .index('odb_storage_refs_ix_entity', (columns) => [
    columns.entityType,
    columns.entityId,
    columns.relationship,
    columns.idStorage,
  ])

export const storageTransfers = odbTable('odb_storage_transfers', (table) => ({
  id: table.guid().primaryKey().defaultSysGuid(),
  storageId: table.guid().notNull(),
  sourceBackend: table.string(3).notNull(),
  targetBackend: table.string(3).notNull(),
  operation: table.string(6).notNull().default('MOVE'),
  s3EndpointId: table.guid(),
  objectKey: table.string(1024),
  status: table.string(10).notNull().default('PENDING'),
  attempts: table.number().precision(10).notNull().default(0),
  nextAttemptAt: table.timestamp(),
  startedAt: table.timestamp(),
  claimToken: table.guid(),
  leaseUntil: table.timestamp(),
  writerToken: table.guid(),
  writerSessionId: table.string(64),
  writerInstance: table.string(64),
  writerStartedAt: table.timestamp(),
  writerQuiescedAt: table.timestamp(),
  writerQuiescedBy: table.string(128),
  writerQuiescedToken: table.guid(),
  writerQuiescedReason: table.string(2000),
  completedAt: table.timestamp(),
  error: table.string(2000),
  createdAt: table.timestamp().notNull().defaultUtcTimestamp(),
}))
  .check('odb_storage_transfers_chk_source', "source_backend IN ('DB', 'S3')")
  .check('odb_storage_transfers_chk_target', "target_backend IN ('DB', 'S3')")
  .check('odb_storage_transfers_chk_operation', "operation IN ('MOVE', 'DELETE')")
  .check(
    'odb_storage_transfers_chk_status',
    "status IN ('PENDING', 'PROCESSING', 'COMPLETE', 'FAILED', 'UNCERTAIN', 'CANCELLED')",
  )
  .check('odb_storage_transfers_chk_attempts', 'attempts >= 0')
  .check(
    'odb_storage_transfers_chk_quiesced',
    '(writer_quiesced_at IS NULL AND writer_quiesced_by IS NULL AND writer_quiesced_token IS NULL AND writer_quiesced_reason IS NULL) OR (writer_quiesced_at IS NOT NULL AND writer_quiesced_by IS NOT NULL AND writer_quiesced_token IS NOT NULL AND writer_quiesced_reason IS NOT NULL AND writer_token IS NOT NULL AND writer_quiesced_token = writer_token)',
  )
  .check(
    'odb_storage_transfers_chk_s3',
    "(s3_endpoint_id IS NULL AND object_key IS NULL AND operation = 'MOVE') OR (s3_endpoint_id IS NOT NULL AND object_key IS NOT NULL)",
  )
  .foreignKey(
    'odb_storage_transfers_fk_s3',
    (columns) => [columns.s3EndpointId],
    storageS3Endpoints,
    (columns) => [columns.id],
  )
  .index('odb_storage_transfers_ix_s3', (columns) => [columns.s3EndpointId])
  .index('odb_storage_transfers_ix_queue', (columns) => [
    columns.status,
    columns.nextAttemptAt,
    columns.createdAt,
  ])
  .index('odb_storage_transfers_ix_storage', (columns) => [columns.storageId, columns.id])
