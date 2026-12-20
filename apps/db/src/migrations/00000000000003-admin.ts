import {
  authUsers,
  authSessions,
  authIdentities,
  authRoles,
  authUserRoles,
  auditLogs,
  emails,
  emailsAddr,
  emailsAttc,
  emailsRefs,
  storageFiles,
  storageRefs,
  storageTransfers,
  storageUsage,
  storageS3Endpoints,
  cond,
  defineMigration,
  defineService,
  odbEnv,
  odbHealth,
  odbAuth,
  odbAudit,
  odbBlock,
  odbDbmsLob,
  odbOracle,
  odbLiteral,
  odbPackage,
  odbQuery,
  odbSettings,
  odbScheduler,
  odbStorage,
  odbTable,
  odbType,
  plsqlExpr,
  plsqlCall,
  PlsqlExpression,
  resultField,
  settingsStore,
  type Package,
  type PlsqlValue,
  type PlsqlRenderable,
  type ProcedureBody,
  type ProcedureBuildContext,
} from '@odbvue/odb'
import { dashboard, dashboardView, schedulerCollection, schedulerFailures } from '../statistics.js'

const searchPageInputs = {
  after: odbType.json(),
  limit: odbType.integer(),
  search: odbType.string(256),
}

function timestampRange(
  body: ProcedureBody,
  from: PlsqlValue<'VARCHAR2'>,
  to: PlsqlValue<'VARCHAR2'>,
  errorPrefix: string,
  variablePrefix = 'l',
) {
  const { fromTimestamp, toTimestamp } = body.variables(
    {
      fromTimestamp: odbType.timestamp(),
      toTimestamp: odbType.timestamp(),
    },
    { prefix: variablePrefix },
  )
  body.block((dates) => {
    for (const [value, target] of [
      [from, fromTimestamp],
      [to, toTimestamp],
    ] as const) {
      dates.ifThen(
        cond.and([
          cond.isNotNull(value),
          cond.not(
            cond.regexpLike(
              value,
              '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$',
            ),
          ),
        ]),
        (invalid) => invalid.invalid(`${errorPrefix}_DATE_INVALID`),
      )
      dates.set(
        target,
        plsqlExpr.call(
          'TIMESTAMP',
          'TO_TIMESTAMP',
          value,
          odbLiteral('FXYYYY-MM-DD"T"HH24:MI:SS.FF3"Z"'),
        ),
      )
    }
    dates.whenOthers((invalid) => invalid.invalid(`${errorPrefix}_DATE_INVALID`))
  })
  body.ifThen(cond.gt(fromTimestamp, toTimestamp), (invalid) =>
    invalid.invalid(`${errorPrefix}_INTERVAL_INVALID`),
  )
  return { fromTimestamp, toTimestamp }
}

const findUserId = (id: Parameters<typeof cond.eq>[1]) =>
  odbQuery().selectFrom(authUsers).select(authUsers.id).where(cond.eq(authUsers.id, id))

function requiredAudit(
  body: ProcedureBody,
  actorId: PlsqlRenderable,
  action: string,
  targetType: string,
  targetId: PlsqlRenderable,
  detailType?: string,
  detailId?: PlsqlRenderable,
) {
  body.block((audit) => {
    audit.call(
      odbAudit.privileged(
        actorId,
        odbLiteral(action),
        odbLiteral(targetType),
        targetId,
        odbLiteral('success'),
        detailType === undefined ? undefined : odbLiteral(detailType),
        detailId,
      ),
    )
    audit.whenOthers((failed) => {
      failed.rollback('admin_mutation')
      failed.raise()
    })
  })
}

const userQuery = () =>
  odbQuery()
    .selectFrom(authUsers)
    .select([
      authUsers.id,
      authUsers.username,
      authUsers.displayName,
      authUsers.enabled,
      authUsers.createdAt,
      authUsers.updatedAt,
    ])

const schedulerJobs = odbTable('user_scheduler_jobs', (t) => ({
  jobName: t.string(128).primaryKey(),
  jobSubname: t.string(128),
  enabled: t.string(5),
  state: t.string(30),
  scheduleName: t.string(128),
  repeatInterval: t.string(4000),
  comments: t.string(4000),
}))

const schedulerRuns = odbTable('user_scheduler_job_run_details', (t) => ({
  logId: t.number().primaryKey(),
  logDate: t.timestamp(),
  jobName: t.string(261),
  status: t.string(30),
  actualStartDate: t.timestamp(),
  runDuration: t.string(128),
  errors: t.string(4000),
  output: t.string(4000),
}))

export const adminPackage: Package<Record<never, never>> = odbPackage('pck_admin', (pkg) => {
  pkg.proc('collect_scheduler_failures', {}, ({ body }) => {
    const { watermark, overlapMinutes, asOf, endAt } = body.variables({
      watermark: odbType.timestamp(),
      overlapMinutes: odbType.number(),
      asOf: odbType.timestamp(),
      endAt: odbType.timestamp(),
    })
    body.savepoint('scheduler_collection_start')
    body.query(
      odbQuery()
        .selectFrom(schedulerCollection)
        .select([schedulerCollection.watermark, schedulerCollection.overlapMinutes])
        .into(watermark, overlapMinutes)
        .where(cond.eq(schedulerCollection.id, 1))
        .forUpdate(),
    )
    body.set(asOf, odbOracle.utcNow())
    body.set(
      endAt,
      new PlsqlExpression(
        'TIMESTAMP',
        `GREATEST(${watermark.toSQL()}, LEAST(${asOf.toSQL()}, ${watermark.toSQL()} + INTERVAL '1' DAY))`,
      ),
    )

    const runs = schedulerRuns.as('r')
    const seen = schedulerFailures.as('f')
    body.forQuery(
      'failed_run',
      odbQuery()
        .selectFrom(runs)
        .leftJoin(seen, cond.eq(seen.logId, runs.logId))
        .select([runs.logId, runs.actualStartDate])
        .where(cond.isNull(seen.logId))
        .where(cond.eq(runs.status, 'FAILED'))
        .where(cond.isNotNull(runs.actualStartDate))
        .where(
          cond.gte(
            runs.logDate,
            new PlsqlExpression(
              'TIMESTAMP',
              `FROM_TZ(${watermark.toSQL()} - NUMTODSINTERVAL(${overlapMinutes.toSQL()}, 'MINUTE'), 'UTC')`,
            ),
          ),
        )
        .where(
          cond.lt(
            runs.logDate,
            new PlsqlExpression('TIMESTAMP', `FROM_TZ(${endAt.toSQL()}, 'UTC')`),
          ),
        )
        .orderBy(runs.logId),
      (run, loop) => {
        loop.insertInto(schedulerFailures, {
          logId: run.column('log_id'),
          startedAt: plsqlExpr.call(
            'TIMESTAMP',
            'SYS_EXTRACT_UTC',
            run.column('actual_start_date'),
          ),
        })
      },
    )
    body.query(
      odbQuery()
        .updateTable(schedulerCollection)
        .set({
          watermark: endAt,
          possibleGapSince: odbOracle.caseWhen(
            cond.and([
              cond.isNull(schedulerCollection.possibleGapSince),
              cond.lt(
                watermark,
                new PlsqlExpression('TIMESTAMP', `${asOf.toSQL()} - INTERVAL '1' DAY`),
              ),
            ]),
            watermark,
            schedulerCollection.possibleGapSince,
            'TIMESTAMP',
          ),
        })
        .where(cond.eq(schedulerCollection.id, 1)),
    )
    body.commit()
    body.whenOthers((failed) => {
      failed.rollback('scheduler_collection_start')
      failed.raise()
    })
  })

  const listEmailParameters = {
    in: {
      ...searchPageInputs,
      address: odbType.string(240),
      recipient: odbType.string(240),
      userId: odbType.guid(),
      from: odbType.string(24),
      to: odbType.string(24),
      deliveredFrom: odbType.string(24),
      deliveredTo: odbType.string(24),
    },
    out: { items: odbType.resultset() },
  }
  const openEmailHistory = ({
    params: {
      after,
      limit,
      search,
      address,
      recipient,
      userId,
      from,
      to,
      deliveredFrom,
      deliveredTo,
      items,
    },
    body,
  }: ProcedureBuildContext<typeof listEmailParameters>) => {
    const { fromTimestamp, toTimestamp } = timestampRange(body, from, to, 'ADMIN_EMAIL')
    const { fromTimestamp: deliveredFromTimestamp, toTimestamp: deliveredToTimestamp } =
      timestampRange(body, deliveredFrom, deliveredTo, 'ADMIN_EMAIL', 'l_delivered')
    const candidate = emailsAddr.as('candidate')
    const recipients = (type: 'To' | 'Cc' | 'Bcc') =>
      new PlsqlExpression(
        'VARCHAR2',
        `(${odbQuery()
          .selectFrom(candidate)
          .select(
            new PlsqlExpression(
              'VARCHAR2',
              `LISTAGG(${candidate.addrAddr.toSQL()}, ', ' ON OVERFLOW TRUNCATE '...' WITH COUNT) WITHIN GROUP (ORDER BY ${candidate.addrAddr.toSQL()})`,
            ),
          )
          .where(
            cond.and([cond.eq(candidate.idEmail, emails.id), cond.eq(candidate.addrType, type)]),
          )
          .toSQL()})`,
      )
    const term = odbOracle.lower(odbOracle.trim(search))
    const addressTerm = odbOracle.lower(odbOracle.trim(address))
    const matchingAddress = odbQuery()
      .selectFrom(candidate)
      .select('1')
      .where(
        cond.and([
          cond.eq(candidate.idEmail, emails.id),
          cond.or(['To', 'Cc', 'Bcc'].map((type) => cond.eq(candidate.addrType, type))),
          cond.gt(odbOracle.instr(odbOracle.lower(candidate.addrAddr), addressTerm), 0),
        ]),
      )
    const matchingRecipient = odbQuery()
      .selectFrom(candidate)
      .select('1')
      .where(
        cond.and([
          cond.eq(candidate.idEmail, emails.id),
          cond.or(['To', 'Cc', 'Bcc'].map((type) => cond.eq(candidate.addrType, type))),
          cond.eq(odbOracle.lower(candidate.addrAddr), odbOracle.lower(odbOracle.trim(recipient))),
        ]),
      )
    const matchingUser = odbQuery()
      .selectFrom(emailsRefs)
      .select('1')
      .where(
        cond.and([
          cond.eq(emailsRefs.idEmail, emails.id),
          cond.eq(emailsRefs.entityType, 'auth.user'),
          cond.eq(emailsRefs.entityId, userId),
          cond.eq(emailsRefs.relationship, 'recipient'),
        ]),
      )
    body.openFor(
      items,
      odbQuery()
        .selectFrom(emails)
        .select([
          emails.id,
          emails.subject,
          emails.status,
          emails.created,
          emails.delivered,
          emails.attempts,
          emails.error,
        ])
        .selectAs(recipients('To'), resultField('toRecipients', 'string'))
        .selectAs(recipients('Cc'), resultField('ccRecipients', 'string'))
        .selectAs(recipients('Bcc'), resultField('bccRecipients', 'string'))
        .where(
          cond.or([
            cond.isNull(term),
            cond.gt(odbOracle.instr(odbOracle.lower(emails.subject), term), 0),
          ]),
        )
        .where({
          toSQL: () => `(${addressTerm.toSQL()} IS NULL OR EXISTS (${matchingAddress.toSQL()}))`,
        })
        .where({
          toSQL: () =>
            `(TRIM(${recipient.toSQL()}) IS NULL OR EXISTS (${matchingRecipient.toSQL()}))`,
        })
        .where({
          toSQL: () => `(${userId.toSQL()} IS NULL OR EXISTS (${matchingUser.toSQL()}))`,
        })
        .where(cond.or([cond.isNull(fromTimestamp), cond.gte(emails.created, fromTimestamp)]))
        .where(cond.or([cond.isNull(toTimestamp), cond.lte(emails.created, toTimestamp)]))
        .where(
          cond.or([
            cond.isNull(deliveredFromTimestamp),
            cond.gte(emails.delivered, deliveredFromTimestamp),
          ]),
        )
        .where(
          cond.or([
            cond.isNull(deliveredToTimestamp),
            cond.lte(emails.delivered, deliveredToTimestamp),
          ]),
        )
        .orderBy(emails.created, 'desc')
        .orderBy(emails.id, 'desc')
        .paginate({ cursor: after, limit }),
    )
  }
  const listEmails = pkg.proc('list_emails', listEmailParameters, openEmailHistory)
  defineService(listEmails, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/emails',
    summary: 'List email history filtered by subject, recipient address and timestamp intervals',
    query: {
      cursor: listEmails.parameters.after,
      limit: listEmails.parameters.limit,
      search: listEmails.parameters.search,
      address: listEmails.parameters.address,
      recipient: listEmails.parameters.recipient,
      userId: listEmails.parameters.userId,
      from: listEmails.parameters.from,
      to: listEmails.parameters.to,
      deliveredFrom: listEmails.parameters.deliveredFrom,
      deliveredTo: listEmails.parameters.deliveredTo,
    },
    response: { items: listEmails.parameters.items },
  })

  const listUserEmails = pkg.proc('list_user_emails', listEmailParameters, ({ params, body }) => {
    const { foundId } = body.variables({ foundId: odbType.guid() })
    body.query(findUserId(params.userId).into(foundId))
    openEmailHistory({ params, body })
    body.when('NO_DATA_FOUND', (missing) => missing.notFound('ADMIN_USER_NOT_FOUND'))
  })
  defineService(listUserEmails, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/users/:id/emails',
    summary: 'List emails explicitly associated with a user as a recipient',
    uri: { id: listUserEmails.parameters.userId },
    query: {
      cursor: listUserEmails.parameters.after,
      limit: listUserEmails.parameters.limit,
      search: listUserEmails.parameters.search,
      address: listUserEmails.parameters.address,
      recipient: listUserEmails.parameters.recipient,
      from: listUserEmails.parameters.from,
      to: listUserEmails.parameters.to,
      deliveredFrom: listUserEmails.parameters.deliveredFrom,
      deliveredTo: listUserEmails.parameters.deliveredTo,
    },
    response: { items: listUserEmails.parameters.items },
  })

  const getEmail = pkg.proc(
    'get_email',
    {
      in: { id: odbType.guid() },
      out: {
        emailId: odbType.guid(),
        subject: odbType.string(240),
        priority: odbType.number(),
        status: odbType.string(1),
        created: odbType.string(32),
        delivered: { ...odbType.string(32), nullable: true },
        attempts: odbType.number(),
        postponed: { ...odbType.string(32), nullable: true },
        error: { ...odbType.string(2000), nullable: true },
        bodyLength: odbType.number(),
        addresses: odbType.resultset(),
        attachments: odbType.resultset(),
        references: odbType.resultset(),
      },
    },
    ({
      params: {
        id,
        emailId,
        subject,
        priority,
        status,
        created,
        delivered,
        attempts,
        postponed,
        error,
        bodyLength,
        addresses,
        attachments,
        references,
      },
      body,
    }) => {
      const utcTimestamp = (column: { toSQL(): string }) =>
        new PlsqlExpression(
          'VARCHAR2',
          `TO_CHAR(${column.toSQL()}, 'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"')`,
        )
      body.query(
        odbQuery()
          .selectFrom(emails)
          .select([
            emails.id,
            emails.subject,
            emails.priority,
            emails.status,
            utcTimestamp(emails.created),
            utcTimestamp(emails.delivered),
            emails.attempts,
            utcTimestamp(emails.postponed),
            emails.error,
            odbDbmsLob.getLength(emails.content),
          ])
          .into(
            emailId,
            subject,
            priority,
            status,
            created,
            delivered,
            attempts,
            postponed,
            error,
            bodyLength,
          )
          .where(cond.eq(emails.id, id)),
      )
      body.openFor(
        addresses,
        odbQuery()
          .selectFrom(emailsAddr)
          .select([emailsAddr.addrType, emailsAddr.addrAddr, emailsAddr.addrName])
          .where(cond.eq(emailsAddr.idEmail, id))
          .orderBy(emailsAddr.addrType)
          .orderBy(emailsAddr.addrAddr),
      )
      const attachment = emailsAttc.as('a')
      const file = storageFiles.as('s')
      body.openFor(
        attachments,
        odbQuery()
          .selectFrom(attachment)
          .join(file, cond.eq(file.id, attachment.idStorage))
          .selectAs(file.fileName, file.fileName)
          .selectAs(file.fileSize, file.fileSize)
          .where(cond.eq(attachment.idEmail, id))
          .orderBy(attachment.idStorage),
      )
      body.openFor(
        references,
        odbQuery()
          .selectFrom(emailsRefs)
          .select([emailsRefs.entityType, emailsRefs.entityId, emailsRefs.relationship])
          .where(cond.eq(emailsRefs.idEmail, id))
          .orderBy(emailsRefs.entityType)
          .orderBy(emailsRefs.entityId)
          .orderBy(emailsRefs.relationship),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('ADMIN_EMAIL_NOT_FOUND'))
    },
  )
  defineService(getEmail, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/emails/:id',
    summary: 'Read email delivery metadata, addresses, attachments and entity references',
    uri: { id: getEmail.parameters.id },
    response: {
      id: getEmail.parameters.emailId,
      subject: getEmail.parameters.subject,
      priority: getEmail.parameters.priority,
      status: getEmail.parameters.status,
      created: getEmail.parameters.created,
      delivered: getEmail.parameters.delivered,
      attempts: getEmail.parameters.attempts,
      postponed: getEmail.parameters.postponed,
      error: getEmail.parameters.error,
      bodyLength: getEmail.parameters.bodyLength,
      addresses: getEmail.parameters.addresses,
      attachments: getEmail.parameters.attachments,
      references: getEmail.parameters.references,
    },
  })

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

  const listUsers = pkg.proc(
    'list_users',
    {
      in: {
        after: odbType.json(),
        limit: odbType.integer(),
        search: odbType.string(256),
      },
      out: { items: odbType.resultset() },
    },
    ({ params: { after, limit, search, items }, body }) => {
      const term = odbOracle.lower(odbOracle.trim(search))
      body.openFor(
        items,
        userQuery()
          .where(
            cond.or([
              cond.isNull(term),
              cond.gt(odbOracle.instr(odbOracle.lower(authUsers.username), term), 0),
              cond.gt(odbOracle.instr(odbOracle.lower(authUsers.displayName), term), 0),
            ]),
          )
          .orderBy(authUsers.id)
          .paginate({ cursor: after, limit }),
      )
    },
  )
  defineService(listUsers, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/users',
    summary: 'List users with case-insensitive username or display name search',
    query: {
      cursor: listUsers.parameters.after,
      limit: listUsers.parameters.limit,
      search: listUsers.parameters.search,
    },
    response: { items: listUsers.parameters.items },
  })

  const getUser = pkg.proc(
    'get_user',
    {
      in: { id: odbType.guid() },
      out: { items: odbType.resultset() },
    },
    ({ params: { id, items }, body }) => {
      const { foundId } = body.variables({ foundId: odbType.guid() })
      body.query(
        odbQuery()
          .selectFrom(authUsers)
          .select(authUsers.id)
          .into(foundId)
          .where(cond.eq(authUsers.id, id)),
      )
      body.openFor(items, userQuery().where(cond.eq(authUsers.id, id)))
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('ADMIN_USER_NOT_FOUND'))
    },
  )
  defineService(getUser, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/users/:id',
    summary: 'Read one user without credentials or authentication secrets',
    uri: { id: getUser.parameters.id },
    response: { items: getUser.parameters.items },
  })

  const listUserSessions = pkg.proc(
    'list_user_sessions',
    { in: { id: odbType.guid(), ...searchPageInputs }, out: { items: odbType.resultset() } },
    ({ params: { id, after, limit, search, items }, body }) => {
      const { foundId } = body.variables({ foundId: authUsers.id })
      const term = odbOracle.lower(odbOracle.trim(search))
      body.query(findUserId(id).into(foundId))
      body.openFor(
        items,
        odbAuth
          .listSessions(id)
          .where(
            cond.or([
              cond.isNull(term),
              cond.gt(odbOracle.instr(odbOracle.lower(authSessions.id), term), 0),
              cond.gt(odbOracle.instr(odbOracle.lower(authSessions.userAgent), term), 0),
              cond.gt(odbOracle.instr(odbOracle.lower(authSessions.ipAddress), term), 0),
            ]),
          )
          .orderBy(authSessions.id)
          .paginate({ cursor: after, limit }),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('ADMIN_USER_NOT_FOUND'))
    },
  )
  defineService(listUserSessions, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/users/:id/sessions',
    summary: 'List session metadata without refresh tokens',
    uri: { id: listUserSessions.parameters.id },
    query: {
      cursor: listUserSessions.parameters.after,
      limit: listUserSessions.parameters.limit,
      search: listUserSessions.parameters.search,
    },
    response: { items: listUserSessions.parameters.items },
  })

  const revokeUserSession = pkg.proc(
    'revoke_user_session',
    { in: { id: odbType.guid(), sessionId: odbType.guid(), actorId: odbType.guid() } },
    ({ params: { id, sessionId, actorId }, body }) => {
      body.savepoint('admin_mutation')
      body.ifThen(cond.isNull(sessionId), (invalid) => invalid.invalid('AUTH_SESSION_ID_REQUIRED'))
      body.call(odbAuth.revokeSessions(id, sessionId))
      requiredAudit(body, actorId, 'admin.user.sessions.revoke', 'user', id, 'session', sessionId)
    },
  )
  defineService(revokeUserSession, {
    auth: { roles: ['admin'] },
    auditAuthorization: {
      action: 'admin.user.sessions.revoke',
      targetType: 'user',
      targetParameter: 'id',
    },
    module: 'admin',
    basePath: '/admin',
    method: 'DELETE',
    path: '/users/:id/sessions/:sessionId',
    summary: 'Revoke one session belonging to a user',
    uri: { id: revokeUserSession.parameters.id, sessionId: revokeUserSession.parameters.sessionId },
    context: { userId: revokeUserSession.parameters.actorId },
    responseStatus: 204,
  })
  const revokeAllUserSessions = pkg.proc(
    'revoke_all_user_sessions',
    { in: { id: odbType.guid(), actorId: odbType.guid() } },
    ({ params: { id, actorId }, body }) => {
      body.savepoint('admin_mutation')
      body.call(odbAuth.revokeSessions(id, odbOracle.null()))
      requiredAudit(body, actorId, 'admin.user.sessions.revoke_all', 'user', id)
    },
  )
  defineService(revokeAllUserSessions, {
    auth: { roles: ['admin'] },
    auditAuthorization: {
      action: 'admin.user.sessions.revoke_all',
      targetType: 'user',
      targetParameter: 'id',
    },
    module: 'admin',
    basePath: '/admin',
    method: 'DELETE',
    path: '/users/:id/sessions',
    summary: 'Revoke all sessions belonging to a user',
    uri: { id: revokeAllUserSessions.parameters.id },
    context: { userId: revokeAllUserSessions.parameters.actorId },
    responseStatus: 204,
  })

  const listUserIdentities = pkg.proc(
    'list_user_identities',
    { in: { id: odbType.guid(), ...searchPageInputs }, out: { items: odbType.resultset() } },
    ({ params: { id, after, limit, search, items }, body }) => {
      const { foundId } = body.variables({ foundId: authUsers.id })
      const term = odbOracle.lower(odbOracle.trim(search))
      body.query(findUserId(id).into(foundId))
      body.openFor(
        items,
        odbQuery()
          .selectFrom(authIdentities)
          .select([
            authIdentities.id,
            authIdentities.issuer,
            authIdentities.subject,
            authIdentities.createdAt,
          ])
          .selectAs(
            odbOracle.caseWhen(
              cond.eq(authIdentities.issuer, 'https://accounts.google.com'),
              odbLiteral('google'),
              authIdentities.issuer,
              'VARCHAR2',
            ),
            resultField('provider', 'string', { nullable: false }),
          )
          .selectAs(odbLiteral('linked'), resultField('linkStatus', 'string', { nullable: false }))
          .where(cond.eq(authIdentities.userId, id))
          .where(
            cond.or([
              cond.isNull(term),
              cond.gt(odbOracle.instr(odbOracle.lower(authIdentities.issuer), term), 0),
              cond.gt(odbOracle.instr(odbOracle.lower(authIdentities.subject), term), 0),
            ]),
          )
          .orderBy(authIdentities.id)
          .paginate({ cursor: after, limit }),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('ADMIN_USER_NOT_FOUND'))
    },
  )
  defineService(listUserIdentities, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/users/:id/identities',
    summary: 'List linked authentication identities without credentials',
    uri: { id: listUserIdentities.parameters.id },
    query: {
      cursor: listUserIdentities.parameters.after,
      limit: listUserIdentities.parameters.limit,
      search: listUserIdentities.parameters.search,
    },
    response: { items: listUserIdentities.parameters.items },
  })
  const unlinkUserIdentity = pkg.proc(
    'unlink_user_identity',
    { in: { id: odbType.guid(), identityId: odbType.guid(), actorId: odbType.guid() } },
    ({ params: { id, identityId, actorId }, body }) => {
      body.savepoint('admin_mutation')
      body.call(odbAuth.unlinkIdentity(id, identityId))
      requiredAudit(body, actorId, 'admin.user.identity.unlink', 'user', id, 'identity', identityId)
    },
  )
  defineService(unlinkUserIdentity, {
    auth: { roles: ['admin'] },
    auditAuthorization: {
      action: 'admin.user.identity.unlink',
      targetType: 'user',
      targetParameter: 'id',
    },
    module: 'admin',
    basePath: '/admin',
    method: 'DELETE',
    path: '/users/:id/identities/:identityId',
    summary: 'Unlink an identity while preserving a usable authentication method',
    uri: {
      id: unlinkUserIdentity.parameters.id,
      identityId: unlinkUserIdentity.parameters.identityId,
    },
    context: { userId: unlinkUserIdentity.parameters.actorId },
    responseStatus: 204,
  })

  const protectLastAdmin = pkg.proc(
    'protect_last_admin',
    { in: { id: odbType.guid() } },
    ({ params: { id }, body }) => {
      const { lockedRole, targetCount, otherCount } = body.variables({
        lockedRole: authRoles.role,
        targetCount: odbType.integer(),
        otherCount: odbType.integer(),
      })
      const users = authUsers.as('u')
      const grants = authUserRoles.as('ur')
      const startedAdmins = () =>
        odbQuery()
          .selectFrom(grants)
          .join(users, cond.eq(users.id, grants.userId))
          .select('COUNT(*)')
          .where(
            cond.and([
              cond.eq(grants.role, 'admin'),
              cond.eq(users.enabled, true),
              cond.lte(grants.validFrom, odbOracle.utcNow()),
            ]),
          )

      body.query(
        odbQuery()
          .selectFrom(authRoles)
          .select(authRoles.role)
          .into(lockedRole)
          .where(cond.eq(authRoles.role, 'admin'))
          .forUpdate(),
      )
      body.query(
        startedAdmins()
          .into(targetCount)
          .where(cond.eq(users.id, id))
          .where(
            cond.or([cond.isNull(grants.validTo), cond.gt(grants.validTo, odbOracle.utcNow())]),
          ),
      )
      body.ifThen(cond.gt(targetCount, 0), (target) => {
        target.query(
          startedAdmins()
            .into(otherCount)
            .where(cond.ne(users.id, id))
            .where(cond.isNull(grants.validTo)),
        )
        target.ifThen(cond.eq(otherCount, 0), (last) => last.conflict('ADMIN_LAST_ADMIN'))
      })
    },
  )

  const setUserEnabled = pkg.proc(
    'set_user_enabled',
    {
      in: { id: odbType.guid(), actorId: odbType.guid(), enabled: odbType.boolean() },
      out: { items: odbType.resultset() },
    },
    ({ params: { id, actorId, enabled, items }, body }) => {
      const { currentEnabled, requestedEnabled } = body.variables({
        currentEnabled: authUsers.enabled,
        requestedEnabled: odbType.number(),
      })
      body.savepoint('admin_mutation')
      body.ifThen(cond.isNull(enabled), (invalid) => invalid.invalid('ADMIN_USER_STATUS_INVALID'))
      body.ifThen(cond.and([cond.eq(id, actorId), cond.eq(enabled, false)]), (forbidden) =>
        forbidden.forbidden('ADMIN_SELF_DISABLE_FORBIDDEN'),
      )
      body.ifThen(cond.eq(enabled, false), (disable) => disable.call(protectLastAdmin.invoke(id)))
      body.ifThen(
        cond.eq(enabled, true),
        (enable) => enable.set(requestedEnabled, 1),
        (disable) => disable.set(requestedEnabled, 0),
      )
      body.query(
        odbQuery()
          .selectFrom(authUsers)
          .select(authUsers.enabled)
          .into(currentEnabled)
          .where(cond.eq(authUsers.id, id))
          .forUpdate(),
      )
      body.ifThen(cond.ne(currentEnabled, requestedEnabled), (changed) => {
        changed.query(
          odbQuery()
            .updateTable(authUsers)
            .set({ enabled: requestedEnabled, updatedAt: odbOracle.utcNow() })
            .where(cond.eq(authUsers.id, id)),
        )
        changed.ifThen(cond.eq(enabled, false), (disabled) => {
          disabled.query(
            odbQuery()
              .updateTable(authUsers)
              .set({ tokenVersion: plsqlExpr.add(authUsers.tokenVersion, 1) })
              .where(cond.eq(authUsers.id, id)),
          )
          disabled.query(
            odbQuery()
              .updateTable(authSessions)
              .set({ revokedAt: odbOracle.utcNow() })
              .where(
                cond.and([cond.eq(authSessions.userId, id), cond.isNull(authSessions.revokedAt)]),
              ),
          )
        })
        changed.ifThen(
          cond.eq(enabled, true),
          (enable) =>
            requiredAudit(
              enable,
              actorId,
              'admin.user.status',
              'user',
              id,
              'status',
              odbLiteral('enabled'),
            ),
          (disable) =>
            requiredAudit(
              disable,
              actorId,
              'admin.user.status',
              'user',
              id,
              'status',
              odbLiteral('disabled'),
            ),
        )
      })
      body.openFor(items, userQuery().where(cond.eq(authUsers.id, id)))
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('ADMIN_USER_NOT_FOUND'))
    },
  )
  defineService(setUserEnabled, {
    auth: { roles: ['admin'] },
    auditAuthorization: { action: 'admin.user.status', targetType: 'user', targetParameter: 'id' },
    module: 'admin',
    basePath: '/admin',
    method: 'PUT',
    path: '/users/:id/status',
    summary: 'Enable or disable a user; disabling revokes sessions and cannot target yourself',
    uri: { id: setUserEnabled.parameters.id },
    context: { userId: setUserEnabled.parameters.actorId },
    body: { enabled: setUserEnabled.parameters.enabled },
    response: { items: setUserEnabled.parameters.items },
  })

  const listRoles = pkg.proc(
    'list_roles',
    {
      in: searchPageInputs,
      out: { items: odbType.resultset() },
    },
    ({ params: { after, limit, search, items }, body }) => {
      const term = odbOracle.lower(odbOracle.trim(search))
      body.openFor(
        items,
        odbQuery()
          .selectFrom(authRoles)
          .select([authRoles.role, authRoles.description])
          .where(
            cond.or([
              cond.isNull(term),
              cond.gt(odbOracle.instr(odbOracle.lower(authRoles.role), term), 0),
              cond.gt(odbOracle.instr(odbOracle.lower(authRoles.description), term), 0),
            ]),
          )
          .orderBy(authRoles.role)
          .paginate({ cursor: after, limit }),
      )
    },
  )
  defineService(listRoles, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/roles',
    summary: 'List roles with case-insensitive role name or description search',
    query: {
      cursor: listRoles.parameters.after,
      limit: listRoles.parameters.limit,
      search: listRoles.parameters.search,
    },
    response: { items: listRoles.parameters.items },
  })

  const getRole = pkg.proc(
    'get_role',
    { in: { role: authRoles.role }, out: { items: odbType.resultset() } },
    ({ params: { role, items }, body }) => {
      const { foundRole } = body.variables({ foundRole: authRoles.role })
      body.query(
        odbQuery()
          .selectFrom(authRoles)
          .select(authRoles.role)
          .into(foundRole)
          .where(cond.eq(authRoles.role, role)),
      )
      body.openFor(
        items,
        odbQuery()
          .selectFrom(authRoles)
          .select([authRoles.role, authRoles.description])
          .where(cond.eq(authRoles.role, role)),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('ADMIN_ROLE_NOT_FOUND'))
    },
  )
  defineService(getRole, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/roles/:role',
    summary: 'Read a role definition',
    uri: { role: getRole.parameters.role },
    response: { items: getRole.parameters.items },
  })

  const listRoleUsers = pkg.proc(
    'list_role_users',
    { in: { role: authRoles.role, ...searchPageInputs }, out: { items: odbType.resultset() } },
    ({ params: { role, after, limit, search, items }, body }) => {
      const { foundRole } = body.variables({ foundRole: authRoles.role })
      body.query(
        odbQuery()
          .selectFrom(authRoles)
          .select(authRoles.role)
          .into(foundRole)
          .where(cond.eq(authRoles.role, role)),
      )
      const grants = authUserRoles.as('ur')
      const catalogUser = { toSQL: () => `${authUsers.name}.${authUsers.id.name}` }
      const grantQuery = () =>
        odbQuery()
          .selectFrom(grants)
          .where(cond.and([cond.eq(grants.userId, catalogUser), cond.eq(grants.role, role)]))
      const grantValue = (value: PlsqlRenderable) => ({
        toSQL: () => `(${grantQuery().select(value).toSQL()})`,
      })
      const term = odbOracle.lower(odbOracle.trim(search))
      const status = odbOracle.caseWhen(
        cond.gt(grants.validFrom, odbOracle.utcNow()),
        odbLiteral('scheduled'),
        odbOracle.caseWhen(
          cond.and([cond.isNotNull(grants.validTo), cond.lte(grants.validTo, odbOracle.utcNow())]),
          odbLiteral('expired'),
          odbLiteral('active'),
          'VARCHAR2',
        ),
        'VARCHAR2',
      )
      body.openFor(
        items,
        odbQuery()
          .selectFrom(authUsers)
          .select([authUsers.id, authUsers.username, authUsers.displayName])
          .selectAs(
            grantValue(grants.validFrom),
            resultField('validFrom', 'timestamp', { nullable: false }),
          )
          .selectAs(grantValue(grants.validTo), resultField('validTo', 'timestamp'))
          .selectAs(
            grantValue(status),
            resultField('assignmentStatus', 'string', { nullable: false }),
          )
          .where(cond.eq(authUsers.enabled, true))
          .where({ toSQL: () => `EXISTS (${grantQuery().select('1').toSQL()})` })
          .where(
            cond.or([
              cond.isNull(term),
              cond.gt(odbOracle.instr(odbOracle.lower(authUsers.username), term), 0),
              cond.gt(odbOracle.instr(odbOracle.lower(authUsers.displayName), term), 0),
            ]),
          )
          .orderBy(authUsers.id)
          .paginate({ cursor: after, limit }),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('ADMIN_ROLE_NOT_FOUND'))
    },
  )
  defineService(listRoleUsers, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/roles/:role/users',
    summary: 'List enabled users assigned to a role, including inactive assignments',
    uri: { role: listRoleUsers.parameters.role },
    query: {
      cursor: listRoleUsers.parameters.after,
      limit: listRoleUsers.parameters.limit,
      search: listRoleUsers.parameters.search,
    },
    response: { items: listRoleUsers.parameters.items },
  })

  const listAvailableRoleUsers = pkg.proc(
    'list_available_role_users',
    { in: { role: authRoles.role, ...searchPageInputs }, out: { items: odbType.resultset() } },
    ({ params: { role, after, limit, search, items }, body }) => {
      const { foundRole } = body.variables({ foundRole: authRoles.role })
      body.query(
        odbQuery()
          .selectFrom(authRoles)
          .select(authRoles.role)
          .into(foundRole)
          .where(cond.eq(authRoles.role, role)),
      )
      const term = odbOracle.lower(odbOracle.trim(search))
      const grants = authUserRoles.as('ur')
      const catalogUser = { toSQL: () => `${authUsers.name}.${authUsers.id.name}` }
      const existing = odbQuery()
        .selectFrom(grants)
        .select('1')
        .where(cond.and([cond.eq(grants.userId, catalogUser), cond.eq(grants.role, role)]))
      body.openFor(
        items,
        odbQuery()
          .selectFrom(authUsers)
          .select([authUsers.id, authUsers.username, authUsers.displayName])
          .where(cond.eq(authUsers.enabled, true))
          .where({ toSQL: () => `NOT EXISTS (${existing.toSQL()})` })
          .where(
            cond.or([
              cond.isNull(term),
              cond.gt(odbOracle.instr(odbOracle.lower(authUsers.username), term), 0),
              cond.gt(odbOracle.instr(odbOracle.lower(authUsers.displayName), term), 0),
            ]),
          )
          .orderBy(authUsers.id)
          .paginate({ cursor: after, limit }),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('ADMIN_ROLE_NOT_FOUND'))
    },
  )
  defineService(listAvailableRoleUsers, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/roles/:role/users/available',
    summary: 'Search enabled users without an assignment to this role',
    uri: { role: listAvailableRoleUsers.parameters.role },
    query: {
      cursor: listAvailableRoleUsers.parameters.after,
      limit: listAvailableRoleUsers.parameters.limit,
      search: listAvailableRoleUsers.parameters.search,
    },
    response: { items: listAvailableRoleUsers.parameters.items },
  })

  const listUserRoles = pkg.proc(
    'list_user_roles',
    { in: { id: odbType.guid(), ...searchPageInputs }, out: { items: odbType.resultset() } },
    ({ params: { id, after, limit, search, items }, body }) => {
      const { foundId } = body.variables({ foundId: authUsers.id })
      body.query(findUserId(id).into(foundId))
      const term = odbOracle.lower(odbOracle.trim(search))
      body.openFor(
        items,
        odbQuery()
          .selectFrom(authUserRoles)
          .select([
            authUserRoles.userId,
            authUserRoles.role,
            authUserRoles.validFrom,
            authUserRoles.validTo,
          ])
          .where(
            cond.and([
              cond.eq(authUserRoles.userId, id),
              cond.or([
                cond.isNull(term),
                cond.gt(odbOracle.instr(odbOracle.lower(authUserRoles.role), term), 0),
              ]),
            ]),
          )
          .orderBy(authUserRoles.userId)
          .orderBy(authUserRoles.role)
          .paginate({ cursor: after, limit }),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('ADMIN_USER_NOT_FOUND'))
    },
  )
  defineService(listUserRoles, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/users/:id/roles',
    summary: 'List a user’s role assignments and their validity dates',
    uri: { id: listUserRoles.parameters.id },
    query: {
      cursor: listUserRoles.parameters.after,
      limit: listUserRoles.parameters.limit,
      search: listUserRoles.parameters.search,
    },
    response: { items: listUserRoles.parameters.items },
  })

  const listAvailableUserRoles = pkg.proc(
    'list_available_user_roles',
    { in: { id: odbType.guid(), ...searchPageInputs }, out: { items: odbType.resultset() } },
    ({ params: { id, after, limit, search, items }, body }) => {
      const { foundId } = body.variables({ foundId: authUsers.id })
      body.query(findUserId(id).into(foundId))
      const term = odbOracle.lower(odbOracle.trim(search))
      const grants = authUserRoles.as('ur')
      const catalogRole = { toSQL: () => `${authRoles.name}.${authRoles.role.name}` }
      const existing = odbQuery()
        .selectFrom(grants)
        .select('1')
        .where(cond.and([cond.eq(grants.userId, id), cond.eq(grants.role, catalogRole)]))
      body.openFor(
        items,
        odbQuery()
          .selectFrom(authRoles)
          .select([authRoles.role, authRoles.description])
          .where({ toSQL: () => `NOT EXISTS (${existing.toSQL()})` })
          .where(
            cond.or([
              cond.isNull(term),
              cond.gt(odbOracle.instr(odbOracle.lower(authRoles.role), term), 0),
              cond.gt(odbOracle.instr(odbOracle.lower(authRoles.description), term), 0),
            ]),
          )
          .orderBy(authRoles.role)
          .paginate({ cursor: after, limit }),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('ADMIN_USER_NOT_FOUND'))
    },
  )
  defineService(listAvailableUserRoles, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/users/:id/roles/available',
    summary: 'Search for roles not already assigned to this user',
    uri: { id: listAvailableUserRoles.parameters.id },
    query: {
      cursor: listAvailableUserRoles.parameters.after,
      limit: listAvailableUserRoles.parameters.limit,
      search: listAvailableUserRoles.parameters.search,
    },
    response: { items: listAvailableUserRoles.parameters.items },
  })

  const setUserRole = pkg.proc(
    'set_user_role',
    {
      in: {
        id: odbType.guid(),
        actorId: odbType.guid(),
        role: authRoles.role,
        assigned: odbType.boolean(),
      },
    },
    ({ params: { id, actorId, role, assigned }, body }) => {
      const { foundId, roleCount } = body.variables({
        foundId: authUsers.id,
        roleCount: odbType.integer(),
      })
      body.savepoint('admin_mutation')
      body.ifThen(cond.or([cond.isNull(odbOracle.trim(role)), cond.isNull(assigned)]), (invalid) =>
        invalid.invalid('ADMIN_USER_ROLE_INVALID'),
      )
      body.ifThen(
        cond.and([cond.eq(id, actorId), cond.eq(role, 'admin'), cond.eq(assigned, false)]),
        (forbidden) => forbidden.forbidden('ADMIN_SELF_ROLE_REMOVAL_FORBIDDEN'),
      )
      body.ifThen(cond.and([cond.eq(role, 'admin'), cond.eq(assigned, false)]), (remove) =>
        remove.call(protectLastAdmin.invoke(id)),
      )
      body.query(findUserId(id).into(foundId).forUpdate())
      body.ifThen(
        cond.eq(assigned, true),
        (add) => {
          add.query(
            odbQuery()
              .selectFrom(authRoles)
              .select('COUNT(*)')
              .into(roleCount)
              .where(cond.eq(authRoles.role, role)),
          )
          add.ifThen(cond.eq(roleCount, 0), (missing) => missing.notFound('ADMIN_ROLE_NOT_FOUND'))
          add.query(
            odbQuery()
              .mergeInto(authUserRoles.as('target'))
              .using({ userId: id, role }, 'source')
              .on((target, source) =>
                cond.and([
                  cond.eq(target.userId, source.userId),
                  cond.eq(target.role, source.role),
                ]),
              )
              .whenNotMatched({ userId: id, role }),
          )
        },
        (remove) => remove.call(odbAuth.role.revoke(id, role)),
      )
      body.ifThen(
        cond.eq(assigned, true),
        (added) =>
          requiredAudit(added, actorId, 'admin.user.role', 'user', id, 'role.assign', role),
        (removed) =>
          requiredAudit(removed, actorId, 'admin.user.role', 'user', id, 'role.remove', role),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('ADMIN_USER_NOT_FOUND'))
    },
  )
  defineService(setUserRole, {
    auth: { roles: ['admin'] },
    auditAuthorization: { action: 'admin.user.role', targetType: 'user', targetParameter: 'id' },
    module: 'admin',
    basePath: '/admin',
    method: 'PUT',
    path: '/users/:id/roles',
    summary: 'Add or remove a role assignment without changing existing validity dates',
    uri: { id: setUserRole.parameters.id },
    context: { userId: setUserRole.parameters.actorId },
    body: { role: setUserRole.parameters.role, assigned: setUserRole.parameters.assigned },
    responseStatus: 204,
  })

  const listSettings = pkg.proc(
    'list_settings',
    { in: searchPageInputs, out: { items: odbType.resultset() } },
    ({ params: { after, limit, search, items }, body }) => {
      const term = odbOracle.lower(odbOracle.trim(search))
      body.openFor(
        items,
        odbQuery()
          .selectFrom(settingsStore)
          .select([
            settingsStore.id,
            settingsStore.secret,
            settingsStore.readonly,
            settingsStore.meta,
          ])
          .selectAs(
            odbOracle.caseWhen(
              cond.eq(settingsStore.secret, 'N'),
              settingsStore.value,
              odbOracle.toClob('NULL'),
              'CLOB',
            ),
            settingsStore.value,
          )
          .where(
            cond.or([
              cond.isNull(term),
              cond.gt(odbOracle.instr(odbOracle.lower(settingsStore.id), term), 0),
            ]),
          )
          .orderBy(settingsStore.id)
          .paginate({ cursor: after, limit }),
      )
    },
  )
  defineService(listSettings, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/settings',
    summary: 'List settings by ID with JSON metadata without returning secret values',
    query: {
      cursor: listSettings.parameters.after,
      limit: listSettings.parameters.limit,
      search: listSettings.parameters.search,
    },
    response: { items: listSettings.parameters.items },
  })

  const updateSetting = pkg.proc(
    'update_setting',
    { in: { id: odbSettings.types.id, value: odbSettings.types.value, actorId: odbType.guid() } },
    ({ params: { id, value, actorId }, body }) => {
      body.savepoint('admin_mutation')
      body.call(odbSettings.updateValue(id, value))
      requiredAudit(body, actorId, 'admin.setting.update', 'setting', id)
    },
  )
  defineService(updateSetting, {
    auth: { roles: ['admin'] },
    auditAuthorization: {
      action: 'admin.setting.update',
      targetType: 'setting',
      targetParameter: 'id',
    },
    module: 'admin',
    basePath: '/admin',
    method: 'PUT',
    path: '/settings/:id',
    summary: 'Update an existing setting without returning its value',
    uri: { id: updateSetting.parameters.id },
    context: { userId: updateSetting.parameters.actorId },
    body: { value: updateSetting.parameters.value },
    responseStatus: 204,
  })

  const listUserAudit = pkg.proc(
    'list_user_audit',
    {
      in: {
        id: odbType.guid(),
        ...searchPageInputs,
        severity: odbType.string(64),
        from: odbType.string(24),
        to: odbType.string(24),
        messageType: odbType.string(255),
      },
      out: { items: odbType.resultset() },
    },
    ({ params: { id, after, limit, search, severity, from, to, messageType, items }, body }) => {
      const { foundId, fromTimestamp, toTimestamp } = body.variables({
        foundId: authUsers.id,
        fromTimestamp: odbType.timestamp(),
        toTimestamp: odbType.timestamp(),
      })
      body.query(findUserId(id).into(foundId))
      body.ifThen(
        cond.and([
          cond.isNotNull(severity),
          cond.not(cond.regexpLike(severity, '^(ERROR|WARN|INFO)(,(ERROR|WARN|INFO))*$')),
        ]),
        (invalid) => invalid.invalid('ADMIN_AUDIT_SEVERITY_INVALID'),
      )
      body.block((dates) => {
        for (const [value, target] of [
          [from, fromTimestamp],
          [to, toTimestamp],
        ] as const) {
          dates.ifThen(
            cond.and([
              cond.isNotNull(value),
              cond.not(
                cond.regexpLike(
                  value,
                  '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$',
                ),
              ),
            ]),
            (invalid) => invalid.invalid('ADMIN_AUDIT_DATE_INVALID'),
          )
          dates.set(
            target,
            plsqlExpr.call(
              'TIMESTAMP',
              'TO_TIMESTAMP',
              value,
              odbLiteral('FXYYYY-MM-DD"T"HH24:MI:SS.FF3"Z"'),
            ),
          )
        }
        dates.whenOthers((invalid) => invalid.invalid('ADMIN_AUDIT_DATE_INVALID'))
      })
      body.ifThen(cond.gt(fromTimestamp, toTimestamp), (invalid) =>
        invalid.invalid('ADMIN_AUDIT_INTERVAL_INVALID'),
      )
      const term = odbOracle.lower(odbOracle.trim(search))
      const type = odbOracle.lower(odbOracle.trim(messageType))
      body.openFor(
        items,
        odbQuery()
          .selectFrom(auditLogs)
          .select([
            auditLogs.id,
            auditLogs.observedTimestamp,
            auditLogs.eventTimestamp,
            auditLogs.severityText,
            auditLogs.eventName,
            auditLogs.body,
            auditLogs.userId,
            auditLogs.targetUserId,
            auditLogs.attributes,
          ])
          .where(
            cond.and([
              cond.or([cond.eq(auditLogs.userId, id), cond.eq(auditLogs.targetUserId, id)]),
              cond.or([
                cond.isNull(severity),
                cond.gt(
                  odbOracle.instr(
                    plsqlExpr.concat(',', severity, ','),
                    plsqlExpr.concat(',', auditLogs.severityText, ','),
                  ),
                  0,
                ),
              ]),
              cond.or([
                cond.isNull(fromTimestamp),
                cond.gte(auditLogs.eventTimestamp, fromTimestamp),
              ]),
              cond.or([cond.isNull(toTimestamp), cond.lte(auditLogs.eventTimestamp, toTimestamp)]),
              cond.or([
                cond.isNull(type),
                cond.gt(odbOracle.instr(odbOracle.lower(auditLogs.eventName), type), 0),
              ]),
              cond.or([
                cond.isNull(term),
                cond.gt(odbOracle.instr(odbOracle.lower(auditLogs.body), term), 0),
              ]),
            ]),
          )
          .orderBy(auditLogs.observedTimestamp, 'desc')
          .orderBy(auditLogs.id, 'desc')
          .paginate({ cursor: after, limit }),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('ADMIN_USER_NOT_FOUND'))
    },
  )
  defineService(listUserAudit, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/users/:id/audit',
    summary: 'List activity by or affecting a user, filtered before cursor pagination',
    uri: { id: listUserAudit.parameters.id },
    query: {
      cursor: listUserAudit.parameters.after,
      limit: listUserAudit.parameters.limit,
      search: listUserAudit.parameters.search,
      severity: listUserAudit.parameters.severity,
      from: listUserAudit.parameters.from,
      to: listUserAudit.parameters.to,
      messageType: listUserAudit.parameters.messageType,
    },
    response: { items: listUserAudit.parameters.items },
  })

  // Describe the inline query's row shape for typed keyset pagination.
  const auditEvents = odbTable('audit_events', (t) => ({
    id: t.guid().primaryKey(),
    observedTimestamp: t.timestamp().notNull(),
    eventTimestamp: t.timestamp().notNull(),
    severityText: t.string(30).notNull(),
    eventName: t.string(255),
    body: t.string(2000).notNull(),
    userId: t.string(255),
    targetUserId: t.string(255),
    targetType: t.string(255),
    targetId: t.string(255),
    eventOutcome: t.string(255),
    attributes: t.json(),
    username: t.string(128),
    displayName: t.string(256),
  }))

  function auditEventsQuery() {
    const logs = auditLogs.as('logs')
    const actor = authUsers.as('actor')
    const target = authUsers.as('target')
    const hasActor = cond.isNotNull(actor.id)
    return odbQuery()
      .selectFrom(logs)
      .leftJoin(actor, cond.eq(actor.id, logs.userId))
      .leftJoin(target, cond.eq(target.id, logs.targetUserId))
      .select([
        logs.id,
        logs.observedTimestamp,
        logs.eventTimestamp,
        logs.severityText,
        logs.eventName,
        logs.body,
        logs.userId,
        logs.targetUserId,
        logs.targetType,
        logs.targetId,
        logs.eventOutcome,
        logs.attributes,
      ])
      .selectAs(
        odbOracle.caseWhen(hasActor, actor.username, target.username, 'VARCHAR2'),
        actor.username,
      )
      .selectAs(
        odbOracle.caseWhen(hasActor, actor.displayName, target.displayName, 'VARCHAR2'),
        actor.displayName,
      )
  }

  const listAudit = pkg.proc(
    'list_audit',
    {
      in: {
        after: odbType.json(),
        limit: odbType.integer(),
        search: odbType.string(256),
        severity: odbType.string(64),
        from: odbType.string(24),
        to: odbType.string(24),
        messageType: odbType.string(255),
        userId: odbType.guid(),
        actorId: odbType.guid(),
        targetType: odbType.string(255),
        targetId: odbType.string(255),
        outcome: odbType.string(30),
      },
      out: { items: odbType.resultset() },
    },
    ({
      params: {
        after,
        limit,
        userId,
        actorId,
        targetType,
        targetId,
        outcome,
        severity,
        from,
        to,
        messageType,
        search,
        items,
      },
      body,
    }) => {
      body.ifThen(
        cond.and([
          cond.isNotNull(severity),
          cond.not(cond.regexpLike(severity, '^(ERROR|WARN|INFO)(,(ERROR|WARN|INFO))*$')),
        ]),
        (invalid) => invalid.invalid('ADMIN_AUDIT_SEVERITY_INVALID'),
      )
      const { fromTimestamp, toTimestamp } = timestampRange(body, from, to, 'ADMIN_AUDIT')
      const term = odbOracle.lower(odbOracle.trim(search))
      const type = odbOracle.lower(odbOracle.trim(messageType))
      const page = odbQuery()
        .selectFromSubquery(auditEvents, auditEventsQuery())
        .where(
          cond.and([
            cond.or([
              cond.isNull(userId),
              cond.eq(auditEvents.userId, userId),
              cond.eq(auditEvents.targetUserId, userId),
            ]),
            cond.or([cond.isNull(actorId), cond.eq(auditEvents.userId, actorId)]),
            cond.or([cond.isNull(targetType), cond.eq(auditEvents.targetType, targetType)]),
            cond.or([cond.isNull(targetId), cond.eq(auditEvents.targetId, targetId)]),
            cond.or([cond.isNull(outcome), cond.eq(auditEvents.eventOutcome, outcome)]),
            cond.or([
              cond.isNull(severity),
              cond.gt(
                odbOracle.instr(
                  plsqlExpr.concat(',', severity, ','),
                  plsqlExpr.concat(',', auditEvents.severityText, ','),
                ),
                0,
              ),
            ]),
            cond.or([
              cond.isNull(fromTimestamp),
              cond.gte(auditEvents.eventTimestamp, fromTimestamp),
            ]),
            cond.or([cond.isNull(toTimestamp), cond.lte(auditEvents.eventTimestamp, toTimestamp)]),
            cond.or([
              cond.isNull(type),
              cond.gt(odbOracle.instr(odbOracle.lower(auditEvents.eventName), type), 0),
            ]),
            cond.or([
              cond.isNull(term),
              cond.gt(odbOracle.instr(odbOracle.lower(auditEvents.body), term), 0),
            ]),
          ]),
        )
        .orderBy(auditEvents.observedTimestamp, 'desc')
        .orderBy(auditEvents.id, 'desc')
        .paginate({ cursor: after, limit })
      body.openFor(items, page)
    },
  )
  defineService(listAudit, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/audit/events',
    summary: 'List global audit activity, optionally filtered by actor or affected user',
    query: {
      cursor: listAudit.parameters.after,
      limit: listAudit.parameters.limit,
      severity: listAudit.parameters.severity,
      search: listAudit.parameters.search,
      from: listAudit.parameters.from,
      to: listAudit.parameters.to,
      messageType: listAudit.parameters.messageType,
      userId: listAudit.parameters.userId,
      actorId: listAudit.parameters.actorId,
      targetType: listAudit.parameters.targetType,
      targetId: listAudit.parameters.targetId,
      outcome: listAudit.parameters.outcome,
    },
    response: { items: listAudit.parameters.items },
  })

  const listJobs = pkg.proc(
    'list_jobs',
    { in: searchPageInputs, out: { items: odbType.resultset() } },
    ({ params: { after, limit, search, items }, body }) => {
      const term = odbOracle.lower(odbOracle.trim(search))
      body.openFor(
        items,
        odbQuery()
          .selectFrom(schedulerJobs)
          .select([
            schedulerJobs.jobName,
            schedulerJobs.enabled,
            schedulerJobs.state,
            schedulerJobs.scheduleName,
            schedulerJobs.repeatInterval,
            schedulerJobs.comments,
          ])
          .where(
            cond.and([
              cond.isNull(schedulerJobs.jobSubname),
              cond.or([
                cond.isNull(term),
                cond.gt(odbOracle.instr(odbOracle.lower(schedulerJobs.jobName), term), 0),
              ]),
            ]),
          )
          .orderBy(schedulerJobs.jobName)
          .paginate({ cursor: after, limit }),
      )
    },
  )
  defineService(listJobs, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/jobs',
    summary: 'List schema-owned Scheduler jobs',
    query: {
      cursor: listJobs.parameters.after,
      limit: listJobs.parameters.limit,
      search: listJobs.parameters.search,
    },
    response: { items: listJobs.parameters.items },
  })

  const listJobHistory = pkg.proc(
    'list_job_history',
    {
      in: { name: odbType.string(128), after: odbType.json(), limit: odbType.integer() },
      out: { items: odbType.resultset() },
    },
    ({ params: { name, after, limit, items }, body }) => {
      body.openFor(
        items,
        odbQuery()
          .selectFrom(schedulerRuns)
          .select([
            schedulerRuns.logId,
            schedulerRuns.jobName,
            schedulerRuns.status,
            schedulerRuns.errors,
            schedulerRuns.output,
          ])
          .selectAs(
            plsqlExpr.call('TIMESTAMP', 'SYS_EXTRACT_UTC', schedulerRuns.actualStartDate),
            schedulerRuns.actualStartDate,
          )
          .selectAs(
            plsqlExpr.call('VARCHAR2', 'TO_CHAR', schedulerRuns.runDuration),
            schedulerRuns.runDuration,
          )
          .where(cond.eq(schedulerRuns.jobName, name))
          .orderBy(schedulerRuns.logId, 'desc')
          .paginate({ cursor: after, limit }),
      )
    },
  )
  defineService(listJobHistory, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/jobs/:name/history',
    summary: 'List Scheduler runs for one schema-owned job',
    uri: { name: listJobHistory.parameters.name },
    query: { cursor: listJobHistory.parameters.after, limit: listJobHistory.parameters.limit },
    response: { items: listJobHistory.parameters.items },
  })

  for (const action of ['enable', 'disable', 'run'] as const) {
    const operation = pkg.proc(
      `${action}_job`,
      {
        in: { name: odbType.string(128), actorId: odbAuth.types.userId },
        out: { auditRecorded: odbType.integer() },
      },
      ({ params: { name, actorId, auditRecorded }, body }) => {
        const { found } = body.variables({ found: odbType.string(128) })
        body.ifThen(
          cond.or([cond.isNull(name), cond.not(cond.regexpLike(name, '^[A-Z][A-Z0-9_$#]*$'))]),
          (invalid) => invalid.invalid('ADMIN_JOB_NAME_INVALID'),
        )
        body.query(
          odbQuery()
            .selectFrom(schedulerJobs)
            .select(schedulerJobs.jobName)
            .into(found)
            .where(
              cond.and([
                cond.eq(schedulerJobs.jobName, name),
                cond.isNull(schedulerJobs.jobSubname),
              ]),
            ),
        )
        body.call(odbScheduler[action](name))
        body.set(auditRecorded, 1)
        body.block((audit) => {
          audit.call(
            odbAudit.privilegedAttempt(
              actorId,
              odbLiteral(`admin.job.${action}`),
              odbLiteral('job'),
              name,
              odbLiteral('success'),
            ),
          )
          audit.whenOthers((failed) => {
            failed.set(auditRecorded, 0)
          })
        })
        body.when('NO_DATA_FOUND', (missing) => missing.notFound('ADMIN_JOB_NOT_FOUND'))
      },
    )
    defineService(operation, {
      auth: { roles: ['admin'] },
      auditAuthorization: {
        action: `admin.job.${action}`,
        targetType: 'job',
        targetParameter: 'name',
      },
      module: 'admin',
      basePath: '/admin',
      method: 'POST',
      path: `/jobs/:name/${action}`,
      summary: `${action} a schema-owned Scheduler job`,
      uri: { name: operation.parameters.name },
      context: { userId: operation.parameters.actorId },
      response: { auditRecorded: operation.parameters.auditRecorded },
    })
  }
  const health = pkg.proc(
    'read_health',
    { out: { status: odbType.string(16), components: odbType.json() } },
    ({ params, body }) => body.call(odbHealth.readSummary(params.status, params.components)),
  )
  defineService(health, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/health',
    summary: 'Read the latest health status of each component',
    response: { status: health.parameters.status, components: health.parameters.components },
  })

  const healthComponent = pkg.proc(
    'read_health_component',
    {
      in: { component: odbType.string(32) },
      out: {
        status: odbType.string(16),
        lastRun: { ...odbType.string(24), nullable: true },
        detail: odbType.string(1000),
      },
    },
    ({ params, body }) =>
      body.call(
        odbHealth.readComponent(params.component, params.status, params.lastRun, params.detail),
      ),
  )
  defineService(healthComponent, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/health/:component',
    summary: 'Read a component health status and diagnostic',
    uri: { component: healthComponent.parameters.component },
    response: {
      status: healthComponent.parameters.status,
      lastRun: healthComponent.parameters.lastRun,
      detail: healthComponent.parameters.detail,
    },
  })

  const statistics = pkg.proc(
    'read_statistics',
    { out: { items: odbType.resultset() } },
    ({ params: { items }, body }) => {
      body.openFor(
        items,
        odbQuery()
          .selectFrom(dashboard)
          .select([
            dashboard.metric,
            dashboard.period,
            dashboard.bucketStart,
            dashboard.bucketEnd,
            dashboard.total,
            dashboard.coverage,
          ])
          .orderBy(dashboard.metric)
          .orderBy(dashboard.period)
          .orderBy(dashboard.bucketStart),
      )
    },
  )
  defineService(statistics, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/statistics',
    summary: 'Read UTC dashboard intervals with coverage and nullable event counts',
    response: { items: statistics.parameters.items },
  })

  return {}
})

export const migration = defineMigration('00000000000003_admin', {
  schema: odbEnv.schemaUsername,
})
  .install(dashboardView)
  .install(schedulerCollection)
  .install(adminPackage)
  .install(
    odbScheduler.seed({
      name: 'ADMIN_SCHEDULER_FAILURES_JOB',
      action: 'PCK_ADMIN.COLLECT_SCHEDULER_FAILURES',
      schedule: 'FREQ=MINUTELY;INTERVAL=5',
      description: 'Retain observed failed Scheduler runs',
    }),
  )
  .upRaw(`INSERT INTO ${odbEnv.schemaUsername}.app_scheduler_collection (id) VALUES (1);`)
  .upRaw(
    odbBlock((body) =>
      body.call(
        plsqlCall(
          `${odbEnv.schemaUsername}.odb_scheduler.enable_job`,
          odbLiteral('ADMIN_SCHEDULER_FAILURES_JOB'),
        ),
      ),
    ),
  )
