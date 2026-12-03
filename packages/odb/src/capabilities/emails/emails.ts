import { odbLiteral, plsqlCall, type PlsqlRenderable } from '../../schema/attribute.js'
import { odbOracle } from '../../oracle/index.js'
import { odbBlock } from '../../schema/package.js'
import { odbEmailsPackage } from './package.js'
import { emails, emailsAddr, emailsAttc, emailsRefs } from './tables.js'
import { emailsTypes } from './types.js'

export { odbEmailsPackage } from './package.js'

function schemaName(schema?: string): string {
  if (!schema || !/^[A-Za-z][A-Za-z0-9_$#]{0,127}$/.test(schema)) {
    throw new Error('odbEmails.backfillStorageRefs(): schema is required.')
  }
  return schema.toUpperCase()
}

export const odbEmails = {
  toSQLUp(options: { schema?: string } = {}): string {
    return [
      emails.toSQLUp(options),
      emailsAddr.toSQLUp(options),
      emailsRefs.toSQLUp(options),
      emailsAttc.toSQLUp(options),
      odbEmailsPackage.toSQLUp(options),
    ].join('\n')
  },
  toSQLDown(options: { schema?: string } = {}): string {
    return [
      odbEmailsPackage.toSQLDown(options),
      emailsAttc.toSQLDown(options),
      emailsRefs.toSQLDown(options),
      emailsAddr.toSQLDown(options),
      emails.toSQLDown(options),
    ].join('\n')
  },
  types: emailsTypes,
  mail(
    address: PlsqlRenderable,
    name: PlsqlRenderable,
    subject: PlsqlRenderable,
    content: PlsqlRenderable,
    priority: PlsqlRenderable,
    id: PlsqlRenderable,
  ) {
    return odbEmailsPackage.mail(address, name, subject, content, priority, id)
  },
  addr(
    id: PlsqlRenderable,
    type: PlsqlRenderable,
    address: PlsqlRenderable,
    name: PlsqlRenderable = odbOracle.null(),
  ) {
    return odbEmailsPackage.addr(id, type, address, name)
  },
  attc(id: PlsqlRenderable, ownerId: PlsqlRenderable, storageId: PlsqlRenderable) {
    return odbEmailsPackage.attc(id, ownerId, storageId)
  },
  backfillStorageRefs: {
    toSQLUp({ schema }: { schema?: string } = {}) {
      return odbBlock((body) =>
        body.call(plsqlCall(`${schemaName(schema)}.odb_emails.backfill_storage_refs`)),
      )
    },
    toSQLDown() {
      return ''
    },
  },
  ref(
    id: PlsqlRenderable,
    entityType: PlsqlRenderable,
    entityId: PlsqlRenderable,
    relationship: PlsqlRenderable,
  ) {
    return odbEmailsPackage.ref(id, entityType, entityId, relationship)
  },
  /** Send a committed queue entry in an autonomous transaction; failures are persisted and raised. */
  send(id: PlsqlRenderable, postpone: PlsqlRenderable = odbLiteral(300)) {
    return odbEmailsPackage.send(id, postpone)
  },
  list(after: PlsqlRenderable, limit: PlsqlRenderable, items: PlsqlRenderable) {
    return odbEmailsPackage.list(after, limit, items)
  },
}
