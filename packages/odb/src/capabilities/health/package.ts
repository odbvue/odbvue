import {
  cond,
  odbLiteral,
  plsqlExpr,
  PlsqlExpression,
  type Varchar2Var,
} from '../../schema/attribute.js'
import { odbPackage, odbType, type ProcedureBody } from '../../schema/package.js'
import { odbTable } from '../../schema/table.js'
import { odbQuery } from '../../query/index.js'
import { odbDbmsLob, odbOracle } from '../../oracle/index.js'
import { healthChecks, healthProbes } from './tables.js'
import { storageTransfers, storageUsage } from '../storage/tables.js'
import { odbStoragePackage } from '../storage/package.js'
import { emails } from '../emails/tables.js'
import { odbSettings } from '../settings/settings.js'
import { settingsStore } from '../settings/tables.js'

const userObjects = odbTable('user_objects', (table) => ({
  objectName: table.string(128),
  objectType: table.string(128),
  status: table.string(7),
}))
const jobRuns = odbTable('user_scheduler_job_run_details', (table) => ({
  logDate: table.timestamp(),
  status: table.string(30),
}))
const rownum = new PlsqlExpression('NUMBER', 'ROWNUM')
const stale = cond.or([
  cond.isNull(healthChecks.lastRun),
  cond.lt(
    healthChecks.lastRun,
    odbOracle.minus(odbOracle.utcNow(), odbOracle.interval.seconds(180)),
  ),
])
const effectiveStatus = odbOracle.caseWhen(
  stale,
  odbLiteral('unknown'),
  healthChecks.status,
  'VARCHAR2',
)

export const odbHealthPackage = odbPackage('odb_health', (pkg) => {
  const record = pkg.privateProc('record_result', (proc) => {
    const { component, status, detail } = proc.parameters({
      in: {
        component: healthChecks.component,
        status: healthChecks.status,
        detail: healthChecks.detail,
      },
    })
    proc.body((body) => {
      body.query(
        odbQuery()
          .updateTable(healthChecks)
          .set({ status, detail, lastRun: odbOracle.utcNow() })
          .where(cond.eq(healthChecks.component, component)),
      )
      body.ifThen(cond.ne(new PlsqlExpression('NUMBER', 'SQL%ROWCOUNT'), 1), (missing) =>
        missing.invalid('HEALTH_COMPONENT_NOT_FOUND'),
      )
    })
  })

  const job = (
    component: string,
    build: (body: ProcedureBody, status: Varchar2Var, detail: Varchar2Var) => void,
  ) =>
    pkg.proc(`check_${component}`, {}, ({ body }) => {
      const { status, detail } = body.variables({
        status: odbType.string(16),
        detail: odbType.string(1000),
      })
      body.set(status, 'unknown')
      body.set(detail, 'Check did not complete.')
      body.block((check) => {
        build(check, status, detail)
        check.whenOthers((failed) => {
          failed.set(status, 'unknown')
          failed.set(
            detail,
            plsqlExpr.concat(
              'Check failed with Oracle error ',
              new PlsqlExpression('NUMBER', 'SQLCODE'),
            ),
          )
        })
      })
      body.call(record.invoke(odbLiteral(component), status, detail))
      body.commit()
    })

  const database = job('database', (body, status, detail) => {
    const { count, name, type } = body.variables({
      count: odbType.integer(),
      name: odbType.string(128),
      type: odbType.string(128),
    })
    const invalid = cond.and([cond.eq(userObjects.status, 'INVALID'), cond.lte(rownum, 1)])
    body.query(
      odbQuery().selectFrom(userObjects).select(odbOracle.count()).into(count).where(invalid),
    )
    body.ifThen(
      cond.gt(count, 0),
      (found) => {
        found.query(
          odbQuery()
            .selectFrom(userObjects)
            .select([userObjects.objectName, userObjects.objectType])
            .into(name, type)
            .where(invalid),
        )
        found.set(status, 'critical')
        found.set(detail, plsqlExpr.concat('Invalid schema object: ', name, ' (', type, ').'))
      },
      (ok) => {
        ok.set(status, 'healthy')
        ok.set(detail, 'No invalid schema objects found.')
      },
    )
  })

  const scheduler = job('scheduler', (body, status, detail) => {
    const { count } = body.variables({ count: odbType.integer() })
    body.query(
      odbQuery()
        .selectFrom(jobRuns)
        .select(odbOracle.count())
        .into(count)
        .where(
          cond.and([
            cond.gte(
              jobRuns.logDate,
              odbOracle.minus(odbOracle.sysTimestamp(), odbOracle.interval.days(1)),
            ),
            cond.or([cond.eq(jobRuns.status, 'FAILED'), cond.eq(jobRuns.status, 'STOPPED')]),
            cond.lte(rownum, 1),
          ]),
        ),
    )
    body.ifThen(
      cond.gt(count, 0),
      (failed) => {
        failed.set(status, 'warning')
        failed.set(detail, 'A scheduler job failed or stopped in the last 24 hours.')
      },
      (ok) => {
        ok.set(status, 'healthy')
        ok.set(detail, 'No failed or stopped scheduler jobs in the last 24 hours.')
      },
    )
  })

  const email = job('email', (body, status, detail) => {
    const { count } = body.variables({ count: odbType.integer() })
    const pending = cond.and([
      cond.or([cond.eq(emails.status, 'N'), cond.eq(emails.status, 'E')]),
      cond.lte(rownum, 1),
    ])
    const check = (seconds: number) =>
      odbQuery()
        .selectFrom(emails)
        .select(odbOracle.count())
        .into(count)
        .where(pending)
        .where(
          cond.lt(
            emails.created,
            odbOracle.minus(odbOracle.utcNow(), odbOracle.interval.seconds(seconds)),
          ),
        )
    body.query(check(3600))
    body.ifThen(
      cond.gt(count, 0),
      (critical) => {
        critical.set(status, 'critical')
        critical.set(detail, 'An undelivered email has been waiting over one hour.')
      },
      (underHour) => {
        underHour.query(check(900))
        underHour.ifThen(
          cond.gt(count, 0),
          (warning) => {
            warning.set(status, 'warning')
            warning.set(detail, 'An undelivered email has been waiting over 15 minutes.')
          },
          (ok) => {
            ok.set(status, 'healthy')
            ok.set(detail, 'No email has been waiting over 15 minutes.')
          },
        )
      },
    )
  })

  const configuration = job('configuration', (body, status, detail) => {
    const { count, enabled, meta } = body.variables({
      count: odbType.integer(),
      enabled: odbType.string(4000),
      meta: odbType.json(),
    })
    body.set(status, 'healthy')
    body.set(detail, 'Required settings are present; their values have not been tested.')
    const required = [
      'AUTH_JWT_SECRET',
      'AUTH_JWT_ISSUER',
      'AUTH_JWT_EXPIRATION_SECONDS',
      'APP_PUBLIC_URL',
      'SMTP_HOST',
      'SMTP_PORT',
      'SMTP_USERNAME',
      'SMTP_PASSWORD',
      'SMTP_FROM_ADDR',
    ]
    const checkSetting = (target: ProcedureBody, id: string) => {
      target.query(
        odbQuery()
          .selectFrom(settingsStore)
          .select(odbOracle.count())
          .into(count)
          .where(
            cond.and([
              cond.eq(settingsStore.id, id),
              cond.isNotNull(settingsStore.value),
              cond.gt(odbDbmsLob.getLength(settingsStore.value), 0),
            ]),
          ),
      )
      target.ifThen(cond.and([cond.eq(count, 0), cond.eq(status, 'healthy')]), (missing) => {
        missing.set(status, 'warning')
        missing.set(detail, `Required setting is missing: ${id}.`)
      })
    }
    for (const id of required) checkSetting(body, id)
    body.call(odbSettings.read(odbLiteral('AUTH_GOOGLE_ENABLED'), enabled, meta))
    body.ifThen(
      cond.eq(enabled, 'Y'),
      (google) => {
        for (const id of [
          'AUTH_GOOGLE_CLIENT_ID',
          'AUTH_GOOGLE_CLIENT_SECRET',
          'AUTH_GOOGLE_REDIRECT_URI',
        ])
          checkSetting(google, id)
      },
      (notEnabled) => {
        notEnabled.ifThen(
          cond.and([
            cond.eq(status, 'healthy'),
            cond.or([cond.isNull(enabled), cond.ne(enabled, 'N')]),
          ]),
          (invalid) => {
            invalid.set(status, 'unknown')
            invalid.set(detail, 'Google sign-in enabled setting is missing or invalid.')
          },
        )
      },
    )
    body.call(odbSettings.read(odbLiteral('AUTH_LDAP_ENABLED'), enabled, meta))
    body.ifThen(
      cond.eq(enabled, 'Y'),
      (ldap) => {
        for (const id of [
          'AUTH_LDAP_TLS_ENABLED',
          'AUTH_LDAP_HOST',
          'AUTH_LDAP_PORT',
          'AUTH_LDAP_BASE_DN',
          'AUTH_LDAP_LOGIN_ATTRIBUTE',
          'AUTH_LDAP_BIND_DN',
          'AUTH_LDAP_BIND_PASSWORD',
        ])
          checkSetting(ldap, id)
      },
      (notEnabled) => {
        notEnabled.ifThen(
          cond.and([
            cond.eq(status, 'healthy'),
            cond.or([cond.isNull(enabled), cond.ne(enabled, 'N')]),
          ]),
          (invalid) => {
            invalid.set(status, 'unknown')
            invalid.set(detail, 'LDAP enabled setting is missing or invalid.')
          },
        )
      },
    )
  })

  const storage = job('storage', (body, status, detail) => {
    const {
      count,
      enabled,
      endpointId,
      previousEndpoint,
      token,
      meta,
      content,
      received,
      fileId,
      fileName,
      mimeType,
      fileSize,
      fileMeta,
    } = body.variables({
      count: odbType.integer(),
      enabled: odbType.string(4000),
      endpointId: odbType.guid(),
      previousEndpoint: odbType.guid(),
      token: odbType.guid(),
      meta: odbType.json(),
      content: odbType.blob(),
      received: odbType.blob(),
      fileId: odbType.guid(),
      fileName: odbType.string(255),
      mimeType: odbType.string(200),
      fileSize: odbType.number(),
      fileMeta: odbType.json(),
    })
    body.savepoint('health_storage')
    body.block((local) => {
      local.call(odbDbmsLob.createTemporary(content, true, odbDbmsLob.CALL))
      local.call(odbDbmsLob.writeAppend(content, 1, odbOracle.hexToRaw(odbLiteral('01'))))
      local.call(
        odbStoragePackage.write(
          odbLiteral('odb-health'),
          odbLiteral('health-check'),
          odbLiteral('application/octet-stream'),
          content,
          odbLiteral('{}'),
          fileId,
        ),
      )
      local.call(
        odbStoragePackage.read(
          odbLiteral('odb-health'),
          fileId,
          fileName,
          mimeType,
          fileSize,
          received,
          fileMeta,
        ),
      )
      local.ifThen(cond.ne(odbDbmsLob.compare(content, received), 0), (mismatch) =>
        mismatch.raiseApplicationError(-20003, odbLiteral('HEALTH_STORAGE_CONTENT_MISMATCH')),
      )
      local.rollback('health_storage')
      local.call(odbDbmsLob.freeTemporary(content))
      local.whenOthers((failed) => {
        failed.rollback('health_storage')
        failed.raise()
      })
    })
    body.query(
      odbQuery()
        .selectFrom(storageTransfers)
        .select(odbOracle.count())
        .into(count)
        .where(
          cond.and([
            cond.or([
              cond.eq(storageTransfers.status, 'FAILED'),
              cond.eq(storageTransfers.status, 'UNCERTAIN'),
            ]),
            cond.lte(rownum, 1),
          ]),
        ),
    )
    body.set(status, 'healthy')
    body.set(detail, 'Database storage is available; S3 is disabled.')
    body.ifThen(cond.gt(count, 0), (failed) => {
      failed.set(status, 'warning')
      failed.set(detail, 'A storage transfer has failed or has an uncertain outcome.')
    })
    body.block((remoteWork) => {
      remoteWork.block((previous) => {
        previous.query(
          odbQuery()
            .selectFrom(healthProbes)
            .select([healthProbes.endpointId, healthProbes.token])
            .into(previousEndpoint, token)
            .where(cond.eq(healthProbes.id, 'storage')),
        )
        previous.when('NO_DATA_FOUND', (none) => none.set(token, null))
      })
      remoteWork.ifThen(cond.isNotNull(token), (cleanup) => {
        cleanup.call(
          odbStoragePackage.healthS3(
            previousEndpoint,
            token,
            new PlsqlExpression('BOOLEAN', 'TRUE'),
          ),
        )
        cleanup.query(
          odbQuery().deleteFrom(healthProbes).where(cond.eq(healthProbes.id, 'storage')),
        )
        cleanup.commit()
      })
      remoteWork.call(odbSettings.read(odbLiteral('S3_ENABLED'), enabled, meta))
      remoteWork.ifThen(
        cond.eq(enabled, 'Y'),
        (remote) => {
          remote.call(odbSettings.read(odbLiteral('S3_ENDPOINT_ID'), endpointId, meta))
          remote.ifThen(
            cond.isNull(endpointId),
            (missing) => {
              missing.set(status, 'warning')
              missing.set(detail, 'S3 is enabled without a default endpoint.')
            },
            (configured) => {
              configured.set(token, odbOracle.lower(odbOracle.rawToHex(odbOracle.sysGuid())))
              configured.query(
                odbQuery().insertInto(healthProbes).values({ id: 'storage', endpointId, token }),
              )
              configured.commit()
              configured.call(
                odbStoragePackage.healthS3(
                  endpointId,
                  token,
                  new PlsqlExpression('BOOLEAN', 'FALSE'),
                ),
              )
              configured.query(
                odbQuery().deleteFrom(healthProbes).where(cond.eq(healthProbes.id, 'storage')),
              )
              configured.commit()
              configured.ifThen(cond.eq(status, 'healthy'), (ok) =>
                ok.set(detail, 'S3 test object was written, read and deleted successfully.'),
              )
            },
          )
        },
        (notEnabled) => {
          notEnabled.ifThen(cond.or([cond.isNull(enabled), cond.ne(enabled, 'N')]), (invalid) => {
            invalid.set(status, 'unknown')
            invalid.set(detail, 'S3 enabled setting is missing or invalid.')
          })
        },
      )
      remoteWork.query(
        odbQuery()
          .selectFrom(storageUsage)
          .select(odbOracle.count())
          .into(count)
          .where(
            cond.and([
              cond.eq(storageUsage.backend, 'S3'),
              cond.gt(storageUsage.fileCount, 0),
              cond.lte(rownum, 1),
              cond.or([cond.ne(enabled, 'Y'), cond.ne(storageUsage.s3EndpointId, endpointId)]),
            ]),
          ),
      )
      remoteWork.ifThen(cond.and([cond.gt(count, 0), cond.eq(status, 'healthy')]), (unchecked) => {
        unchecked.set(status, 'unknown')
        unchecked.set(detail, 'Files exist on an S3 endpoint that was not checked.')
      })
      remoteWork.whenOthers((failed) => {
        failed.set(status, 'warning')
        failed.set(
          detail,
          plsqlExpr.concat(
            'S3 probe or cleanup failed (Oracle error ',
            new PlsqlExpression('NUMBER', 'SQLCODE'),
            ').',
          ),
        )
      })
    })
  })

  const summary = pkg.proc(
    'read_summary',
    { out: { status: odbType.string(16), components: odbType.json() } },
    ({ params, body }) => {
      const { count, severity } = body.variables({
        count: odbType.integer(),
        severity: odbType.integer(),
      })
      const rank = odbOracle.caseWhen(
        stale,
        odbLiteral(2),
        odbOracle.caseWhen(
          cond.eq(healthChecks.status, 'critical'),
          odbLiteral(4),
          odbOracle.caseWhen(
            cond.eq(healthChecks.status, 'warning'),
            odbLiteral(3),
            odbOracle.caseWhen(
              cond.eq(healthChecks.status, 'unknown'),
              odbLiteral(2),
              odbLiteral(1),
              'NUMBER',
            ),
            'NUMBER',
          ),
          'NUMBER',
        ),
        'NUMBER',
      )
      body.query(
        odbQuery()
          .selectFrom(healthChecks)
          .select([
            odbOracle.count(),
            odbOracle.nvl(plsqlExpr.call('NUMBER', 'MAX', rank), odbLiteral(2)),
            plsqlExpr.jsonObjectAgg(healthChecks.component, effectiveStatus),
          ])
          .into(count, severity, params.components),
      )
      body.ifThen(cond.and([cond.ne(count, 5), cond.lt(severity, 2)]), (missing) =>
        missing.set(severity, 2),
      )
      body.case((cases) => {
        cases.when(cond.eq(severity, 4), (critical) => critical.set(params.status, 'critical'))
        cases.when(cond.eq(severity, 3), (warning) => warning.set(params.status, 'warning'))
        cases.when(cond.eq(severity, 2), (unknown) => unknown.set(params.status, 'unknown'))
        cases.else((healthy) => healthy.set(params.status, 'healthy'))
      })
    },
  )

  const read = pkg.proc(
    'read_component',
    {
      in: { component: healthChecks.component },
      out: {
        status: odbType.string(16),
        lastRun: { ...odbType.string(24), nullable: true },
        detail: odbType.string(1000),
      },
    },
    ({ params, body }) => {
      const detail = odbOracle.caseWhen(
        cond.isNull(healthChecks.lastRun),
        odbLiteral('No health check has completed.'),
        odbOracle.caseWhen(
          stale,
          odbOracle.substr(
            plsqlExpr.concat('Health check is stale. Last result: ', healthChecks.detail),
            1,
            1000,
          ),
          healthChecks.detail,
          'VARCHAR2',
        ),
        'VARCHAR2',
      )
      body.query(
        odbQuery()
          .selectFrom(healthChecks)
          .select([
            effectiveStatus,
            odbOracle.toChar(healthChecks.lastRun, odbLiteral('YYYY-MM-DD"T"HH24:MI:SS"Z"')),
            detail,
          ])
          .into(params.status, params.lastRun, params.detail)
          .where(cond.eq(healthChecks.component, params.component)),
      )
      body.when('NO_DATA_FOUND', (missing) => missing.notFound('HEALTH_COMPONENT_NOT_FOUND'))
    },
  )

  return { database, scheduler, email, configuration, storage, summary, read }
})
