import { odbPackage, odbType, type ProcedureBody } from '../../schema/package.js'
import {
  cond,
  odbLiteral,
  PlsqlExpression,
  PlsqlStatement,
  plsqlExpr,
  renderPlsql,
  type PlsqlRenderable,
  type PlsqlReference,
} from '../../schema/attribute.js'
import { odbOracle } from '../../oracle/index.js'
import { odbQuery } from '../../query/index.js'
import { SEVERITY_NUMBERS } from './constants.js'
import { auditLogs } from './tables.js'
import { auditTypes, withDefault } from './types.js'

const JSON_OBJECT = 'json_object_t'

function jsonParse(value: PlsqlRenderable): PlsqlExpression<typeof JSON_OBJECT> {
  return plsqlExpr.call(JSON_OBJECT, 'json_object_t.parse', value)
}

function jsonPut(
  target: { toSQL(): string },
  key: PlsqlRenderable,
  value: PlsqlRenderable,
): PlsqlStatement {
  return new PlsqlStatement(`${target.toSQL()}.put(${renderPlsql(key)}, ${renderPlsql(value)})`)
}

function jsonToClob(target: { toSQL(): string }): PlsqlExpression<'CLOB'> {
  return plsqlExpr.call('CLOB', `${target.toSQL()}.to_clob`)
}

function putWhenPresent(
  body: ProcedureBody,
  target: PlsqlReference,
  key: PlsqlRenderable,
  value: PlsqlExpression<any> | PlsqlReference,
): void {
  body.ifThen(cond.isNotNull(value), (then) => then.call(jsonPut(target, key, value)))
}

function cgiEnv(name: string): PlsqlExpression<'VARCHAR2'> {
  return odbOracle.trim(plsqlExpr.call('VARCHAR2', 'owa_util.get_cgi_env', odbLiteral(name)))
}

/**
 * PL/SQL API for the audit log. Callers pass severity, body, and optional JSON
 * attributes; the package enriches attributes with OTel resource, HTTP, and
 * exception keys and writes the row in an autonomous transaction.
 */
export const odbAuditPackage = odbPackage('odb_audit', (pkg) => {
  const list = pkg.proc(
    'list',
    {
      in: { after: odbType.json(), limit: odbType.integer() },
      out: { items: odbType.resultset() },
    },
    ({ params: { after, limit, items }, body }) => {
      body.openFor(
        items,
        odbQuery()
          .selectFrom(auditLogs)
          .select([
            auditLogs.id,
            auditLogs.observedTimestamp,
            auditLogs.eventTimestamp,
            auditLogs.severityText,
            auditLogs.body,
            auditLogs.attributes,
          ])
          .orderBy(auditLogs.observedTimestamp, 'desc')
          .orderBy(auditLogs.id, 'desc')
          .paginate({ cursor: after, limit }),
      )
    },
  )

  const severityNumber = pkg.func('severity_number', auditTypes.severityNumber, (fn) => {
    const { severityText } = fn.parameters({ in: { severityText: auditTypes.severityText } })
    fn.body((body) => {
      for (const [name, number] of Object.entries(SEVERITY_NUMBERS)) {
        body.ifThen(cond.eq(odbOracle.upper(severityText), name), (then) =>
          then.return(odbLiteral(number)),
        )
      }
      body.return(odbLiteral(SEVERITY_NUMBERS.INFO))
    })
  })

  const attributes = pkg.func('attributes', odbType.clob(), (fn) => {
    const { key1, value1, key2, value2, key3, value3, key4, value4, key5, value5, key6, value6 } =
      fn.parameters({
        in: {
          key1: auditTypes.attributeKey,
          value1: auditTypes.attributeValue,
          key2: withDefault(auditTypes.attributeKey, 'NULL'),
          value2: withDefault(auditTypes.attributeValue, 'NULL'),
          key3: withDefault(auditTypes.attributeKey, 'NULL'),
          value3: withDefault(auditTypes.attributeValue, 'NULL'),
          key4: withDefault(auditTypes.attributeKey, 'NULL'),
          value4: withDefault(auditTypes.attributeValue, 'NULL'),
          key5: withDefault(auditTypes.attributeKey, 'NULL'),
          value5: withDefault(auditTypes.attributeValue, 'NULL'),
          key6: withDefault(auditTypes.attributeKey, 'NULL'),
          value6: withDefault(auditTypes.attributeValue, 'NULL'),
        },
      })
    fn.body((body) => {
      const { json } = body.variables({ json: odbType.custom(JSON_OBJECT) })
      body.set(json, plsqlExpr.call(JSON_OBJECT, 'json_object_t'))
      body.call(jsonPut(json, key1, value1))
      for (const [key, value] of [
        [key2, value2],
        [key3, value3],
        [key4, value4],
        [key5, value5],
        [key6, value6],
      ] as const) {
        body.ifThen(cond.isNotNull(key), (then) => then.call(jsonPut(json, key, value)))
      }
      body.return(jsonToClob(json))
    })
  })

  const privilegedInputs = {
    actorId: odbType.string(255),
    action: odbType.string(255),
    targetType: odbType.string(255),
    targetId: odbType.string(255),
    outcome: odbType.string(30),
    detailType: withDefault(odbType.string(255), 'NULL'),
    detailId: withDefault(odbType.string(255), 'NULL'),
  }
  const privileged = pkg.proc('privileged', { in: privilegedInputs }, ({ params, body }) => {
    const { parsed } = body.variables({ parsed: odbType.custom(JSON_OBJECT) })
    body.set(parsed, plsqlExpr.call(JSON_OBJECT, 'json_object_t'))
    body.call(jsonPut(parsed, odbLiteral('user.id'), params.actorId))
    body.call(jsonPut(parsed, odbLiteral('event.name'), params.action))
    body.call(jsonPut(parsed, odbLiteral('target.type'), params.targetType))
    body.call(jsonPut(parsed, odbLiteral('target.id'), params.targetId))
    body.call(jsonPut(parsed, odbLiteral('event.outcome'), params.outcome))
    body.ifThen(cond.eq(params.targetType, 'user'), (user) =>
      user.call(jsonPut(parsed, odbLiteral('target.user.id'), params.targetId)),
    )
    putWhenPresent(body, parsed, odbLiteral('detail.type'), params.detailType)
    putWhenPresent(body, parsed, odbLiteral('detail.id'), params.detailId)
    body.insertInto(auditLogs, {
      severityText: odbLiteral('INFO'),
      severityNumber: odbLiteral(SEVERITY_NUMBERS.INFO),
      body: params.action,
      attributes: jsonToClob(parsed),
      eventTimestamp: odbOracle.utcNow(),
    })
  })

  const privilegedAttempt = pkg
    .proc('privileged_attempt', { in: privilegedInputs }, ({ params, body }) => {
      body.call(
        privileged.invoke(
          params.actorId,
          params.action,
          params.targetType,
          params.targetId,
          params.outcome,
          params.detailType,
          params.detailId,
        ),
      )
      body.commit()
    })
    .autonomous()

  const log = pkg
    .proc(
      'log',
      {
        in: {
          severityText: auditTypes.severityText,
          body: auditTypes.body,
          attributes: withDefault(auditTypes.attributes, 'NULL'),
          eventTimestamp: withDefault(auditTypes.eventTimestamp, 'SYS_EXTRACT_UTC(SYSTIMESTAMP)'),
        },
      },
      ({ params, body }) => {
        const {
          parsed,
          serviceName,
          requestMethod,
          requestUri,
          agent,
          ipAddress,
          errorMessage,
          errorBacktrace,
          attributesClob,
        } = body.variables({
          parsed: odbType.custom(JSON_OBJECT),
          serviceName: odbType.string(255),
          requestMethod: odbType.string(30),
          requestUri: odbType.string(2000),
          agent: odbType.string(2000),
          ipAddress: odbType.string(200),
          errorMessage: odbType.string(2000),
          errorBacktrace: odbType.string(2000),
          attributesClob: odbType.clob(),
        })
        body.set(parsed, jsonParse(odbOracle.nvl(params.attributes, odbLiteral('{}'))))
        body.block((inner) => {
          inner.set(
            serviceName,
            odbOracle.lower(odbOracle.sysContext(odbLiteral('USERENV'), odbLiteral('DB_NAME'))),
          )
          inner.ifThen(cond.isNotNull(serviceName), (then) =>
            then.call(jsonPut(parsed, odbLiteral('service.name'), serviceName)),
          )
          inner.whenOthers((handler) => handler.null())
        })
        body.block((inner) => {
          inner.set(requestMethod, cgiEnv('REQUEST_METHOD'))
          inner.set(requestUri, cgiEnv('SCRIPT_NAME'))
          inner.set(agent, cgiEnv('HTTP_USER_AGENT'))
          inner.set(ipAddress, cgiEnv('REMOTE_ADDR'))
          inner.whenOthers((handler) => handler.null())
        })
        putWhenPresent(body, parsed, odbLiteral('http.request.method'), requestMethod)
        putWhenPresent(body, parsed, odbLiteral('url.path'), requestUri)
        putWhenPresent(body, parsed, odbLiteral('user_agent.original'), agent)
        putWhenPresent(body, parsed, odbLiteral('client.address'), ipAddress)
        body.block((inner) => {
          inner.set(errorMessage, odbOracle.substr(plsqlExpr.call('VARCHAR2', 'SQLERRM'), 1, 2000))
          inner.set(
            errorBacktrace,
            odbOracle.substr(
              plsqlExpr.call('VARCHAR2', 'DBMS_UTILITY.FORMAT_ERROR_BACKTRACE'),
              1,
              2000,
            ),
          )
          inner.ifThen(
            cond.eq(odbOracle.substr(errorMessage, 1, 8), odbLiteral('ORA-0000')),
            (then) => {
              then.set(errorMessage, null)
              then.set(errorBacktrace, null)
            },
          )
          inner.whenOthers((handler) => handler.null())
        })
        putWhenPresent(body, parsed, odbLiteral('exception.message'), errorMessage)
        putWhenPresent(body, parsed, odbLiteral('exception.stacktrace'), errorBacktrace)
        body.set(attributesClob, jsonToClob(parsed))
        body.insertInto(auditLogs, {
          severityText: odbOracle.upper(params.severityText),
          severityNumber: severityNumber.invoke(params.severityText),
          body: params.body,
          attributes: attributesClob,
          eventTimestamp: params.eventTimestamp,
        })
        body.commit()
      },
    )
    .autonomous()

  const debug = pkg.proc(
    'debug',
    {
      in: {
        body: auditTypes.body,
        attributes: withDefault(auditTypes.attributes, 'NULL'),
      },
    },
    ({ params, body }) => {
      body.call(log.invoke(odbLiteral('DEBUG'), params.body, params.attributes))
    },
  )

  const info = pkg.proc(
    'info',
    {
      in: {
        body: auditTypes.body,
        attributes: withDefault(auditTypes.attributes, 'NULL'),
      },
    },
    ({ params, body }) => {
      body.call(log.invoke(odbLiteral('INFO'), params.body, params.attributes))
    },
  )

  const warn = pkg.proc(
    'warn',
    {
      in: {
        body: auditTypes.body,
        attributes: withDefault(auditTypes.attributes, 'NULL'),
      },
    },
    ({ params, body }) => {
      body.call(log.invoke(odbLiteral('WARN'), params.body, params.attributes))
    },
  )

  const error = pkg.proc(
    'error',
    {
      in: {
        body: auditTypes.body,
        attributes: withDefault(auditTypes.attributes, 'NULL'),
      },
    },
    ({ params, body }) => {
      body.call(log.invoke(odbLiteral('ERROR'), params.body, params.attributes))
    },
  )

  const fatal = pkg.proc(
    'fatal',
    {
      in: {
        body: auditTypes.body,
        attributes: withDefault(auditTypes.attributes, 'NULL'),
      },
    },
    ({ params, body }) => {
      body.call(log.invoke(odbLiteral('FATAL'), params.body, params.attributes))
    },
  )

  const bulk = pkg.proc('bulk', { in: { data: auditTypes.attributes } }, ({ params, body }) => {
    body.forQuery(
      'rec',
      odbQuery()
        .selectFrom(
          `JSON_TABLE(${renderPlsql(params.data)}, '$[*]' COLUMNS (severity_text VARCHAR2(30 CHAR) PATH '$.severity_text', body VARCHAR2(2000 CHAR) PATH '$.body', attributes CLOB FORMAT JSON PATH '$.attributes', event_timestamp TIMESTAMP PATH '$.event_timestamp'))`,
        )
        .select(['severity_text', 'body', 'attributes', 'event_timestamp']),
      (rec, loop) => {
        loop.call(
          log.invoke(
            rec.column('severity_text'),
            rec.column('body'),
            rec.column('attributes', 'CLOB'),
            odbOracle.nvl(rec.column('event_timestamp', 'TIMESTAMP'), odbOracle.utcNow()),
          ),
        )
      },
    )
  })

  const purge = pkg
    .proc('purge', { in: { olderThan: auditTypes.eventTimestamp } }, ({ params, body }) => {
      body.query(
        odbQuery().deleteFrom(auditLogs).where(cond.lt(auditLogs.eventTimestamp, params.olderThan)),
      )
      body.commit()
    })
    .autonomous()

  return {
    list,
    severityNumber,
    attributes,
    privileged,
    privilegedAttempt,
    log,
    debug,
    info,
    warn,
    error,
    fatal,
    bulk,
    purge,
  }
})
