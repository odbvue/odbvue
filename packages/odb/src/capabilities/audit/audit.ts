// Audit capability: `odb_audit_logs` table and the `odb_audit` PL/SQL package, both defined in
// TypeScript. The package writes OpenTelemetry LogRecords (logs only) in an autonomous transaction
// and enriches attributes with resource, HTTP, and exception keys.

import { PlsqlExpression, PlsqlStatement, type PlsqlRenderable } from '../../schema/attribute.js'
import { odbAuditPackage } from './package.js'
import { auditLogs } from './tables.js'
import { auditTypes } from './types.js'

/** Installable audit capability plus typed calls into `odb_audit`. */
export const odbAudit = {
  toSQLUp(options: { schema?: string } = {}): string {
    return [auditLogs.toSQLUp(options), odbAuditPackage.toSQLUp(options)].join('\n')
  },

  toSQLDown(options: { schema?: string } = {}): string {
    return [odbAuditPackage.toSQLDown(options), auditLogs.toSQLDown(options)].join('\n')
  },

  /** Parameter types for declaring procedures that pass audit values through, without knowing the table. */
  types: auditTypes,

  /** Newest-first keyset page from a decoded timestamp/id tuple, including one lookahead row. */
  list(after: PlsqlRenderable, limit: PlsqlRenderable, items: PlsqlRenderable): PlsqlStatement {
    return odbAuditPackage.list(after, limit, items)
  },

  /** Write a privileged event in the caller's transaction. */
  privileged(
    actorId: PlsqlRenderable,
    action: PlsqlRenderable,
    targetType: PlsqlRenderable,
    targetId: PlsqlRenderable,
    outcome: PlsqlRenderable,
    detailType?: PlsqlRenderable,
    detailId?: PlsqlRenderable,
  ): PlsqlStatement {
    const args = [actorId, action, targetType, targetId, outcome]
    if (detailType !== undefined || detailId !== undefined) args.push(detailType ?? 'NULL')
    if (detailId !== undefined) args.push(detailId)
    return odbAuditPackage.privileged(...args)
  },

  /** Write a privileged attempt in a separate autonomous transaction. */
  privilegedAttempt(
    actorId: PlsqlRenderable,
    action: PlsqlRenderable,
    targetType: PlsqlRenderable,
    targetId: PlsqlRenderable,
    outcome: PlsqlRenderable,
    detailType?: PlsqlRenderable,
    detailId?: PlsqlRenderable,
  ): PlsqlStatement {
    const args = [actorId, action, targetType, targetId, outcome]
    if (detailType !== undefined || detailId !== undefined) args.push(detailType ?? 'NULL')
    if (detailId !== undefined) args.push(detailId)
    return odbAuditPackage.privilegedAttempt(...args)
  },

  /** `odb_audit.log(<severity>, <body>[, <attributes>[, <event_timestamp>]])` */
  log(
    severity: PlsqlRenderable,
    message: PlsqlRenderable,
    attributes?: PlsqlRenderable,
    eventTimestamp?: PlsqlRenderable,
  ): PlsqlStatement {
    const args = [severity, message]
    if (attributes !== undefined || eventTimestamp !== undefined) args.push(attributes ?? 'NULL')
    if (eventTimestamp !== undefined) args.push(eventTimestamp)
    return odbAuditPackage.log(...args)
  },

  /** `odb_audit.debug(<body>[, <attributes>])` */
  debug(message: PlsqlRenderable, attributes?: PlsqlRenderable): PlsqlStatement {
    return odbAuditPackage.debug(...(attributes === undefined ? [message] : [message, attributes]))
  },

  /** `odb_audit.info(<body>[, <attributes>])` */
  info(message: PlsqlRenderable, attributes?: PlsqlRenderable): PlsqlStatement {
    return odbAuditPackage.info(...(attributes === undefined ? [message] : [message, attributes]))
  },

  /** `odb_audit.warn(<body>[, <attributes>])` */
  warn(message: PlsqlRenderable, attributes?: PlsqlRenderable): PlsqlStatement {
    return odbAuditPackage.warn(...(attributes === undefined ? [message] : [message, attributes]))
  },

  /** `odb_audit.error(<body>[, <attributes>])` */
  error(message: PlsqlRenderable, attributes?: PlsqlRenderable): PlsqlStatement {
    return odbAuditPackage.error(...(attributes === undefined ? [message] : [message, attributes]))
  },

  /** `odb_audit.fatal(<body>[, <attributes>])` */
  fatal(message: PlsqlRenderable, attributes?: PlsqlRenderable): PlsqlStatement {
    return odbAuditPackage.fatal(...(attributes === undefined ? [message] : [message, attributes]))
  },

  /** `odb_audit.severity_number(<severity>)` → PLS_INTEGER (OTel SeverityNumber) */
  severityNumber(severity: PlsqlRenderable): PlsqlExpression<'PLS_INTEGER'> {
    return odbAuditPackage.severityNumber(severity)
  },

  /** `odb_audit.bulk(<json_array>)` */
  bulk(data: PlsqlRenderable): PlsqlStatement {
    return odbAuditPackage.bulk(data)
  },

  /** `odb_audit.purge(<older_than>)` */
  purge(olderThan: PlsqlRenderable): PlsqlStatement {
    return odbAuditPackage.purge(olderThan)
  },
}
