import { cond, odbLiteral, plsqlExpr, PlsqlExpression } from '../../schema/attribute.js'
import { odbPackage, odbType, PlsqlException } from '../../schema/package.js'
import { odbQuery } from '../../query/index.js'
import { odbDbmsCrypto, odbDbmsLob, odbDbmsUtility, odbOracle } from '../../oracle/index.js'
import { odbSettings } from '../settings/settings.js'
import { settingsStore } from '../settings/tables.js'
import { settingsEncryption } from '../settings/encryption.js'
import { MAX_FILE_BYTES, PACKAGE_NAME } from './constants.js'
import { storageFiles, storageRefs, storageS3Endpoints, storageTransfers } from './tables.js'
import { storageTypes } from './types.js'
import { defineStorageS3 } from './s3.js'

export const odbStoragePackage = odbPackage(PACKAGE_NAME, (pkg) => {
  const s3 = defineStorageS3(pkg)
  const { encrypt, decrypt } = settingsEncryption(pkg, 'odb-storage-s3')

  const setting = pkg.privateFunc('setting_value', odbSettings.types.value, (fn) => {
    const { id } = fn.parameters({ in: { id: odbSettings.types.id } })
    fn.body((body) => {
      const { value, meta } = body.variables({
        value: odbSettings.types.value,
        meta: odbSettings.types.meta,
      })
      body.call(odbSettings.read(id, value, meta))
      body.return(value)
    })
  })

  const s3Enabled = pkg.privateFunc('s3_enabled', odbType.boolean(), (fn) => {
    fn.body((body) => {
      const value = body.variables({ value: odbSettings.types.value }).value
      body.set(value, setting.invoke(odbLiteral('S3_ENABLED')))
      body.ifThen(
        cond.or([cond.isNull(value), cond.and([cond.ne(value, 'Y'), cond.ne(value, 'N')])]),
        (then) => then.invalid('STORAGE_S3_CONFIG_INVALID'),
      )
      body.return(cond.eq(value, 'Y'))
    })
  })

  const validateS3Config = pkg.privateProc('validate_s3_config', (proc) => {
    const { endpoint, region, bucket, accessKey, secretKey, prefix } = proc.parameters({
      in: {
        endpoint: odbType.string(2048),
        region: odbType.string(128),
        bucket: odbType.string(63),
        accessKey: odbType.string(128),
        secretKey: odbType.string(256),
        prefix: odbType.string(256),
      },
    })
    proc.body((body) => {
      const { endpointPort, port } = body.variables({
        endpointPort: odbType.string(8),
        port: odbType.number(),
      })
      body.ifThen(
        cond.or([
          cond.isNull(endpoint),
          cond.not(
            cond.regexpLike(endpoint, '^https?://[A-Za-z0-9][A-Za-z0-9.-]*(:[0-9]{1,5})?$', 'i'),
          ),
          cond.isNull(region),
          cond.not(cond.regexpLike(region, '^[a-z0-9][a-z0-9-]*$', 'c')),
          cond.isNull(bucket),
          cond.lt(odbOracle.length(bucket), 3),
          cond.gt(odbOracle.length(bucket), 63),
          cond.not(cond.regexpLike(bucket, '^[a-z0-9][a-z0-9.-]*[a-z0-9]$', 'c')),
          cond.isNull(accessKey),
          cond.not(cond.regexpLike(accessKey, '^[A-Za-z0-9._/-]{1,128}$', 'c')),
          cond.isNull(secretKey),
          cond.not(cond.regexpLike(secretKey, '^[!-~]{1,256}$', 'c')),
          cond.and([
            cond.isNotNull(prefix),
            cond.or([
              cond.not(cond.regexpLike(prefix, '^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$', 'c')),
              cond.gt(odbOracle.instr(prefix, odbLiteral('..')), 0),
            ]),
          ]),
        ]),
        (then) => then.invalid('STORAGE_S3_CONFIG_INVALID'),
      )
      body.set(endpointPort, odbOracle.regexpSubstr(endpoint, odbLiteral(':[0-9]+$')))
      body.ifThen(cond.isNotNull(endpointPort), (then) => {
        then.set(port, odbOracle.toNumber(odbOracle.substr(endpointPort, 2)))
        then.ifThen(cond.or([cond.lt(port, 1), cond.gt(port, 65535)]), (invalid) =>
          invalid.invalid('STORAGE_S3_CONFIG_INVALID'),
        )
      })
    })
  })

  const loadS3Config = pkg.privateProc('load_s3_config', (proc) => {
    const { id, endpoint, region, bucket, accessKey, secretKey, prefix } = proc.parameters({
      in: { id: storageS3Endpoints.id },
      out: {
        endpoint: storageS3Endpoints.endpoint,
        region: storageS3Endpoints.region,
        bucket: storageS3Endpoints.bucket,
        accessKey: odbType.string(128),
        secretKey: odbType.string(256),
        prefix: storageS3Endpoints.prefix,
      },
    })
    proc.body((body) => {
      const { encryptedAccessKey, encryptedSecretKey } = body.variables({
        encryptedAccessKey: storageS3Endpoints.accessKey,
        encryptedSecretKey: storageS3Endpoints.secretKey,
      })
      body.query(
        odbQuery()
          .selectFrom(storageS3Endpoints)
          .select([
            storageS3Endpoints.endpoint,
            storageS3Endpoints.region,
            storageS3Endpoints.bucket,
            storageS3Endpoints.prefix,
            storageS3Endpoints.accessKey,
            storageS3Endpoints.secretKey,
          ])
          .into(endpoint, region, bucket, prefix, encryptedAccessKey, encryptedSecretKey)
          .where(cond.eq(storageS3Endpoints.id, id)),
      )
      body.set(accessKey, decrypt.invoke(plsqlExpr.concat(id, ':access-key'), encryptedAccessKey))
      body.set(secretKey, decrypt.invoke(plsqlExpr.concat(id, ':secret-key'), encryptedSecretKey))
      body.call(validateS3Config.invoke(endpoint, region, bucket, accessKey, secretKey, prefix))
      body.when('NO_DATA_FOUND', (missing) => missing.invalid('STORAGE_S3_CONFIG_INVALID'))
    })
  })

  const configureS3 = pkg.proc(
    'configure_s3',
    {
      in: {
        name: storageS3Endpoints.endpointName,
        endpoint: storageS3Endpoints.endpoint,
        region: storageS3Endpoints.region,
        bucket: storageS3Endpoints.bucket,
        accessKey: odbType.string(128),
        secretKey: odbType.string(256),
        prefix: storageS3Endpoints.prefix,
      },
    },
    ({ params, body }) => {
      const {
        id,
        endpoint,
        region,
        bucket,
        prefix,
        accessKey,
        existingEndpoint,
        existingRegion,
        existingBucket,
        existingPrefix,
        encryptedAccessKey,
        encryptedSecretKey,
        settingId,
        isNew,
      } = body.variables({
        id: storageS3Endpoints.id,
        endpoint: storageS3Endpoints.endpoint,
        region: storageS3Endpoints.region,
        bucket: storageS3Endpoints.bucket,
        prefix: storageS3Endpoints.prefix,
        accessKey: odbType.string(128),
        existingEndpoint: storageS3Endpoints.endpoint,
        existingRegion: storageS3Endpoints.region,
        existingBucket: storageS3Endpoints.bucket,
        existingPrefix: storageS3Endpoints.prefix,
        encryptedAccessKey: storageS3Endpoints.accessKey,
        encryptedSecretKey: storageS3Endpoints.secretKey,
        settingId: settingsStore.id,
        isNew: odbType.boolean(),
      })
      body.savepoint('storage_configure')
      body.ifThen(
        cond.or([
          cond.isNull(params.name),
          cond.not(cond.regexpLike(params.name, '^[a-z0-9][a-z0-9._-]{0,63}$', 'c')),
        ]),
        (invalid) => invalid.invalid('STORAGE_S3_NAME_INVALID'),
      )
      body.set(endpoint, odbOracle.lower(odbOracle.trim(params.endpoint)))
      body.set(region, odbOracle.lower(odbOracle.trim(params.region)))
      body.set(bucket, odbOracle.lower(odbOracle.trim(params.bucket)))
      body.set(prefix, odbOracle.trim(params.prefix))
      body.set(accessKey, odbOracle.trim(params.accessKey))
      body.call(
        validateS3Config.invoke(endpoint, region, bucket, accessKey, params.secretKey, prefix),
      )
      body.set(prefix, odbOracle.rtrim(prefix, odbLiteral('/')))
      // Serialize provisioning so concurrent setup calls reuse the same location record.
      body.query(
        odbQuery()
          .selectFrom(settingsStore)
          .select(settingsStore.id)
          .into(settingId)
          .where(cond.eq(settingsStore.id, 'S3_ENDPOINT_ID'))
          .forUpdate(),
      )
      body.set(isNew, false)
      body.block((existing) => {
        existing.query(
          odbQuery()
            .selectFrom(storageS3Endpoints)
            .select([
              storageS3Endpoints.id,
              storageS3Endpoints.endpoint,
              storageS3Endpoints.region,
              storageS3Endpoints.bucket,
              storageS3Endpoints.prefix,
            ])
            .into(id, existingEndpoint, existingRegion, existingBucket, existingPrefix)
            .where(cond.eq(storageS3Endpoints.endpointName, params.name))
            .forUpdate(),
        )
        existing.ifThen(
          cond.or([
            cond.ne(existingEndpoint, endpoint),
            cond.ne(existingRegion, region),
            cond.ne(existingBucket, bucket),
            cond.ne(existingPrefix, prefix),
            cond.and([cond.isNull(existingPrefix), cond.isNotNull(prefix)]),
            cond.and([cond.isNotNull(existingPrefix), cond.isNull(prefix)]),
          ]),
          (changed) => changed.conflict('STORAGE_S3_ENDPOINT_IMMUTABLE'),
        )
        existing.when('NO_DATA_FOUND', (missing) => {
          missing.set(isNew, true)
          missing.set(id, odbOracle.lower(odbOracle.rawToHex(odbOracle.sysGuid())))
        })
      })
      body.set(encryptedAccessKey, encrypt.invoke(plsqlExpr.concat(id, ':access-key'), accessKey))
      body.set(
        encryptedSecretKey,
        encrypt.invoke(plsqlExpr.concat(id, ':secret-key'), params.secretKey),
      )
      body.ifThen(
        cond.eq(isNew, true),
        (insert) =>
          insert.insertInto(storageS3Endpoints, {
            id,
            endpointName: params.name,
            endpoint,
            region,
            bucket,
            prefix,
            accessKey: encryptedAccessKey,
            secretKey: encryptedSecretKey,
          }),
        (rotate) =>
          rotate.query(
            odbQuery()
              .updateTable(storageS3Endpoints)
              .set({ accessKey: encryptedAccessKey, secretKey: encryptedSecretKey })
              .where(cond.eq(storageS3Endpoints.id, id)),
          ),
      )
      body.when('NO_DATA_FOUND', (missing) => {
        missing.rollback('storage_configure')
        missing.invalid('STORAGE_S3_CONFIG_INVALID')
      })
      body.whenOthers((failed) => {
        failed.rollback('storage_configure')
        failed.raise()
      })
    },
  )

  const useS3 = pkg.proc(
    'use_s3',
    { in: { name: storageS3Endpoints.endpointName } },
    ({ params: { name }, body }) => {
      const { id } = body.variables({ id: storageS3Endpoints.id })
      body.query(
        odbQuery()
          .selectFrom(storageS3Endpoints)
          .select(storageS3Endpoints.id)
          .into(id)
          .where(cond.eq(storageS3Endpoints.endpointName, name)),
      )
      body.call(
        odbSettings.write(
          odbLiteral('S3_ENDPOINT_ID'),
          id,
          odbLiteral(
            JSON.stringify({
              label: 'Default S3 endpoint ID (configured by ov ss)',
              type: 'string',
              readonly: 'Y',
            }),
          ),
        ),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.invalid('STORAGE_S3_NAME_NOT_FOUND'))
    },
  )

  const list = pkg.proc(
    'list',
    {
      in: { ownerId: storageTypes.ownerId, after: odbType.json(), limit: odbType.integer() },
      out: { items: odbType.resultset() },
    },
    ({ params: { ownerId, after, limit, items }, body }) => {
      body.ifThen(cond.isNull(ownerId), (then) => then.invalid('STORAGE_OWNER_REQUIRED'))
      body.openFor(
        items,
        odbQuery()
          .selectFrom(storageFiles)
          .select([
            storageFiles.id,
            storageFiles.fileName,
            storageFiles.mimeType,
            storageFiles.fileSize,
            storageFiles.backend,
            storageFiles.meta,
            storageFiles.createdAt,
          ])
          .where(
            cond.and([
              cond.eq(storageFiles.ownerId, ownerId),
              cond.ne(storageFiles.status, 'DELETING'),
            ]),
          )
          .orderBy(storageFiles.id)
          .paginate({ cursor: after, limit }),
      )
    },
  )

  const write = pkg.proc(
    'write',
    {
      in: {
        ownerId: storageTypes.ownerId,
        fileName: storageTypes.fileName,
        mimeType: storageTypes.mimeType,
        content: storageTypes.content,
        meta: storageTypes.meta,
      },
      out: { id: storageTypes.id },
    },
    ({ params: { ownerId, fileName, mimeType, content, meta, id }, body }) => {
      const { fileSize, checksumSha256, hotDaysText, hotDays, hotUntil } = body.variables({
        fileSize: storageTypes.fileSize,
        checksumSha256: storageFiles.checksumSha256,
        hotDaysText: odbSettings.types.value,
        hotDays: odbType.number(),
        hotUntil: storageFiles.hotUntil,
      })
      body.ifThen(cond.isNull(ownerId), (then) => then.invalid('STORAGE_OWNER_REQUIRED'))
      body.ifThen(
        cond.or([
          cond.isNull(odbOracle.trim(fileName)),
          cond.gt(odbOracle.length(fileName), 255),
          cond.gt(odbOracle.instr(fileName, odbOracle.chr(92)), 0),
          cond.regexpLike(fileName, '[[:cntrl:]/]'),
        ]),
        (then) => then.invalid('STORAGE_FILENAME_INVALID'),
      )
      body.ifThen(cond.isNull(content), (then) => then.invalid('STORAGE_CONTENT_REQUIRED'))
      body.ifThen(
        cond.and([
          cond.isNotNull(mimeType),
          cond.or([
            cond.gt(odbOracle.length(mimeType), 200),
            cond.not(cond.regexpLike(mimeType, '^[a-zA-Z0-9!#$&^_.+-]+/[a-zA-Z0-9!#$&^_.+-]+$')),
          ]),
        ]),
        (then) => then.invalid('STORAGE_MIME_TYPE_INVALID'),
      )
      body.ifThen(cond.isNotNull(meta), (then) => {
        then.ifThen(cond.not(cond.isJson(meta)), (invalid) =>
          invalid.invalid('STORAGE_META_INVALID'),
        )
      })
      body.set(fileSize, plsqlExpr.cast<'NUMBER'>(odbDbmsLob.getLength(content)))
      body.ifThen(cond.gt(fileSize, MAX_FILE_BYTES), (then) =>
        then.invalid('STORAGE_FILE_TOO_LARGE'),
      )
      body.set(hotDaysText, setting.invoke(odbLiteral('S3_DEFAULT_HOT_DAYS')))
      body.ifThen(
        cond.or([cond.isNull(hotDaysText), cond.not(cond.regexpLike(hotDaysText, '^[0-9]{1,5}$'))]),
        (then) => then.invalid('STORAGE_POLICY_INVALID'),
      )
      body.set(hotDays, odbOracle.toNumber(hotDaysText))
      body.ifThen(cond.or([cond.lt(hotDays, 0), cond.gt(hotDays, 36500)]), (then) =>
        then.invalid('STORAGE_POLICY_INVALID'),
      )
      body.set(hotUntil, odbOracle.plus(odbOracle.utcNow(), odbOracle.interval.days(hotDays)))
      body.set(
        checksumSha256,
        odbOracle.lower(odbOracle.rawToHex(odbDbmsCrypto.hash(content, odbDbmsCrypto.HASH_SH256))),
      )
      body.set(id, odbOracle.lower(odbOracle.rawToHex(odbOracle.sysGuid())))
      body.savepoint('storage_write')
      body.insertInto(storageFiles, {
        id,
        ownerId,
        fileName: odbOracle.trim(fileName),
        mimeType: odbOracle.nvl(mimeType, odbLiteral('application/octet-stream')),
        fileSize,
        content,
        checksumSha256,
        hotUntil,
        meta: odbOracle.nvl(meta, odbLiteral('{}')),
      })
      body.insertInto(storageTransfers, {
        storageId: id,
        sourceBackend: 'DB',
        targetBackend: 'S3',
        status: 'PENDING',
        nextAttemptAt: hotUntil,
      })
      body.whenOthers((failed) => {
        failed.rollback('storage_write')
        failed.raise()
      })
    },
  )

  const read = pkg.proc(
    'read',
    {
      in: { ownerId: storageTypes.ownerId, id: storageTypes.id },
      out: {
        fileName: storageTypes.fileName,
        mimeType: storageTypes.mimeType,
        fileSize: storageTypes.fileSize,
        content: storageTypes.content,
        meta: storageTypes.meta,
      },
    },
    ({ params: { ownerId, id, fileName, mimeType, fileSize, content, meta }, body }) => {
      const {
        backend,
        status,
        s3EndpointId,
        objectKey,
        checksumSha256,
        storedContent,
        endpoint,
        region,
        bucket,
        accessKey,
        secretKey,
        prefix,
      } = body.variables({
        backend: storageFiles.backend,
        status: storageFiles.status,
        s3EndpointId: storageFiles.s3EndpointId,
        objectKey: storageFiles.objectKey,
        checksumSha256: storageFiles.checksumSha256,
        storedContent: odbType.blob(),
        endpoint: odbType.string(2048),
        region: odbType.string(128),
        bucket: odbType.string(63),
        accessKey: odbType.string(128),
        secretKey: odbType.string(256),
        prefix: odbType.string(256),
      })
      body.query(
        odbQuery()
          .selectFrom(storageFiles)
          .select([
            storageFiles.fileName,
            storageFiles.mimeType,
            storageFiles.fileSize,
            storageFiles.backend,
            storageFiles.status,
            storageFiles.s3EndpointId,
            storageFiles.objectKey,
            storageFiles.checksumSha256,
            storageFiles.content,
            storageFiles.meta,
          ])
          .into(
            fileName,
            mimeType,
            fileSize,
            backend,
            status,
            s3EndpointId,
            objectKey,
            checksumSha256,
            storedContent,
            meta,
          )
          .where(cond.and([cond.eq(storageFiles.id, id), cond.eq(storageFiles.ownerId, ownerId)])),
      )
      body.ifThen(cond.eq(status, 'DELETING'), (pending) =>
        pending.conflict('STORAGE_FILE_DELETE_PENDING'),
      )
      body.ifThen(
        cond.eq(backend, 'S3'),
        (remote) => {
          remote.ifThen(cond.eq(s3Enabled.invoke(), false), (disabled) =>
            disabled.raiseApplicationError(-20002, odbLiteral('STORAGE_S3_DISABLED')),
          )
          remote.call(
            loadS3Config.invoke(
              s3EndpointId,
              endpoint,
              region,
              bucket,
              accessKey,
              secretKey,
              prefix,
            ),
          )
          remote.call(
            s3.request.invoke(
              endpoint,
              region,
              bucket,
              accessKey,
              secretKey,
              objectKey,
              odbLiteral('GET'),
              odbOracle.null(),
              content,
            ),
          )
          remote.ifThen(
            cond.or([
              cond.ne(odbDbmsLob.getLength(content), fileSize),
              cond.ne(
                odbOracle.lower(
                  odbOracle.rawToHex(odbDbmsCrypto.hash(content, odbDbmsCrypto.HASH_SH256)),
                ),
                checksumSha256,
              ),
            ]),
            (mismatch) =>
              mismatch.raiseApplicationError(-20003, odbLiteral('STORAGE_OBJECT_INTEGRITY_FAILED')),
          )
        },
        (local) => {
          local.ifThen(cond.isNull(storedContent), (then) =>
            then.raise(new PlsqlException('STORAGE_ERROR')),
          )
          local.set(content, storedContent)
        },
      )
      body.when('NO_DATA_FOUND', (handler) => handler.notFound('STORAGE_FILE_NOT_FOUND'))
    },
  )

  const sync = pkg
    .proc('sync', {}, ({ body }) => {
      const {
        endpoint,
        region,
        bucket,
        accessKey,
        secretKey,
        prefix,
        batchSizeText,
        batchSize,
        storageId,
        s3EndpointId,
        fileS3EndpointId,
        sourceBackend,
        operation,
        fileSize,
        fileContent,
        objectKey,
        transferObjectKey,
        status,
        checksumSha256,
        verifiedContent,
        error,
        errorCode,
      } = body.variables({
        endpoint: odbType.string(2048),
        region: odbType.string(128),
        bucket: odbType.string(63),
        accessKey: odbType.string(128),
        secretKey: odbType.string(256),
        prefix: odbType.string(256),
        batchSizeText: odbSettings.types.value,
        batchSize: odbType.number(),
        storageId: storageTransfers.storageId,
        s3EndpointId: storageTransfers.s3EndpointId,
        fileS3EndpointId: storageFiles.s3EndpointId,
        operation: storageTransfers.operation,
        sourceBackend: storageFiles.backend,
        fileSize: storageFiles.fileSize,
        fileContent: odbType.blob(),
        objectKey: storageFiles.objectKey,
        transferObjectKey: storageTransfers.objectKey,
        status: storageFiles.status,
        checksumSha256: storageFiles.checksumSha256,
        verifiedContent: odbType.blob(),
        error: odbType.string(2000),
        errorCode: odbType.number(),
      })
      body.ifThen(cond.eq(s3Enabled.invoke(), false), (disabled) => disabled.return())
      body.set(batchSizeText, setting.invoke(odbLiteral('S3_SYNC_BATCH_SIZE')))
      body.ifThen(
        cond.or([
          cond.isNull(batchSizeText),
          cond.not(cond.regexpLike(batchSizeText, '^[0-9]{1,3}$')),
        ]),
        (invalid) => invalid.invalid('STORAGE_POLICY_INVALID'),
      )
      body.set(batchSize, odbOracle.toNumber(batchSizeText))
      body.ifThen(cond.or([cond.lt(batchSize, 1), cond.gt(batchSize, 100)]), (invalid) =>
        invalid.invalid('STORAGE_POLICY_INVALID'),
      )
      const queuedTransfers = (assigned: boolean) =>
        odbQuery()
          .selectFrom(storageTransfers)
          .select([
            storageTransfers.storageId,
            storageTransfers.id,
            storageTransfers.operation,
            storageTransfers.s3EndpointId,
            storageTransfers.objectKey,
          ])
          .where(
            cond.and([
              assigned
                ? cond.isNotNull(storageTransfers.s3EndpointId)
                : cond.isNull(storageTransfers.s3EndpointId),
              cond.or([
                cond.eq(storageTransfers.status, 'PENDING'),
                cond.eq(storageTransfers.status, 'FAILED'),
              ]),
              cond.or([
                cond.isNull(storageTransfers.nextAttemptAt),
                cond.lte(storageTransfers.nextAttemptAt, odbOracle.utcNow()),
              ]),
              cond.lte(new PlsqlExpression('NUMBER', 'ROWNUM'), batchSize),
            ]),
          )
          .orderBy(storageTransfers.createdAt)
          .orderBy(storageTransfers.id)
          .forUpdate({ skipLocked: true })
      body.forQuery('unassigned', queuedTransfers(false), (transfer, assign) => {
        assign.savepoint('storage_assignment')
        assign.block((location) => {
          location.set(s3EndpointId, setting.invoke(odbLiteral('S3_ENDPOINT_ID')))
          location.block((config) => {
            config.query(
              odbQuery()
                .selectFrom(storageS3Endpoints)
                .select(storageS3Endpoints.prefix)
                .into(prefix)
                .where(cond.eq(storageS3Endpoints.id, s3EndpointId)),
            )
            config.when('NO_DATA_FOUND', (missing) => missing.invalid('STORAGE_S3_CONFIG_INVALID'))
          })
          location.set(
            objectKey,
            odbOracle.caseWhen(
              cond.isNull(prefix),
              odbOracle.lower(transfer.column('storage_id')),
              plsqlExpr.concat(
                prefix,
                odbLiteral('/'),
                odbOracle.lower(transfer.column('storage_id')),
              ),
              'VARCHAR2',
            ),
          )
          location.query(
            odbQuery()
              .updateTable(storageTransfers)
              .set({ s3EndpointId, objectKey })
              .where(cond.eq(storageTransfers.id, transfer.column('id'))),
          )
          location.whenOthers((failed) => {
            failed.rollback('storage_assignment')
            failed.set(
              error,
              odbOracle.substr(
                plsqlExpr.concat(
                  odbOracle.sqlerrm(),
                  odbOracle.chr(10),
                  odbDbmsUtility.formatErrorBacktrace(),
                ),
                1,
                2000,
              ),
            )
            failed.query(
              odbQuery()
                .updateTable(storageTransfers)
                .set({
                  status: 'FAILED',
                  attempts: plsqlExpr.add(storageTransfers.attempts, 1),
                  startedAt: odbOracle.utcNow(),
                  nextAttemptAt: odbOracle.plus(
                    odbOracle.utcNow(),
                    odbOracle.interval.seconds(300),
                  ),
                  error,
                })
                .where(cond.eq(storageTransfers.id, transfer.column('id'))),
            )
          })
        })
      })
      // Remote side effects survive rollback. Commit the destination before any request.
      body.commit()
      body.forQuery('transfer', queuedTransfers(true), (transfer, loop) => {
        const transferId = transfer.column('id')
        loop.savepoint('storage_transfer')
        loop.set(storageId, transfer.column('storage_id'))
        loop.set(operation, transfer.column('operation'))
        loop.set(s3EndpointId, transfer.column('s3_endpoint_id'))
        loop.set(transferObjectKey, transfer.column('object_key'))
        loop.block((work) => {
          work.query(
            odbQuery()
              .updateTable(storageTransfers)
              .set({ status: 'PROCESSING', startedAt: odbOracle.utcNow(), error: null })
              .where(cond.eq(storageTransfers.id, transferId)),
          )
          work.query(
            odbQuery()
              .selectFrom(storageFiles)
              .select([
                storageFiles.backend,
                storageFiles.status,
                storageFiles.fileSize,
                storageFiles.content,
                storageFiles.s3EndpointId,
                storageFiles.objectKey,
                storageFiles.checksumSha256,
              ])
              .into(
                sourceBackend,
                status,
                fileSize,
                fileContent,
                fileS3EndpointId,
                objectKey,
                checksumSha256,
              )
              .where(cond.eq(storageFiles.id, storageId))
              .forUpdate(),
          )
          work.call(
            loadS3Config.invoke(
              s3EndpointId,
              endpoint,
              region,
              bucket,
              accessKey,
              secretKey,
              prefix,
            ),
          )
          work.ifThen(
            cond.eq(operation, 'DELETE'),
            (remove) => {
              remove.ifThen(
                cond.or([
                  cond.ne(sourceBackend, 'S3'),
                  cond.ne(status, 'DELETING'),
                  cond.isNull(objectKey),
                  cond.isNull(fileS3EndpointId),
                  cond.ne(fileS3EndpointId, s3EndpointId),
                  cond.ne(objectKey, transferObjectKey),
                ]),
                (invalid) =>
                  invalid.raiseApplicationError(-20004, odbLiteral('STORAGE_SOURCE_UNAVAILABLE')),
              )
              remove.call(
                s3.request.invoke(
                  endpoint,
                  region,
                  bucket,
                  accessKey,
                  secretKey,
                  transferObjectKey,
                  odbLiteral('DELETE'),
                  odbOracle.null(),
                  verifiedContent,
                ),
              )
              remove.query(
                odbQuery().deleteFrom(storageFiles).where(cond.eq(storageFiles.id, storageId)),
              )
              remove.ifThen(cond.eq(new PlsqlExpression('NUMBER', 'SQL%ROWCOUNT'), 0), (missing) =>
                missing.raiseApplicationError(-20004, odbLiteral('STORAGE_FILE_NOT_FOUND')),
              )
              remove.query(
                odbQuery()
                  .updateTable(storageTransfers)
                  .set({
                    status: 'COMPLETE',
                    attempts: plsqlExpr.add(storageTransfers.attempts, 1),
                    completedAt: odbOracle.utcNow(),
                    nextAttemptAt: null,
                    error: null,
                  })
                  .where(cond.eq(storageTransfers.id, transferId)),
              )
            },
            (move) => {
              move.ifThen(
                cond.or([
                  cond.ne(sourceBackend, 'DB'),
                  cond.isNull(fileContent),
                  cond.and([
                    cond.isNotNull(fileS3EndpointId),
                    cond.ne(fileS3EndpointId, s3EndpointId),
                  ]),
                  cond.and([cond.isNotNull(objectKey), cond.ne(objectKey, transferObjectKey)]),
                ]),
                (invalid) =>
                  invalid.raiseApplicationError(-20004, odbLiteral('STORAGE_SOURCE_UNAVAILABLE')),
              )
              move.set(objectKey, transferObjectKey)
              move.set(
                checksumSha256,
                odbOracle.nvl(
                  checksumSha256,
                  odbOracle.lower(
                    odbOracle.rawToHex(odbDbmsCrypto.hash(fileContent, odbDbmsCrypto.HASH_SH256)),
                  ),
                ),
              )
              move.query(
                odbQuery()
                  .updateTable(storageFiles)
                  .set({ status: 'MIGRATING', s3EndpointId, objectKey, checksumSha256 })
                  .where(cond.eq(storageFiles.id, storageId)),
              )
              move.call(
                s3.request.invoke(
                  endpoint,
                  region,
                  bucket,
                  accessKey,
                  secretKey,
                  objectKey,
                  odbLiteral('PUT'),
                  fileContent,
                  verifiedContent,
                ),
              )
              move.call(
                s3.request.invoke(
                  endpoint,
                  region,
                  bucket,
                  accessKey,
                  secretKey,
                  objectKey,
                  odbLiteral('GET'),
                  odbOracle.null(),
                  verifiedContent,
                ),
              )
              move.ifThen(
                cond.or([
                  cond.ne(odbDbmsLob.getLength(verifiedContent), fileSize),
                  cond.ne(
                    odbOracle.lower(
                      odbOracle.rawToHex(
                        odbDbmsCrypto.hash(verifiedContent, odbDbmsCrypto.HASH_SH256),
                      ),
                    ),
                    checksumSha256,
                  ),
                ]),
                (mismatch) =>
                  mismatch.raiseApplicationError(
                    -20003,
                    odbLiteral('STORAGE_OBJECT_INTEGRITY_FAILED'),
                  ),
              )
              move.call(odbDbmsLob.freeTemporary(verifiedContent))
              move.query(
                odbQuery()
                  .updateTable(storageFiles)
                  .set({
                    backend: 'S3',
                    content: null,
                    s3EndpointId,
                    objectKey,
                    checksumSha256,
                    status: 'ACTIVE',
                    migratedAt: odbOracle.utcNow(),
                  })
                  .where(cond.eq(storageFiles.id, storageId)),
              )
              move.query(
                odbQuery()
                  .updateTable(storageTransfers)
                  .set({
                    status: 'COMPLETE',
                    attempts: plsqlExpr.add(storageTransfers.attempts, 1),
                    completedAt: odbOracle.utcNow(),
                    nextAttemptAt: null,
                    error: null,
                  })
                  .where(cond.eq(storageTransfers.id, transferId)),
              )
            },
          )
          work.whenOthers((failed) => {
            failed.set(errorCode, new PlsqlExpression('NUMBER', 'SQLCODE'))
            failed.rollback('storage_transfer')
            failed.set(
              error,
              odbOracle.substr(
                plsqlExpr.concat(
                  odbOracle.sqlerrm(),
                  odbOracle.chr(10),
                  odbDbmsUtility.formatErrorBacktrace(),
                ),
                1,
                2000,
              ),
            )
            failed.ifThen(
              cond.and([cond.eq(errorCode, 100), cond.eq(operation, 'MOVE')]),
              (cancelled) =>
                cancelled.query(
                  odbQuery()
                    .updateTable(storageTransfers)
                    .set({
                      status: 'CANCELLED',
                      attempts: plsqlExpr.add(storageTransfers.attempts, 1),
                      startedAt: odbOracle.utcNow(),
                      nextAttemptAt: null,
                      error,
                    })
                    .where(cond.eq(storageTransfers.id, transferId)),
                ),
              (retry) => {
                retry.query(
                  odbQuery()
                    .updateTable(storageFiles)
                    .set({
                      status: odbOracle.caseWhen(
                        cond.eq(operation, 'DELETE'),
                        odbLiteral('DELETING'),
                        odbLiteral('ERROR'),
                        'VARCHAR2',
                      ),
                    })
                    .where(cond.eq(storageFiles.id, storageId)),
                )
                retry.query(
                  odbQuery()
                    .updateTable(storageTransfers)
                    .set({
                      status: 'FAILED',
                      attempts: plsqlExpr.add(storageTransfers.attempts, 1),
                      startedAt: odbOracle.utcNow(),
                      nextAttemptAt: odbOracle.plus(
                        odbOracle.utcNow(),
                        odbOracle.interval.seconds(300),
                      ),
                      error,
                    })
                    .where(cond.eq(storageTransfers.id, transferId)),
                )
              },
            )
          })
        })
      })
      body.commit()
      body.whenOthers((failed) => {
        failed.rollback()
        failed.raise()
      })
    })
    .autonomous()

  const remove = pkg.proc(
    'remove',
    { in: { ownerId: storageTypes.ownerId, id: storageTypes.id } },
    ({ params: { ownerId, id }, body }) => {
      const { count, backend, status, s3EndpointId, objectKey } = body.variables({
        count: odbType.integer(),
        backend: storageFiles.backend,
        status: storageFiles.status,
        s3EndpointId: storageFiles.s3EndpointId,
        objectKey: storageFiles.objectKey,
      })
      body.query(
        odbQuery()
          .selectFrom(storageFiles)
          .select([
            storageFiles.backend,
            storageFiles.status,
            storageFiles.s3EndpointId,
            storageFiles.objectKey,
          ])
          .into(backend, status, s3EndpointId, objectKey)
          .where(cond.and([cond.eq(storageFiles.id, id), cond.eq(storageFiles.ownerId, ownerId)]))
          .forUpdate(),
      )
      body.query(
        odbQuery()
          .selectFrom(storageRefs)
          .select(odbOracle.count())
          .into(count)
          .where(cond.eq(storageRefs.idStorage, id)),
      )
      body.ifThen(cond.gt(count, 0), (then) => then.conflict('STORAGE_FILE_REFERENCED'))
      body.ifThen(cond.and([cond.eq(backend, 'S3'), cond.eq(status, 'DELETING')]), (pending) =>
        pending.return(),
      )
      body.savepoint('storage_remove')
      body.ifThen(
        cond.eq(backend, 'S3'),
        (remote) => {
          remote.query(
            odbQuery()
              .updateTable(storageFiles)
              .set({ status: 'DELETING' })
              .where(cond.eq(storageFiles.id, id)),
          )
          remote.insertInto(storageTransfers, {
            storageId: id,
            sourceBackend: 'S3',
            targetBackend: 'S3',
            operation: 'DELETE',
            s3EndpointId,
            objectKey,
          })
        },
        (local) => {
          local.query(
            odbQuery()
              .deleteFrom(storageFiles)
              .where(
                cond.and([cond.eq(storageFiles.id, id), cond.eq(storageFiles.ownerId, ownerId)]),
              ),
          )
        },
      )
      body.when('NO_DATA_FOUND', (handler) => handler.notFound('STORAGE_FILE_NOT_FOUND'))
      body.whenOthers((failed) => {
        failed.rollback('storage_remove')
        failed.raise()
      })
    },
  )

  const refAdd = pkg.proc(
    'ref_add',
    {
      in: {
        ownerId: storageTypes.ownerId,
        id: storageTypes.id,
        entityType: odbType.string(64),
        entityId: odbType.string(256),
        relationship: odbType.string(64),
      },
    },
    ({ params: { ownerId, id, entityType, entityId, relationship }, body }) => {
      const { status } = body.variables({ status: storageFiles.status })
      body.ifThen(cond.isNull(ownerId), (then) => then.invalid('STORAGE_OWNER_REQUIRED'))
      body.ifThen(
        cond.or([
          cond.isNull(entityType),
          cond.not(cond.regexpLike(entityType, '^[a-z][a-z0-9._-]*$', 'c')),
          cond.isNull(entityId),
          cond.gt(odbOracle.length(entityId), 256),
          cond.regexpLike(entityId, '[[:cntrl:]]'),
          cond.isNull(relationship),
          cond.not(cond.regexpLike(relationship, '^[a-z][a-z0-9._-]*$', 'c')),
        ]),
        (then) => then.invalid('STORAGE_REFERENCE_INVALID'),
      )
      body.query(
        odbQuery()
          .selectFrom(storageFiles)
          .select(storageFiles.status)
          .into(status)
          .where(cond.and([cond.eq(storageFiles.id, id), cond.eq(storageFiles.ownerId, ownerId)]))
          .forUpdate(),
      )
      body.ifThen(cond.eq(status, 'DELETING'), (then) =>
        then.conflict('STORAGE_FILE_DELETE_PENDING'),
      )
      body.query(
        odbQuery()
          .mergeInto(storageRefs.as('target'))
          .using({ idStorage: id, entityType, entityId, relationship }, 'source')
          .on((target, source) =>
            cond.and([
              cond.eq(target.idStorage, source.idStorage),
              cond.eq(target.entityType, source.entityType),
              cond.eq(target.entityId, source.entityId),
              cond.eq(target.relationship, source.relationship),
            ]),
          )
          .whenNotMatched({ idStorage: id, entityType, entityId, relationship }),
      )
    },
  )

  const refRemove = pkg.proc(
    'ref_remove',
    {
      in: {
        ownerId: storageTypes.ownerId,
        id: storageTypes.id,
        entityType: odbType.string(64),
        entityId: odbType.string(256),
        relationship: odbType.string(64),
      },
    },
    ({ params: { ownerId, id, entityType, entityId, relationship }, body }) => {
      const { count } = body.variables({ count: odbType.integer() })
      body.query(
        odbQuery()
          .selectFrom(storageFiles)
          .select(odbOracle.count())
          .into(count)
          .where(cond.and([cond.eq(storageFiles.id, id), cond.eq(storageFiles.ownerId, ownerId)])),
      )
      body.ifThen(cond.eq(count, 0), (then) => then.notFound('STORAGE_FILE_NOT_FOUND'))
      body.query(
        odbQuery()
          .deleteFrom(storageRefs)
          .where(
            cond.and([
              cond.eq(storageRefs.idStorage, id),
              cond.eq(storageRefs.entityType, entityType),
              cond.eq(storageRefs.entityId, entityId),
              cond.eq(storageRefs.relationship, relationship),
            ]),
          ),
      )
      body.ifThen(cond.eq(new PlsqlExpression('NUMBER', 'SQL%ROWCOUNT'), 0), (then) =>
        then.notFound('STORAGE_REFERENCE_NOT_FOUND'),
      )
      body.when('NO_DATA_FOUND', (handler) => handler.notFound('STORAGE_FILE_NOT_FOUND'))
    },
  )

  const refList = pkg.proc(
    'ref_list',
    {
      in: {
        ownerId: storageTypes.ownerId,
        id: storageTypes.id,
        after: odbType.json(),
        limit: odbType.integer(),
      },
      out: { items: odbType.resultset() },
    },
    ({ params: { ownerId, id, after, limit, items }, body }) => {
      const { count } = body.variables({ count: odbType.integer() })
      body.query(
        odbQuery()
          .selectFrom(storageFiles)
          .select(odbOracle.count())
          .into(count)
          .where(cond.and([cond.eq(storageFiles.id, id), cond.eq(storageFiles.ownerId, ownerId)])),
      )
      body.ifThen(cond.eq(count, 0), (then) => then.notFound('STORAGE_FILE_NOT_FOUND'))
      body.openFor(
        items,
        odbQuery()
          .selectFrom(storageRefs)
          .select([
            storageRefs.idStorage,
            storageRefs.entityType,
            storageRefs.entityId,
            storageRefs.relationship,
            storageRefs.createdAt,
          ])
          .where(cond.eq(storageRefs.idStorage, id))
          .orderBy(storageRefs.entityType)
          .orderBy(storageRefs.entityId)
          .orderBy(storageRefs.relationship)
          .orderBy(storageRefs.idStorage)
          .paginate({ cursor: after, limit }),
      )
    },
  )
  return { configureS3, useS3, list, write, read, remove, sync, refAdd, refRemove, refList }
})
