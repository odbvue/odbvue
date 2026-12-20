import { cond, odbLiteral, plsqlExpr, PlsqlExpression } from '../../schema/attribute.js'
import { odbPackage, odbType, PlsqlException } from '../../schema/package.js'
import { odbQuery } from '../../query/index.js'
import { odbDbmsCrypto, odbDbmsLob, odbDbmsUtility, odbOracle } from '../../oracle/index.js'
import { odbSettings } from '../settings/settings.js'
import { settingsStore } from '../settings/tables.js'
import { settingsEncryption } from '../settings/encryption.js'
import { MAX_FILE_BYTES, PACKAGE_NAME } from './constants.js'
import {
  storageFiles,
  storageRefs,
  storageS3Endpoints,
  storageTransfers,
  storageUsage,
} from './tables.js'
import { storageTypes } from './types.js'
import { defineStorageS3 } from './s3.js'

const MAX_TRANSFER_ATTEMPTS = 10
const CLAIM_RECOVERY_SECONDS = 21600
const probeRequest = new PlsqlExpression('BOOLEAN', 'TRUE')
const normalRequest = new PlsqlExpression('BOOLEAN', 'FALSE')

export const odbStoragePackage = odbPackage(PACKAGE_NAME, (pkg) => {
  const s3 = defineStorageS3(pkg)
  const { encrypt, decrypt } = settingsEncryption(pkg, 'odb-storage-s3')

  const accountFile = pkg.privateProc('account_file', (proc) => {
    const { id, delta } = proc.parameters({
      in: { id: storageFiles.id, delta: odbType.number() },
    })
    proc.body((body) => {
      const { backend, s3EndpointId, fileSize } = body.variables({
        backend: storageFiles.backend,
        s3EndpointId: storageFiles.s3EndpointId,
        fileSize: storageFiles.fileSize,
      })
      body.query(
        odbQuery()
          .selectFrom(storageFiles)
          .select([storageFiles.backend, storageFiles.s3EndpointId, storageFiles.fileSize])
          .into(backend, s3EndpointId, fileSize)
          .where(cond.eq(storageFiles.id, id))
          .forUpdate(),
      )
      body.query(
        odbQuery()
          .updateTable(storageUsage)
          .set({
            fileCount: plsqlExpr.add(storageUsage.fileCount, delta),
            totalBytes: plsqlExpr.add(storageUsage.totalBytes, plsqlExpr.multiply(fileSize, delta)),
          })
          .where(
            cond.eq(
              storageUsage.id,
              odbOracle.caseWhen(
                cond.eq(backend, 'DB'),
                odbLiteral('DB'),
                odbOracle.trim(s3EndpointId),
                'VARCHAR2',
              ),
            ),
          ),
      )
      body.ifThen(cond.eq(new PlsqlExpression('NUMBER', 'SQL%ROWCOUNT'), 0), (missing) =>
        missing.raiseApplicationError(-20000, odbLiteral('STORAGE_USAGE_MISSING')),
      )
    })
  })

  const retryDelay = (attempts: PlsqlExpression<'number'>) =>
    odbOracle.caseWhen(
      cond.lt(attempts, 10),
      plsqlExpr.multiply(300, odbOracle.power(2, plsqlExpr.subtract(attempts, 1))),
      odbLiteral(86400),
      'NUMBER',
    )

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

  const healthS3 = pkg.proc(
    'health_s3',
    { in: { id: storageS3Endpoints.id, token: odbType.guid(), cleanupOnly: odbType.boolean() } },
    ({ params, body }) => {
      const { endpoint, region, bucket, accessKey, secretKey, prefix, key, content, received } =
        body.variables({
          endpoint: odbType.string(2048),
          region: odbType.string(128),
          bucket: odbType.string(63),
          accessKey: odbType.string(128),
          secretKey: odbType.string(256),
          prefix: odbType.string(256),
          key: odbType.string(1024),
          content: odbType.blob(),
          received: odbType.blob(),
        })
      body.ifThen(
        cond.or([
          cond.isNull(params.token),
          cond.not(cond.regexpLike(params.token, '^[0-9a-f]{32}$', 'c')),
        ]),
        (invalid) => invalid.invalid('STORAGE_HEALTH_TOKEN_INVALID'),
      )
      body.call(
        loadS3Config.invoke(params.id, endpoint, region, bucket, accessKey, secretKey, prefix),
      )
      body.set(
        key,
        plsqlExpr.concat(
          prefix,
          odbOracle.caseWhen(cond.isNull(prefix), odbLiteral(''), odbLiteral('/'), 'VARCHAR2'),
          '.odbvue-health/',
          params.token,
        ),
      )
      body.ifThen(cond.eq(params.cleanupOnly, false), (probe) => {
        probe.call(odbDbmsLob.createTemporary(content, true, odbDbmsLob.CALL))
        probe.call(odbDbmsLob.writeAppend(content, 1, odbOracle.hexToRaw(odbLiteral('01'))))
        probe.call(
          s3.request.invoke(
            endpoint,
            region,
            bucket,
            accessKey,
            secretKey,
            key,
            odbLiteral('PUT'),
            content,
            probeRequest,
            received,
          ),
        )
        probe.call(
          s3.request.invoke(
            endpoint,
            region,
            bucket,
            accessKey,
            secretKey,
            key,
            odbLiteral('GET'),
            odbOracle.null(),
            probeRequest,
            received,
          ),
        )
        probe.ifThen(cond.ne(odbDbmsLob.compare(content, received), 0), (mismatch) =>
          mismatch.raiseApplicationError(-20003, odbLiteral('STORAGE_HEALTH_CONTENT_MISMATCH')),
        )
        probe.call(odbDbmsLob.freeTemporary(content))
        probe.call(odbDbmsLob.freeTemporary(received))
      })
      body.call(
        s3.request.invoke(
          endpoint,
          region,
          bucket,
          accessKey,
          secretKey,
          key,
          odbLiteral('DELETE'),
          odbOracle.null(),
          probeRequest,
          received,
        ),
      )
    },
  )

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
        (insert) => {
          insert.insertInto(storageS3Endpoints, {
            id,
            endpointName: params.name,
            endpoint,
            region,
            bucket,
            prefix,
            accessKey: encryptedAccessKey,
            secretKey: encryptedSecretKey,
          })
          insert.insertInto(storageUsage, { id, backend: 'S3', s3EndpointId: id })
        },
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
      body.call(accountFile.invoke(id, odbLiteral(1)))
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
              normalRequest,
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

  const lockClaim = pkg.privateFunc('lock_transfer_claim', odbType.boolean(), (fn) => {
    const { id, token } = fn.parameters({
      in: { id: storageTransfers.id, token: storageTransfers.claimToken },
    })
    fn.body((body) => {
      const lockedId = body.variables({ lockedId: storageTransfers.id }).lockedId
      body.query(
        odbQuery()
          .selectFrom(storageTransfers)
          .select(storageTransfers.id)
          .into(lockedId)
          .where(
            cond.and([
              cond.eq(storageTransfers.id, id),
              cond.eq(storageTransfers.status, 'PROCESSING'),
              cond.eq(storageTransfers.claimToken, token),
            ]),
          )
          .forUpdate(),
      )
      body.return(true)
      body.when('NO_DATA_FOUND', (missing) => missing.return(false))
    })
  })

  const lockFile = pkg.privateFunc('lock_storage_file', odbType.boolean(), (fn) => {
    const { id } = fn.parameters({ in: { id: storageFiles.id } })
    fn.body((body) => {
      const lockedId = body.variables({ lockedId: storageFiles.id }).lockedId
      body.query(
        odbQuery()
          .selectFrom(storageFiles)
          .select(storageFiles.id)
          .into(lockedId)
          .where(cond.eq(storageFiles.id, id))
          .forUpdate(),
      )
      body.return(true)
      body.when('NO_DATA_FOUND', (missing) => missing.return(false))
    })
  })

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
        batchRemaining,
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
        claimToken,
        putPending,
        unresolvedMoves,
        fileExists,
      } = body.variables({
        endpoint: odbType.string(2048),
        region: odbType.string(128),
        bucket: odbType.string(63),
        accessKey: odbType.string(128),
        secretKey: odbType.string(256),
        prefix: odbType.string(256),
        batchSizeText: odbSettings.types.value,
        batchSize: odbType.number(),
        batchRemaining: odbType.number(),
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
        claimToken: storageTransfers.claimToken,
        putPending: odbType.boolean(),
        unresolvedMoves: odbType.integer(),
        fileExists: odbType.boolean(),
      })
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
      body.set(batchRemaining, batchSize)
      const queuedTransfers = (assigned: boolean, transferOperation?: 'MOVE' | 'DELETE') => {
        const transfers = storageTransfers.as('t')
        const settings = settingsStore.as('s')
        const query = odbQuery()
          .selectFrom(transfers)
          .join(settings, (eb) => eb(settings.id, '=', odbLiteral('S3_ENABLED')))
          .select([
            transfers.storageId,
            transfers.id,
            transfers.operation,
            transfers.s3EndpointId,
            transfers.objectKey,
          ])
          .where(
            cond.and([
              assigned
                ? cond.isNotNull(transfers.s3EndpointId)
                : cond.isNull(transfers.s3EndpointId),
              transferOperation
                ? cond.eq(transfers.operation, transferOperation)
                : cond.or([
                    cond.eq(transfers.operation, 'DELETE'),
                    cond.eq(odbDbmsLob.compare(settings.value, odbLiteral('Y')), 0),
                  ]),
              cond.or([cond.eq(transfers.status, 'PENDING'), cond.eq(transfers.status, 'FAILED')]),
              cond.or([
                cond.isNull(transfers.nextAttemptAt),
                cond.lte(transfers.nextAttemptAt, odbOracle.utcNow()),
              ]),
              cond.lt(transfers.attempts, MAX_TRANSFER_ATTEMPTS),
            ]),
          )
          .orderBy(transfers.createdAt)
          .orderBy(transfers.id)
          .limit(transferOperation ? batchSize : batchRemaining)
        return query
      }
      body.ifThen(cond.eq(s3Enabled.invoke(), true), (enabled) => {
        enabled.forQuery('unassigned', queuedTransfers(false, 'MOVE'), (transfer, assign) => {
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
              config.when('NO_DATA_FOUND', (missing) =>
                missing.invalid('STORAGE_S3_CONFIG_INVALID'),
              )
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
                .where(
                  cond.and([
                    cond.eq(storageTransfers.id, transfer.column('id')),
                    cond.isNull(storageTransfers.s3EndpointId),
                    cond.lt(storageTransfers.attempts, MAX_TRANSFER_ATTEMPTS),
                    cond.or([
                      cond.eq(storageTransfers.status, 'PENDING'),
                      cond.eq(storageTransfers.status, 'FAILED'),
                    ]),
                  ]),
                ),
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
                    claimToken: null,
                    leaseUntil: null,
                    nextAttemptAt: odbOracle.plus(
                      odbOracle.utcNow(),
                      odbOracle.interval.seconds(
                        retryDelay(plsqlExpr.add(storageTransfers.attempts, 1)),
                      ),
                    ),
                    error,
                  })
                  .where(
                    cond.and([
                      cond.eq(storageTransfers.id, transfer.column('id')),
                      cond.isNull(storageTransfers.s3EndpointId),
                      cond.lt(storageTransfers.attempts, MAX_TRANSFER_ATTEMPTS),
                      cond.or([
                        cond.eq(storageTransfers.status, 'PENDING'),
                        cond.eq(storageTransfers.status, 'FAILED'),
                      ]),
                    ]),
                  ),
              )
            })
          })
        })
      })
      body.commit()
      body.query(
        odbQuery()
          .updateTable(storageTransfers)
          .set({
            status: 'UNCERTAIN',
            completedAt: null,
            nextAttemptAt: null,
            claimToken: null,
            leaseUntil: null,
            error: odbLiteral('Recovered stale processing move for reconciliation'),
          })
          .where(
            cond.and([
              cond.eq(storageTransfers.status, 'PROCESSING'),
              cond.eq(storageTransfers.operation, 'MOVE'),
              cond.lt(storageTransfers.leaseUntil, odbOracle.utcNow()),
            ]),
          ),
      )
      body.query(
        odbQuery()
          .updateTable(storageTransfers)
          .set({
            status: 'FAILED',
            attempts: plsqlExpr.add(storageTransfers.attempts, 1),
            startedAt: null,
            claimToken: null,
            leaseUntil: null,
            nextAttemptAt: odbOracle.utcNow(),
            error: odbLiteral('Recovered stale processing transfer'),
          })
          .where(
            cond.and([
              cond.eq(storageTransfers.status, 'PROCESSING'),
              cond.eq(storageTransfers.operation, 'DELETE'),
              cond.lt(storageTransfers.leaseUntil, odbOracle.utcNow()),
            ]),
          ),
      )
      body.forQuery('transfer', queuedTransfers(true), (transfer, loop) => {
        const transferId = transfer.column('id')
        loop.set(storageId, transfer.column('storage_id'))
        loop.set(operation, transfer.column('operation'))
        loop.set(s3EndpointId, transfer.column('s3_endpoint_id'))
        loop.set(transferObjectKey, transfer.column('object_key'))
        loop.set(claimToken, odbOracle.lower(odbOracle.rawToHex(odbOracle.sysGuid())))
        loop.set(putPending, false)
        // The conditional update claims this row; commit before any S3 request.
        loop.query(
          odbQuery()
            .updateTable(storageTransfers)
            .set({
              status: 'PROCESSING',
              startedAt: odbOracle.utcNow(),
              claimToken,
              writerToken: odbOracle.caseWhen(
                cond.eq(operation, 'MOVE'),
                claimToken,
                odbOracle.null(),
                'VARCHAR2',
              ),
              writerSessionId: odbOracle.caseWhen(
                cond.eq(operation, 'MOVE'),
                odbOracle.sysContext(odbLiteral('USERENV'), odbLiteral('SESSIONID')),
                odbOracle.null(),
                'VARCHAR2',
              ),
              writerInstance: odbOracle.caseWhen(
                cond.eq(operation, 'MOVE'),
                odbOracle.sysContext(odbLiteral('USERENV'), odbLiteral('INSTANCE')),
                odbOracle.null(),
                'VARCHAR2',
              ),
              writerStartedAt: odbOracle.caseWhen(
                cond.eq(operation, 'MOVE'),
                odbOracle.utcNow(),
                odbOracle.null(),
                'TIMESTAMP',
              ),
              writerQuiescedAt: null,
              writerQuiescedBy: null,
              writerQuiescedToken: null,
              writerQuiescedReason: null,
              leaseUntil: odbOracle.plus(
                odbOracle.utcNow(),
                odbOracle.interval.seconds(CLAIM_RECOVERY_SECONDS),
              ),
              error: null,
            })
            .where(
              cond.and([
                cond.eq(storageTransfers.id, transferId),
                cond.isNotNull(storageTransfers.s3EndpointId),
                cond.lt(storageTransfers.attempts, MAX_TRANSFER_ATTEMPTS),
                cond.or([
                  cond.eq(storageTransfers.status, 'PENDING'),
                  cond.eq(storageTransfers.status, 'FAILED'),
                ]),
                cond.or([
                  cond.isNull(storageTransfers.nextAttemptAt),
                  cond.lte(storageTransfers.nextAttemptAt, odbOracle.utcNow()),
                ]),
              ]),
            ),
        )
        loop.ifThen(cond.gt(new PlsqlExpression('NUMBER', 'SQL%ROWCOUNT'), 0), (claim) => {
          claim.set(batchRemaining, plsqlExpr.subtract(batchRemaining, 1))
          claim.commit()
          claim.savepoint('storage_transfer')
          claim.block((work) => {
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
            work.ifThen(cond.eq(lockClaim.invoke(transferId, claimToken), false), (lost) =>
              lost.raiseApplicationError(-20006, odbLiteral('STORAGE_TRANSFER_CLAIM_LOST')),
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
                remove.query(
                  odbQuery()
                    .selectFrom(storageTransfers)
                    .select(odbOracle.count())
                    .into(unresolvedMoves)
                    .where(
                      cond.and([
                        cond.eq(storageTransfers.storageId, storageId),
                        cond.eq(storageTransfers.operation, 'MOVE'),
                        cond.or([
                          cond.eq(storageTransfers.status, 'PROCESSING'),
                          cond.eq(storageTransfers.status, 'UNCERTAIN'),
                        ]),
                      ]),
                    ),
                )
                remove.ifThen(cond.gt(unresolvedMoves, 0), (blocked) =>
                  blocked.raiseApplicationError(-20008, odbLiteral('STORAGE_MOVE_UNRESOLVED')),
                )
                remove.ifThen(
                  cond.or([
                    cond.and([cond.ne(sourceBackend, 'S3'), cond.ne(sourceBackend, 'DB')]),
                    cond.ne(status, 'DELETING'),
                    cond.isNull(transferObjectKey),
                    cond.or([
                      cond.isNull(objectKey),
                      cond.isNull(fileS3EndpointId),
                      cond.ne(fileS3EndpointId, s3EndpointId),
                      cond.ne(objectKey, transferObjectKey),
                    ]),
                  ]),
                  (invalid) =>
                    invalid.raiseApplicationError(-20004, odbLiteral('STORAGE_SOURCE_UNAVAILABLE')),
                )
                remove.commit()
                remove.savepoint('storage_transfer')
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
                    normalRequest,
                    verifiedContent,
                  ),
                )
                remove.ifThen(cond.eq(lockFile.invoke(storageId), false), (missing) =>
                  missing.raiseApplicationError(-20004, odbLiteral('STORAGE_FILE_NOT_FOUND')),
                )
                remove.ifThen(cond.eq(lockClaim.invoke(transferId, claimToken), false), (lost) =>
                  lost.raiseApplicationError(-20006, odbLiteral('STORAGE_TRANSFER_CLAIM_LOST')),
                )
                remove.call(accountFile.invoke(storageId, odbLiteral(-1)))
                remove.query(
                  odbQuery().deleteFrom(storageFiles).where(cond.eq(storageFiles.id, storageId)),
                )
                remove.ifThen(
                  cond.eq(new PlsqlExpression('NUMBER', 'SQL%ROWCOUNT'), 0),
                  (missing) =>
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
                      claimToken: null,
                      leaseUntil: null,
                      error: null,
                    })
                    .where(cond.eq(storageTransfers.id, transferId)),
                )
                remove.commit()
              },
              (move) => {
                move.ifThen(
                  cond.eq(status, 'DELETING'),
                  (cancelled) => {
                    cancelled.insertInto(storageTransfers, {
                      storageId,
                      sourceBackend: 'DB',
                      targetBackend: 'S3',
                      operation: 'DELETE',
                      s3EndpointId,
                      objectKey: transferObjectKey,
                    })
                    cancelled.query(
                      odbQuery()
                        .updateTable(storageTransfers)
                        .set({
                          status: 'CANCELLED',
                          attempts: plsqlExpr.add(storageTransfers.attempts, 1),
                          completedAt: odbOracle.utcNow(),
                          nextAttemptAt: null,
                          claimToken: null,
                          leaseUntil: null,
                          error: odbLiteral('Cancelled because the file was deleted'),
                        })
                        .where(cond.eq(storageTransfers.id, transferId)),
                    )
                    cancelled.commit()
                  },
                  (migrate) => {
                    migrate.ifThen(
                      cond.or([
                        cond.ne(sourceBackend, 'DB'),
                        cond.isNull(fileContent),
                        cond.and([
                          cond.isNotNull(fileS3EndpointId),
                          cond.ne(fileS3EndpointId, s3EndpointId),
                        ]),
                        cond.and([
                          cond.isNotNull(objectKey),
                          cond.ne(objectKey, transferObjectKey),
                        ]),
                      ]),
                      (invalid) =>
                        invalid.raiseApplicationError(
                          -20004,
                          odbLiteral('STORAGE_SOURCE_UNAVAILABLE'),
                        ),
                    )
                    migrate.set(objectKey, transferObjectKey)
                    migrate.set(
                      checksumSha256,
                      odbOracle.nvl(
                        checksumSha256,
                        odbOracle.lower(
                          odbOracle.rawToHex(
                            odbDbmsCrypto.hash(fileContent, odbDbmsCrypto.HASH_SH256),
                          ),
                        ),
                      ),
                    )
                    migrate.query(
                      odbQuery()
                        .updateTable(storageFiles)
                        .set({ status: 'MIGRATING', s3EndpointId, objectKey, checksumSha256 })
                        .where(cond.eq(storageFiles.id, storageId)),
                    )
                    migrate.commit()
                    migrate.savepoint('storage_transfer')
                    migrate.set(putPending, true)
                    migrate.call(
                      s3.request.invoke(
                        endpoint,
                        region,
                        bucket,
                        accessKey,
                        secretKey,
                        objectKey,
                        odbLiteral('PUT'),
                        fileContent,
                        normalRequest,
                        verifiedContent,
                      ),
                    )
                    migrate.set(putPending, false)
                    migrate.call(
                      s3.request.invoke(
                        endpoint,
                        region,
                        bucket,
                        accessKey,
                        secretKey,
                        objectKey,
                        odbLiteral('GET'),
                        odbOracle.null(),
                        normalRequest,
                        verifiedContent,
                      ),
                    )
                    migrate.ifThen(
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
                    migrate.call(odbDbmsLob.freeTemporary(verifiedContent))
                    migrate.ifThen(cond.eq(lockFile.invoke(storageId), false), (missing) =>
                      missing.raiseApplicationError(-20004, odbLiteral('STORAGE_FILE_NOT_FOUND')),
                    )
                    migrate.ifThen(
                      cond.eq(lockClaim.invoke(transferId, claimToken), false),
                      (lost) =>
                        lost.raiseApplicationError(
                          -20006,
                          odbLiteral('STORAGE_TRANSFER_CLAIM_LOST'),
                        ),
                    )
                    migrate.call(accountFile.invoke(storageId, odbLiteral(-1)))
                    migrate.query(
                      odbQuery()
                        .updateTable(storageFiles)
                        .set({
                          backend: 'S3',
                          content: null,
                          s3EndpointId,
                          objectKey,
                          checksumSha256,
                          status: odbOracle.caseWhen(
                            cond.eq(storageFiles.status, 'DELETING'),
                            odbLiteral('DELETING'),
                            odbLiteral('ACTIVE'),
                            'VARCHAR2',
                          ),
                          migratedAt: odbOracle.utcNow(),
                        })
                        .where(cond.eq(storageFiles.id, storageId)),
                    )
                    migrate.call(accountFile.invoke(storageId, odbLiteral(1)))
                    migrate.query(
                      odbQuery()
                        .selectFrom(storageFiles)
                        .select(storageFiles.status)
                        .into(status)
                        .where(cond.eq(storageFiles.id, storageId))
                        .forUpdate(),
                    )
                    migrate.ifThen(cond.eq(status, 'DELETING'), (deleting) =>
                      deleting.insertInto(storageTransfers, {
                        storageId,
                        sourceBackend: 'S3',
                        targetBackend: 'S3',
                        operation: 'DELETE',
                        s3EndpointId,
                        objectKey,
                      }),
                    )
                    migrate.query(
                      odbQuery()
                        .updateTable(storageTransfers)
                        .set({
                          status: 'COMPLETE',
                          attempts: plsqlExpr.add(storageTransfers.attempts, 1),
                          completedAt: odbOracle.utcNow(),
                          nextAttemptAt: null,
                          claimToken: null,
                          leaseUntil: null,
                          error: null,
                        })
                        .where(cond.eq(storageTransfers.id, transferId)),
                    )
                    migrate.commit()
                  },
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
              failed.set(fileExists, lockFile.invoke(storageId))
              failed.ifThen(cond.eq(fileExists, false), (missing) => {
                missing.ifThen(
                  cond.and([
                    cond.eq(operation, 'MOVE'),
                    cond.eq(lockClaim.invoke(transferId, claimToken), true),
                  ]),
                  (cancelled) => {
                    cancelled.query(
                      odbQuery()
                        .updateTable(storageTransfers)
                        .set({
                          status: 'CANCELLED',
                          attempts: plsqlExpr.add(storageTransfers.attempts, 1),
                          completedAt: odbOracle.utcNow(),
                          nextAttemptAt: null,
                          claimToken: null,
                          leaseUntil: null,
                          error,
                        })
                        .where(cond.eq(storageTransfers.id, transferId)),
                    )
                  },
                )
              })
              failed.ifThen(
                cond.and([
                  cond.eq(fileExists, true),
                  cond.eq(lockClaim.invoke(transferId, claimToken), true),
                ]),
                (owned) => {
                  owned.ifThen(
                    cond.and([
                      cond.eq(operation, 'MOVE'),
                      cond.eq(putPending, true),
                      cond.ne(errorCode, -20009),
                    ]),
                    (uncertain) => {
                      uncertain.query(
                        odbQuery()
                          .updateTable(storageTransfers)
                          .set({
                            status: 'UNCERTAIN',
                            attempts: plsqlExpr.add(storageTransfers.attempts, 1),
                            completedAt: null,
                            nextAttemptAt: null,
                            claimToken: null,
                            leaseUntil: null,
                            writerQuiescedAt: null,
                            writerQuiescedBy: null,
                            writerQuiescedToken: null,
                            writerQuiescedReason: null,
                            error,
                          })
                          .where(cond.eq(storageTransfers.id, transferId)),
                      )
                      uncertain.commit()
                    },
                    (safe) => {
                      safe.ifThen(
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
                                claimToken: null,
                                leaseUntil: null,
                                error,
                              })
                              .where(cond.eq(storageTransfers.id, transferId)),
                          ),
                        (retry) => {
                          retry.ifThen(
                            cond.eq(operation, 'MOVE'),
                            (moveFailure) => {
                              moveFailure.query(
                                odbQuery()
                                  .selectFrom(storageFiles)
                                  .select(storageFiles.status)
                                  .into(status)
                                  .where(cond.eq(storageFiles.id, storageId)),
                              )
                              moveFailure.ifThen(
                                cond.eq(status, 'DELETING'),
                                (deleting) => {
                                  deleting.insertInto(storageTransfers, {
                                    storageId,
                                    sourceBackend: 'DB',
                                    targetBackend: 'S3',
                                    operation: 'DELETE',
                                    s3EndpointId,
                                    objectKey: transferObjectKey,
                                  })
                                  deleting.query(
                                    odbQuery()
                                      .updateTable(storageTransfers)
                                      .set({
                                        status: 'CANCELLED',
                                        attempts: plsqlExpr.add(storageTransfers.attempts, 1),
                                        completedAt: odbOracle.utcNow(),
                                        nextAttemptAt: null,
                                        claimToken: null,
                                        leaseUntil: null,
                                        error: odbLiteral('Cancelled because the file was deleted'),
                                      })
                                      .where(cond.eq(storageTransfers.id, transferId)),
                                  )
                                },
                                (failedMigration) => {
                                  failedMigration.query(
                                    odbQuery()
                                      .updateTable(storageFiles)
                                      .set({
                                        status: 'ERROR',
                                        s3EndpointId,
                                        objectKey: transferObjectKey,
                                      })
                                      .where(cond.eq(storageFiles.id, storageId)),
                                  )
                                  failedMigration.query(
                                    odbQuery()
                                      .updateTable(storageTransfers)
                                      .set({
                                        status: 'FAILED',
                                        attempts: plsqlExpr.add(storageTransfers.attempts, 1),
                                        startedAt: odbOracle.utcNow(),
                                        claimToken: null,
                                        leaseUntil: null,
                                        nextAttemptAt: odbOracle.plus(
                                          odbOracle.utcNow(),
                                          odbOracle.interval.seconds(
                                            retryDelay(plsqlExpr.add(storageTransfers.attempts, 1)),
                                          ),
                                        ),
                                        error,
                                      })
                                      .where(cond.eq(storageTransfers.id, transferId)),
                                  )
                                },
                              )
                            },
                            (deleteFailure) => {
                              deleteFailure.query(
                                odbQuery()
                                  .updateTable(storageTransfers)
                                  .set({
                                    status: 'FAILED',
                                    attempts: plsqlExpr.add(storageTransfers.attempts, 1),
                                    startedAt: odbOracle.utcNow(),
                                    claimToken: null,
                                    leaseUntil: null,
                                    nextAttemptAt: odbOracle.plus(
                                      odbOracle.utcNow(),
                                      odbOracle.interval.seconds(
                                        retryDelay(plsqlExpr.add(storageTransfers.attempts, 1)),
                                      ),
                                    ),
                                    error,
                                  })
                                  .where(cond.eq(storageTransfers.id, transferId)),
                              )
                            },
                          )
                          retry.commit()
                        },
                      )
                    },
                  )
                },
              )
              failed.commit()
            })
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
      body.savepoint('storage_remove')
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
      body.ifThen(cond.eq(status, 'DELETING'), (pending) => pending.return())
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
          local.ifThen(
            cond.and([cond.isNotNull(s3EndpointId), cond.isNotNull(objectKey)]),
            (remoteCleanup) => {
              remoteCleanup.query(
                odbQuery()
                  .updateTable(storageFiles)
                  .set({ status: 'DELETING' })
                  .where(cond.eq(storageFiles.id, id)),
              )
              remoteCleanup.query(
                odbQuery()
                  .updateTable(storageTransfers)
                  .set({
                    status: 'CANCELLED',
                    nextAttemptAt: null,
                    claimToken: null,
                    leaseUntil: null,
                    error: odbLiteral('Cancelled because the file was deleted'),
                  })
                  .where(
                    cond.and([
                      cond.eq(storageTransfers.storageId, id),
                      cond.eq(storageTransfers.operation, 'MOVE'),
                      cond.or([
                        cond.eq(storageTransfers.status, 'PENDING'),
                        cond.eq(storageTransfers.status, 'FAILED'),
                      ]),
                    ]),
                  ),
              )
              remoteCleanup.query(
                odbQuery()
                  .selectFrom(storageTransfers)
                  .select(odbOracle.count())
                  .into(count)
                  .where(
                    cond.and([
                      cond.eq(storageTransfers.storageId, id),
                      cond.eq(storageTransfers.operation, 'MOVE'),
                      cond.or([
                        cond.eq(storageTransfers.status, 'PROCESSING'),
                        cond.eq(storageTransfers.status, 'UNCERTAIN'),
                      ]),
                    ]),
                  ),
              )
              remoteCleanup.ifThen(cond.eq(count, 0), (queued) => {
                queued.insertInto(storageTransfers, {
                  storageId: id,
                  sourceBackend: 'DB',
                  targetBackend: 'S3',
                  operation: 'DELETE',
                  s3EndpointId,
                  objectKey,
                })
              })
            },
            (localOnly) => {
              localOnly.call(accountFile.invoke(id, odbLiteral(-1)))
              localOnly.query(
                odbQuery()
                  .deleteFrom(storageFiles)
                  .where(
                    cond.and([
                      cond.eq(storageFiles.id, id),
                      cond.eq(storageFiles.ownerId, ownerId),
                    ]),
                  ),
              )
            },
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

  const retry = pkg.proc(
    'retry',
    { in: { ownerId: storageTypes.ownerId, transferId: storageTransfers.id } },
    ({ params: { ownerId, transferId }, body }) => {
      const { storageId, storedOwnerId } = body.variables({
        storageId: storageTransfers.storageId,
        storedOwnerId: storageFiles.ownerId,
      })
      body.query(
        odbQuery()
          .selectFrom(storageTransfers)
          .select(storageTransfers.storageId)
          .into(storageId)
          .where(
            cond.and([
              cond.eq(storageTransfers.id, transferId),
              cond.eq(storageTransfers.status, 'FAILED'),
            ]),
          )
          .forUpdate(),
      )
      body.query(
        odbQuery()
          .selectFrom(storageFiles)
          .select(storageFiles.ownerId)
          .into(storedOwnerId)
          .where(cond.eq(storageFiles.id, storageId)),
      )
      body.ifThen(cond.or([cond.isNull(ownerId), cond.ne(storedOwnerId, ownerId)]), (then) =>
        then.notFound('STORAGE_TRANSFER_NOT_FOUND'),
      )
      body.query(
        odbQuery()
          .updateTable(storageTransfers)
          .set({
            status: 'PENDING',
            attempts: 0,
            nextAttemptAt: odbOracle.utcNow(),
            startedAt: null,
            claimToken: null,
            leaseUntil: null,
            completedAt: null,
            error: null,
          })
          .where(
            cond.and([
              cond.eq(storageTransfers.id, transferId),
              cond.eq(storageTransfers.status, 'FAILED'),
            ]),
          ),
      )
      body.ifThen(cond.eq(new PlsqlExpression('NUMBER', 'SQL%ROWCOUNT'), 0), (then) =>
        then.conflict('STORAGE_TRANSFER_NOT_RETRYABLE'),
      )
      body.when('NO_DATA_FOUND', (handler) => handler.notFound('STORAGE_TRANSFER_NOT_FOUND'))
    },
  )

  const confirmWriterQuiesced = pkg.proc(
    'confirm_writer_quiesced',
    {
      in: {
        transferId: storageTransfers.id,
        writerToken: storageTransfers.writerToken,
        reason: odbType.string(2000),
      },
    },
    ({ params: { transferId, writerToken, reason }, body }) => {
      const { operation, status, storedToken, operator } = body.variables({
        operation: storageTransfers.operation,
        status: storageTransfers.status,
        storedToken: storageTransfers.writerToken,
        operator: odbType.string(128),
      })
      body.set(operator, odbOracle.sysContext(odbLiteral('USERENV'), odbLiteral('SESSION_USER')))
      body.ifThen(
        cond.or([
          cond.isNull(operator),
          cond.ne(
            operator,
            odbOracle.sysContext(odbLiteral('USERENV'), odbLiteral('CURRENT_USER')),
          ),
          cond.isNotNull(odbOracle.sysContext(odbLiteral('USERENV'), odbLiteral('PROXY_USER'))),
          cond.isNotNull(
            plsqlExpr.call('VARCHAR2', 'owa_util.get_cgi_env', odbLiteral('REQUEST_METHOD')),
          ),
        ]),
        (forbidden) => forbidden.forbidden('STORAGE_OPERATOR_REQUIRED'),
      )
      body.ifThen(
        cond.or([
          cond.isNull(odbOracle.trim(reason)),
          cond.gt(odbOracle.length(odbOracle.trim(reason)), 2000),
        ]),
        (invalid) => invalid.invalid('STORAGE_CONFIRMATION_REASON_INVALID'),
      )
      body.query(
        odbQuery()
          .selectFrom(storageTransfers)
          .select([
            storageTransfers.operation,
            storageTransfers.status,
            storageTransfers.writerToken,
          ])
          .into(operation, status, storedToken)
          .where(cond.eq(storageTransfers.id, transferId))
          .forUpdate(),
      )
      body.ifThen(cond.or([cond.ne(operation, 'MOVE'), cond.ne(status, 'UNCERTAIN')]), (invalid) =>
        invalid.conflict('STORAGE_TRANSFER_NOT_RECONCILABLE'),
      )
      body.ifThen(
        cond.or([
          cond.isNull(writerToken),
          cond.isNull(storedToken),
          cond.ne(writerToken, storedToken),
        ]),
        (stale) => stale.conflict('STORAGE_WRITER_TOKEN_MISMATCH'),
      )
      body.auditEvent('Storage writer quiescence attested', {
        'event.name': odbLiteral('storage.writer.quiesced'),
        'db.user': operator,
        'storage.transfer.id': transferId,
        'storage.writer.token': writerToken,
        'storage.reason': odbOracle.trim(reason),
      })
      body.query(
        odbQuery()
          .updateTable(storageTransfers)
          .set({
            writerQuiescedAt: odbOracle.utcNow(),
            writerQuiescedBy: operator,
            writerQuiescedToken: writerToken,
            writerQuiescedReason: odbOracle.trim(reason),
          })
          .where(cond.eq(storageTransfers.id, transferId)),
      )
      body.commit()
      body.when('NO_DATA_FOUND', (missing) => {
        missing.rollback()
        missing.notFound('STORAGE_TRANSFER_NOT_FOUND')
      })
      body.whenOthers((failed) => {
        failed.rollback()
        failed.raise()
      })
    },
  )
  confirmWriterQuiesced.autonomous()

  const reconcile = pkg.proc(
    'reconcile',
    { in: { ownerId: storageTypes.ownerId, transferId: storageTransfers.id } },
    ({ params: { ownerId, transferId }, body }) => {
      const {
        storageId,
        storedOwnerId,
        s3EndpointId,
        objectKey,
        fileS3EndpointId,
        fileObjectKey,
        status,
        backend,
        fileSize,
        fileContent,
        checksumSha256,
        verifiedContent,
        endpoint,
        region,
        bucket,
        accessKey,
        secretKey,
        prefix,
        claimToken,
        error,
        errorCode,
        writerQuiescedAt,
        writerQuiescedToken,
        writerToken,
      } = body.variables({
        storageId: storageTransfers.storageId,
        storedOwnerId: storageFiles.ownerId,
        s3EndpointId: storageTransfers.s3EndpointId,
        objectKey: storageTransfers.objectKey,
        fileS3EndpointId: storageFiles.s3EndpointId,
        fileObjectKey: storageFiles.objectKey,
        status: storageFiles.status,
        backend: storageFiles.backend,
        fileSize: storageFiles.fileSize,
        fileContent: odbType.blob(),
        checksumSha256: storageFiles.checksumSha256,
        verifiedContent: odbType.blob(),
        endpoint: odbType.string(2048),
        region: odbType.string(128),
        bucket: odbType.string(63),
        accessKey: odbType.string(128),
        secretKey: odbType.string(256),
        prefix: odbType.string(256),
        claimToken: storageTransfers.claimToken,
        error: odbType.string(2000),
        errorCode: odbType.number(),
        writerQuiescedAt: storageTransfers.writerQuiescedAt,
        writerQuiescedToken: storageTransfers.writerQuiescedToken,
        writerToken: storageTransfers.writerToken,
      })
      body.savepoint('storage_reconcile')
      body.query(
        odbQuery()
          .selectFrom(storageTransfers)
          .select(storageTransfers.storageId)
          .into(storageId)
          .where(
            cond.and([
              cond.eq(storageTransfers.id, transferId),
              cond.eq(storageTransfers.status, 'UNCERTAIN'),
            ]),
          ),
      )
      body.query(
        odbQuery()
          .selectFrom(storageFiles)
          .select([
            storageFiles.ownerId,
            storageFiles.status,
            storageFiles.backend,
            storageFiles.fileSize,
            storageFiles.content,
            storageFiles.checksumSha256,
            storageFiles.s3EndpointId,
            storageFiles.objectKey,
          ])
          .into(
            storedOwnerId,
            status,
            backend,
            fileSize,
            fileContent,
            checksumSha256,
            fileS3EndpointId,
            fileObjectKey,
          )
          .where(cond.eq(storageFiles.id, storageId))
          .forUpdate(),
      )
      body.ifThen(cond.or([cond.isNull(ownerId), cond.ne(storedOwnerId, ownerId)]), (then) =>
        then.notFound('STORAGE_TRANSFER_NOT_FOUND'),
      )
      body.query(
        odbQuery()
          .selectFrom(storageTransfers)
          .select([
            storageTransfers.s3EndpointId,
            storageTransfers.objectKey,
            storageTransfers.writerQuiescedAt,
            storageTransfers.writerQuiescedToken,
            storageTransfers.writerToken,
          ])
          .into(s3EndpointId, objectKey, writerQuiescedAt, writerQuiescedToken, writerToken)
          .where(
            cond.and([
              cond.eq(storageTransfers.id, transferId),
              cond.eq(storageTransfers.storageId, storageId),
              cond.eq(storageTransfers.operation, 'MOVE'),
              cond.eq(storageTransfers.status, 'UNCERTAIN'),
            ]),
          )
          .forUpdate(),
      )
      body.ifThen(
        cond.or([
          cond.isNull(writerQuiescedAt),
          cond.isNull(writerQuiescedToken),
          cond.isNull(writerToken),
          cond.ne(writerQuiescedToken, writerToken),
        ]),
        (unverified) => unverified.conflict('STORAGE_WRITER_NOT_QUIESCED'),
      )
      body.ifThen(
        cond.or([
          cond.ne(backend, 'DB'),
          cond.isNull(s3EndpointId),
          cond.isNull(objectKey),
          cond.isNull(checksumSha256),
          cond.isNull(fileContent),
          cond.and([cond.isNotNull(fileS3EndpointId), cond.ne(fileS3EndpointId, s3EndpointId)]),
          cond.and([cond.isNotNull(fileObjectKey), cond.ne(fileObjectKey, objectKey)]),
        ]),
        (invalid) => invalid.conflict('STORAGE_SOURCE_UNAVAILABLE'),
      )
      body.set(claimToken, odbOracle.lower(odbOracle.rawToHex(odbOracle.sysGuid())))
      body.query(
        odbQuery()
          .updateTable(storageTransfers)
          .set({
            status: 'PROCESSING',
            startedAt: odbOracle.utcNow(),
            claimToken,
            leaseUntil: odbOracle.plus(
              odbOracle.utcNow(),
              odbOracle.interval.seconds(CLAIM_RECOVERY_SECONDS),
            ),
            error: null,
          })
          .where(
            cond.and([
              cond.eq(storageTransfers.id, transferId),
              cond.eq(storageTransfers.status, 'UNCERTAIN'),
            ]),
          ),
      )
      body.ifThen(cond.eq(new PlsqlExpression('NUMBER', 'SQL%ROWCOUNT'), 0), (then) =>
        then.conflict('STORAGE_TRANSFER_NOT_RECONCILABLE'),
      )
      body.commit()
      body.savepoint('storage_reconcile')
      body.block((work) => {
        work.call(
          loadS3Config.invoke(s3EndpointId, endpoint, region, bucket, accessKey, secretKey, prefix),
        )
        work.call(
          s3.request.invoke(
            endpoint,
            region,
            bucket,
            accessKey,
            secretKey,
            objectKey,
            odbLiteral('GET'),
            odbOracle.null(),
            normalRequest,
            verifiedContent,
          ),
        )
        work.ifThen(
          cond.or([
            cond.ne(odbDbmsLob.getLength(verifiedContent), fileSize),
            cond.ne(
              odbOracle.lower(
                odbOracle.rawToHex(odbDbmsCrypto.hash(verifiedContent, odbDbmsCrypto.HASH_SH256)),
              ),
              checksumSha256,
            ),
          ]),
          (mismatch) =>
            mismatch.raiseApplicationError(-20003, odbLiteral('STORAGE_OBJECT_INTEGRITY_FAILED')),
        )
        work.call(odbDbmsLob.freeTemporary(verifiedContent))
        work.query(
          odbQuery()
            .selectFrom(storageFiles)
            .select(storageFiles.status)
            .into(status)
            .where(cond.eq(storageFiles.id, storageId))
            .forUpdate(),
        )
        work.ifThen(cond.eq(lockClaim.invoke(transferId, claimToken), false), (lost) =>
          lost.raiseApplicationError(-20006, odbLiteral('STORAGE_TRANSFER_CLAIM_LOST')),
        )
        work.call(accountFile.invoke(storageId, odbLiteral(-1)))
        work.query(
          odbQuery()
            .updateTable(storageFiles)
            .set({
              backend: 'S3',
              content: null,
              s3EndpointId,
              objectKey,
              status: odbOracle.caseWhen(
                cond.eq(storageFiles.status, 'DELETING'),
                odbLiteral('DELETING'),
                odbLiteral('ACTIVE'),
                'VARCHAR2',
              ),
              migratedAt: odbOracle.utcNow(),
            })
            .where(cond.eq(storageFiles.id, storageId)),
        )
        work.call(accountFile.invoke(storageId, odbLiteral(1)))
        work.query(
          odbQuery()
            .selectFrom(storageFiles)
            .select(storageFiles.status)
            .into(status)
            .where(cond.eq(storageFiles.id, storageId))
            .forUpdate(),
        )
        work.ifThen(cond.eq(status, 'DELETING'), (deleting) =>
          deleting.insertInto(storageTransfers, {
            storageId,
            sourceBackend: 'S3',
            targetBackend: 'S3',
            operation: 'DELETE',
            s3EndpointId,
            objectKey,
          }),
        )
        work.query(
          odbQuery()
            .updateTable(storageTransfers)
            .set({
              status: 'COMPLETE',
              attempts: plsqlExpr.add(storageTransfers.attempts, 1),
              completedAt: odbOracle.utcNow(),
              nextAttemptAt: null,
              claimToken: null,
              leaseUntil: null,
              writerQuiescedAt: null,
              writerQuiescedBy: null,
              writerQuiescedToken: null,
              writerQuiescedReason: null,
              error: null,
            })
            .where(cond.eq(storageTransfers.id, transferId)),
        )
        work.commit()
        work.whenOthers((failed) => {
          failed.set(errorCode, new PlsqlExpression('NUMBER', 'SQLCODE'))
          failed.rollback('storage_reconcile')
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
          failed.ifThen(cond.eq(lockFile.invoke(storageId), false), (missing) =>
            missing.raiseApplicationError(-20004, odbLiteral('STORAGE_FILE_NOT_FOUND')),
          )
          failed.ifThen(cond.eq(lockClaim.invoke(transferId, claimToken), false), (lost) =>
            lost.raiseApplicationError(-20006, odbLiteral('STORAGE_TRANSFER_CLAIM_LOST')),
          )
          failed.query(
            odbQuery()
              .selectFrom(storageFiles)
              .select(storageFiles.status)
              .into(status)
              .where(cond.eq(storageFiles.id, storageId)),
          )
          failed.ifThen(
            cond.eq(errorCode, -20007),
            (missing) => {
              missing.ifThen(
                cond.eq(status, 'DELETING'),
                (deleting) => {
                  deleting.insertInto(storageTransfers, {
                    storageId,
                    sourceBackend: 'DB',
                    targetBackend: 'S3',
                    operation: 'DELETE',
                    s3EndpointId,
                    objectKey,
                  })
                  deleting.query(
                    odbQuery()
                      .updateTable(storageTransfers)
                      .set({
                        status: 'COMPLETE',
                        completedAt: odbOracle.utcNow(),
                        nextAttemptAt: null,
                        claimToken: null,
                        leaseUntil: null,
                        writerQuiescedAt: null,
                        writerQuiescedBy: null,
                        writerQuiescedToken: null,
                        writerQuiescedReason: null,
                        error: null,
                      })
                      .where(cond.eq(storageTransfers.id, transferId)),
                  )
                },
                (absent) => {
                  absent.query(
                    odbQuery()
                      .updateTable(storageFiles)
                      .set({ status: 'ERROR', s3EndpointId, objectKey })
                      .where(cond.eq(storageFiles.id, storageId)),
                  )
                  absent.query(
                    odbQuery()
                      .updateTable(storageTransfers)
                      .set({
                        status: 'FAILED',
                        attempts: plsqlExpr.add(storageTransfers.attempts, 1),
                        startedAt: odbOracle.utcNow(),
                        nextAttemptAt: odbOracle.plus(
                          odbOracle.utcNow(),
                          odbOracle.interval.seconds(
                            retryDelay(plsqlExpr.add(storageTransfers.attempts, 1)),
                          ),
                        ),
                        claimToken: null,
                        leaseUntil: null,
                        writerQuiescedAt: null,
                        writerQuiescedBy: null,
                        writerQuiescedToken: null,
                        writerQuiescedReason: null,
                        error,
                      })
                      .where(cond.eq(storageTransfers.id, transferId)),
                  )
                },
              )
            },
            (uncertain) => {
              uncertain.query(
                odbQuery()
                  .updateTable(storageTransfers)
                  .set({
                    status: 'UNCERTAIN',
                    completedAt: null,
                    startedAt: odbOracle.utcNow(),
                    nextAttemptAt: null,
                    claimToken: null,
                    leaseUntil: null,
                    error,
                  })
                  .where(cond.eq(storageTransfers.id, transferId)),
              )
            },
          )
          failed.commit()
          failed.ifThen(cond.ne(errorCode, -20007), (unexpected) => unexpected.raise())
        })
      })
      body.when('NO_DATA_FOUND', (handler) => {
        handler.rollback()
        handler.notFound('STORAGE_TRANSFER_NOT_FOUND')
      })
      body.whenOthers((failed) => {
        failed.rollback()
        failed.raise()
      })
    },
  )
  reconcile.autonomous()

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
  return {
    configureS3,
    healthS3,
    useS3,
    list,
    write,
    read,
    remove,
    retry,
    confirmWriterQuiesced,
    reconcile,
    sync,
    refAdd,
    refRemove,
    refList,
  }
})
