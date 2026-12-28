import {
  emails,
  emailsAddr,
  emailsAttc,
  emailsRefs,
  storageFiles,
  cond,
  defineService,
  odbDbmsLob,
  odbOracle,
  odbQuery,
  odbType,
  PlsqlExpression,
  resultField,
  type Package,
  type ProcedureBuildContext,
} from '@odbvue/odb'
import { searchPageInputs, timestampRange, findUserId } from './shared.js'

export function registerEmails(pkg: Pick<Package, 'proc'>) {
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
}
