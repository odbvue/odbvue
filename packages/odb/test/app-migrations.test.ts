import { readdirSync } from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'
import { generateApplicationOpenApi, generateApplicationsOpenApi } from '../src/application.js'
import { splitSqlStatements } from '../src/execution/sql.js'
import { emitMigrationSql } from '../src/migration.js'
import { odbAclPackage } from '../src/capabilities/acl/index.js'
import { compileApplicationEndpoints } from '../src/schema/package.js'
import { oracleParameterName } from '../src/model.js'

beforeAll(() => {
  process.env.ODBVUE_ADB_SCHEMA_USERNAME = 'ODBVUE'
  process.env.ODBVUE_ADB_SCHEMA_PASSWORD = 'test-password'
  process.env.ODBVUE_APP_ADMIN_USERNAME = 'owner@example.com'
  process.env.ODBVUE_APP_ADMIN_PASSWORD = 'CustomSecure123!'
})

const migrations = {
  '00000000000000-bootstrap': () =>
    import('../../../apps/db/src/migrations/00000000000000-bootstrap.js'),
  '00000000000001-app': () => import('../../../apps/db/src/migrations/00000000000001-app.js'),
  '00000000000002-sandbox': () =>
    import('../../../apps/db/src/migrations/00000000000002-sandbox.js'),
  '00000000000003-admin': () => import('../../../apps/db/src/migrations/00000000000003-admin.js'),
  '00000000000004-knoba': () => import('../../../apps/db/src/migrations/00000000000004-knoba.js'),
  '00000000000005-knoba-search-role': () =>
    import('../../../apps/db/src/migrations/00000000000005-knoba-search-role.js'),
  '00000000000006-knoba-search': () =>
    import('../../../apps/db/src/migrations/00000000000006-knoba-search.js'),
}

const load = async (file: keyof typeof migrations) => (await migrations[file]()).migration

const loadUpSql = async () => {
  const ordered = await Promise.all(
    Object.values(migrations).map(async (loadModule) => (await loadModule()).migration),
  )
  return ordered.flatMap((migration) => migration.compile().up()).join('\n')
}

describe('app-owned ORDS migrations', () => {
  it('records insert events transactionally, including the initial administrator', async () => {
    const sql = (await load('00000000000000-bootstrap')).compile().up().join('\n')
    for (const [code, source, time] of [
      ['users', 'odb_auth_users', 'created_at'],
      ['sessions', 'odb_auth_sessions', 'created_at'],
      ['errors', 'odb_audit_logs', 'event_timestamp'],
      ['emails', 'odb_emails_queue', 'created'],
      ['jobs', 'app_scheduler_failures', 'started_at'],
    ]) {
      const start = sql.indexOf(`CREATE OR REPLACE TRIGGER ODBVUE.app_stats_${code}`)
      const trigger = sql.slice(start, sql.indexOf('END;', start))
      expect(trigger).toContain(`AFTER INSERT ON ODBVUE.${source}`)
      expect(trigger).toContain(
        `odb_statistics.increment('${code}', p_observed_at => :NEW.${time})`,
      )
      expect(trigger).not.toMatch(/EXCEPTION|COMMIT|AUTONOMOUS/i)
      if (code === 'errors') expect(trigger).toContain("WHEN (NEW.severity_text = 'ERROR')")
      expect(sql.indexOf(`VALUES ('${code}', 'counter'`)).toBeGreaterThan(start)
    }
    expect(sql.indexOf("VALUES ('users', 'counter'")).toBeLessThan(
      sql.indexOf("'owner@example.com'"),
    )
  })

  it('replays failed run logs from a locked watermark with bounded catch-up', async () => {
    const sql = (await load('00000000000003-admin')).compile().up().join('\n')
    expect(sql).not.toContain('ADMIN_STATISTICS_JOB')
    expect(sql).toContain("odb_scheduler.enable_job('ADMIN_SCHEDULER_FAILURES_JOB')")
    expect(sql).toContain('INSERT INTO ODBVUE.app_scheduler_collection (id) VALUES (1)')
    expect(sql).toContain('DEFAULT 1440 NOT NULL')
    expect(sql).toContain('overlap_minutes BETWEEN 1 AND 10080')
    const start = sql.indexOf('PROCEDURE collect_scheduler_failures IS')
    const collector = sql.slice(start, sql.indexOf('END collect_scheduler_failures;', start))
    expect(collector).toContain(
      'SELECT watermark, overlap_minutes INTO l_watermark, l_overlap_minutes FROM app_scheduler_collection WHERE id = 1 FOR UPDATE',
    )
    expect(collector).toContain(
      "GREATEST(l_watermark, LEAST(l_as_of, l_watermark + INTERVAL '1' DAY))",
    )
    expect(sql).toContain('LEFT JOIN app_scheduler_failures f ON f.log_id = r.log_id')
    expect(sql).toContain('f.log_id IS NULL')
    expect(sql).toContain('SYS_EXTRACT_UTC(failed_run.actual_start_date)')
    expect(sql).toContain("r.status = 'FAILED'")
    expect(sql).toContain('r.actual_start_date IS NOT NULL')
    expect(collector).toContain(
      "r.log_date >= FROM_TZ(l_watermark - NUMTODSINTERVAL(l_overlap_minutes, 'MINUTE'), 'UTC')",
    )
    expect(collector).toContain("r.log_date < FROM_TZ(l_end_at, 'UTC')")
    expect(sql).toContain('INSERT INTO app_scheduler_failures (log_id, started_at)')
    expect(collector).toContain(
      "possible_gap_since IS NULL AND l_watermark < l_as_of - INTERVAL '1' DAY",
    )
    expect(collector.indexOf('watermark = l_end_at')).toBeGreaterThan(
      collector.indexOf('INSERT INTO app_scheduler_failures'),
    )
    expect(collector).toContain('SAVEPOINT scheduler_collection_start')
    expect(collector).toContain('ROLLBACK TO scheduler_collection_start;\n      RAISE;')
  })

  it('serves bounded server-aggregated UTC intervals with explicit coverage to admins only', async () => {
    const { adminPackage, migration } = await migrations['00000000000003-admin']()
    const endpoint = compileApplicationEndpoints(adminPackage.application())
      .find((item) => item.effectivePattern === 'statistics')!
      .toNode()
    expect(endpoint.source).toContain("odb_auth.has_role(v_auth_user_id, 'admin')")
    expect(endpoint.source).toContain("'bucketStart' VALUE")
    expect(endpoint.source).toContain("'bucketEnd' VALUE")
    expect(endpoint.source).toContain("'coverage' VALUE")
    const sql = migration.compile().up().join('\n')
    const view = sql.slice(sql.indexOf('CREATE OR REPLACE VIEW'), sql.indexOf('FROM totals;'))
    expect(view).toContain('SYS_EXTRACT_UTC(SYSTIMESTAMP)')
    expect(view).toContain("SELECT 'hour', 4, 1")
    expect(view).toContain("SELECT 'day', 96, 4")
    expect(view).toContain("SELECT 'week', 672, 96")
    expect(view).toContain("SELECT 'month', 2880, 672")
    expect(view).toContain("SELECT 'all', quarters")
    expect(view).toContain('SUM(v.value)')
    expect(view).toContain('v.bucket_start >= b.start_at AND v.bucket_start < b.stop_at')
    expect(view).toContain('(FLOOR(EXTRACT(MINUTE FROM as_of) / 15) + 1) * 15')
    expect(view).toContain(
      "metric <> 'jobs' AND started_at <= as_of AND stop_at > started_at THEN NVL(observed, 0)",
    )
    expect(view).toContain(
      "metric <> 'jobs' AND start_at >= started_at AND stop_at <= as_of THEN 'covered'",
    )
    expect(view).toContain(
      "metric <> 'jobs' AND started_at <= as_of AND stop_at > started_at THEN 'partial'",
    )
    expect(view).toContain("WHEN observed IS NOT NULL THEN 'partial' ELSE 'unknown'")
    expect(view).not.toMatch(/user_scheduler|odb_auth|odb_audit|odb_emails/)
    const readStart = sql.indexOf('PROCEDURE read_statistics', sql.indexOf('PACKAGE BODY'))
    const read = sql.slice(readStart, sql.indexOf('END read_statistics;', readStart))
    expect(read).toContain('FROM app_dashboard ORDER BY metric ASC, period ASC, bucket_start ASC')
    expect(read).not.toContain('collect_statistics')
    expect(read).not.toContain('odb_audit_logs')
  })

  it('protects health summary and component endpoints with the admin role', async () => {
    const { adminPackage } = await migrations['00000000000003-admin']()
    const endpoints = compileApplicationEndpoints(adminPackage.application())
    for (const path of ['health', 'health/:component']) {
      const endpoint = endpoints.find((item) => item.effectivePattern === path)
      expect(endpoint?.toNode().source).toContain("odb_auth.has_role(v_auth_user_id, 'admin')")
    }
  })

  it('exposes admin-only paged usage without credentials or full file scans', async () => {
    const { adminPackage } = await migrations['00000000000003-admin']()
    const endpoint = compileApplicationEndpoints(adminPackage.application())
      .find((item) => item.effectivePattern === 'storage/endpoints')!
      .toNode()
    expect(endpoint.source).toContain("odb_auth.has_role(v_auth_user_id, 'admin')")
    expect(endpoint.source).toContain("'nextCursor' VALUE")
    const sql = adminPackage.toSQLUp()
    const start = sql.indexOf('PROCEDURE list_storage_endpoints', sql.indexOf('PACKAGE BODY'))
    const list = sql.slice(start, sql.indexOf('END list_storage_endpoints;', start))
    expect(list).toContain('FROM odb_storage_usage u')
    expect(list).toContain('LEFT JOIN odb_storage_s3_endpoints e ON e.id = u.s3_endpoint_id')
    expect(list).toContain('SELECT u.id, u.backend, u.file_count, u.total_bytes, e.endpoint')
    expect(list).toContain('INSTR(LOWER(name), LOWER(TRIM(p_search)))')
    expect(list).toMatch(/ORDER BY [\w.]*id ASC FETCH FIRST NVL\(p_limit, 25\) \+ 1 ROWS ONLY/)
    expect(list).not.toContain('odb_storage_files')
    expect(list).not.toContain('access_key')
    expect(list).not.toContain('secret_key')
    const doc = generateApplicationOpenApi(adminPackage.application())
    expect(doc.paths).toHaveProperty('/admin/storage/endpoints')
  })

  it('exposes admin-only paged storage metadata and history without file bytes or worker secrets', async () => {
    const { adminPackage, migration } = await migrations['00000000000003-admin']()
    const endpoints = compileApplicationEndpoints(adminPackage.application()).filter((endpoint) =>
      ['storage', 'storage/:id', 'users/:id/storage'].includes(endpoint.effectivePattern),
    )
    expect(endpoints).toHaveLength(3)
    for (const endpoint of endpoints) {
      expect(endpoint.toNode().source).toContain("odb_auth.has_role(v_auth_user_id, 'admin')")
    }

    const globalList = endpoints
      .find((endpoint) => endpoint.effectivePattern === 'storage')!
      .toNode()
    const userList = endpoints
      .find((endpoint) => endpoint.effectivePattern === 'users/:id/storage')!
      .toNode()
    const details = endpoints
      .find((endpoint) => endpoint.effectivePattern === 'storage/:id')!
      .toNode()
    expect(globalList.source).toContain("'nextCursor' VALUE")
    expect(userList.source).toContain("'nextCursor' VALUE")
    expect(userList.params).toContainEqual(
      expect.objectContaining({ name: 'id', sourceType: 'URI' }),
    )
    expect(details.source).toMatch(/p_references => v_output_\d+/)
    expect(details.source).toMatch(/p_transfers => v_output_\d+/)
    const detailResponseNames = details.params
      .filter((param) => param.sourceType === 'RESPONSE')
      .map((param) => param.name)
    expect(detailResponseNames).toEqual(
      expect.arrayContaining([
        'id',
        'ownerId',
        'fileName',
        'fileSize',
        'meta',
        'references',
        'transfers',
      ]),
    )
    expect(detailResponseNames).not.toContain('content')
    expect(detailResponseNames).not.toContain('objectKey')
    expect(detailResponseNames).not.toContain('writerToken')

    const sql = migration.compile().up().join('\n')
    const globalStart = sql.indexOf('PROCEDURE list_storage', sql.indexOf('PACKAGE BODY'))
    const globalSql = sql.slice(globalStart, sql.indexOf('END list_storage;', globalStart))
    expect(globalSql).toContain('INSTR(LOWER(file_name), LOWER(TRIM(p_search)))')
    expect(globalSql).toContain(
      'ORDER BY created_at DESC, id DESC FETCH FIRST NVL(p_limit, 25) + 1 ROWS ONLY',
    )
    expect(globalSql).toContain('p_owner_id IS NULL OR owner_id = p_owner_id')
    expect(globalSql).not.toContain('content')

    const userStart = sql.indexOf('PROCEDURE list_user_storage', sql.indexOf('PACKAGE BODY'))
    const userSql = sql.slice(userStart, sql.indexOf('END list_user_storage;', userStart))
    expect(userSql).toContain('FROM odb_auth_users WHERE id = p_id')
    expect(userSql).toContain('owner_id = p_id')
    expect(userSql.indexOf('owner_id = p_id')).toBeLessThan(
      userSql.indexOf('ORDER BY created_at DESC'),
    )

    const detailsStart = sql.indexOf('PROCEDURE get_storage', sql.indexOf('PACKAGE BODY'))
    const detailsSql = sql.slice(detailsStart, sql.indexOf('END get_storage;', detailsStart))
    expect(detailsSql).toContain('FROM odb_storage_refs WHERE id_storage = p_id')
    expect(detailsSql).toContain('FROM odb_storage_transfers WHERE storage_id = p_id')
    expect(detailsSql).toContain('ADMIN_STORAGE_NOT_FOUND')
    expect(detailsSql).not.toContain('content')
    expect(detailsSql).not.toContain('object_key')
    expect(detailsSql).not.toContain('writer_token')

    const document = generateApplicationOpenApi(adminPackage.application())
    expect(document.paths).toHaveProperty('/admin/storage')
    expect(document.paths).toHaveProperty('/admin/storage/{id}')
    expect(document.paths).toHaveProperty('/admin/users/{id}/storage')
    expect(document.components.schemas.AdminGetStorageResponse?.properties).toHaveProperty('meta')
    expect(
      document.components.schemas.AdminGetStorageResponse?.properties.checksumSha256,
    ).toMatchObject({ type: ['string', 'null'] })
    expect(document.components.schemas.AdminGetStorageResponse?.properties).toHaveProperty(
      'transfers',
    )
  })

  it('exposes admin-only email history and metadata without message content', async () => {
    const { adminPackage, migration } = await migrations['00000000000003-admin']()
    const endpoints = compileApplicationEndpoints(adminPackage.application()).filter(
      (endpoint) =>
        endpoint.effectivePattern === 'emails' || endpoint.effectivePattern === 'emails/:id',
    )
    expect(endpoints).toHaveLength(2)
    for (const endpoint of endpoints) {
      expect(endpoint.toNode().source).toContain("odb_auth.has_role(v_auth_user_id, 'admin')")
    }
    const list = endpoints.find((endpoint) => endpoint.effectivePattern === 'emails')!.toNode()
    expect(list.source).toContain("'nextCursor' VALUE")
    expect(list.source).toContain(`TO_CHAR(`)
    expect(list.source).toContain(`YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"`)
    expect(list.params.find((param) => param.name === 'items')?.resultColumns).toEqual(
      expect.arrayContaining([
        { name: 'to_recipients', type: 'string', nullable: true },
        { name: 'cc_recipients', type: 'string', nullable: true },
        { name: 'bcc_recipients', type: 'string', nullable: true },
      ]),
    )
    const details = endpoints
      .find((endpoint) => endpoint.effectivePattern === 'emails/:id')!
      .toNode()
    expect(details.source).toContain("'addresses' VALUE")
    expect(details.source).toContain("'attachments' VALUE")
    expect(details.source).toContain("'references' VALUE")
    expect(details.source).toContain("'entityType' VALUE")
    expect(details.source).toContain("'entityId' VALUE")
    expect(details.source).toContain("'relationship' VALUE")
    expect(details.source).toContain("'bodyLength' VALUE")
    expect(details.source).toContain("'fileName' VALUE")
    expect(details.source).toContain("'fileSize' VALUE")
    expect(details.source).not.toContain("'content' VALUE")
    const responseNames = details.params
      .filter((param) => param.sourceType === 'RESPONSE')
      .map((param) => param.name)
    expect(responseNames).toEqual([
      'id',
      'subject',
      'priority',
      'status',
      'created',
      'delivered',
      'attempts',
      'postponed',
      'error',
      'bodyLength',
      'addresses',
      'attachments',
      'references',
    ])
    const attachmentColumns = details.params.find(
      (param) => param.name === 'attachments',
    )?.resultColumns
    expect(attachmentColumns?.map((column) => column.name)).toEqual(['file_name', 'file_size'])
    expect(details.params.find((param) => param.name === 'references')?.resultColumns).toEqual([
      { name: 'entity_type', type: 'string', nullable: false },
      { name: 'entity_id', type: 'string', nullable: false },
      { name: 'relationship', type: 'string', nullable: false },
    ])
    const sql = migration.compile().up().join('\n')
    const listStart = sql.indexOf('PROCEDURE list_emails', sql.indexOf('PACKAGE BODY'))
    const listSql = sql.slice(listStart, sql.indexOf('END list_emails;', listStart))
    for (const [type, name] of [
      ['To', 'toRecipients'],
      ['Cc', 'ccRecipients'],
      ['Bcc', 'bccRecipients'],
    ]) {
      expect(listSql).toContain(`candidate.addr_type = '${type}'`)
      expect(listSql).toContain(`AS "${name}"`)
    }
    expect(listSql).toContain("ON OVERFLOW TRUNCATE '...' WITH COUNT")
    expect(listSql).not.toContain('MIN(candidate.addr_addr)')
    expect(listSql).toContain('INSTR(LOWER(subject), LOWER(TRIM(p_search)))')
    expect(listSql).toContain(
      "candidate.addr_type = 'To' OR candidate.addr_type = 'Cc' OR candidate.addr_type = 'Bcc'",
    )
    expect(listSql).toContain('EXISTS (SELECT 1 FROM odb_emails_addr candidate')
    expect(listSql).toContain('INSTR(LOWER(candidate.addr_addr), LOWER(TRIM(p_address)))')
    expect(listSql).toContain("entity_type = 'auth.user'")
    expect(listSql).toContain('entity_id = p_user_id')
    expect(listSql).toContain("relationship = 'recipient'")
    expect(listSql.indexOf('entity_id = p_user_id')).toBeLessThan(
      listSql.indexOf('ORDER BY created DESC'),
    )
    expect(listSql).toContain('LOWER(candidate.addr_addr) = LOWER(TRIM(p_recipient))')
    expect(listSql).toMatch(
      /TRIM\(p_recipient\) IS NULL OR EXISTS \(SELECT 1 FROM odb_emails_addr candidate WHERE .*candidate\.addr_type = 'To' OR candidate\.addr_type = 'Cc' OR candidate\.addr_type = 'Bcc'.*LOWER\(candidate\.addr_addr\) = LOWER\(TRIM\(p_recipient\)\)/,
    )
    expect(listSql.indexOf('LOWER(candidate.addr_addr) = LOWER(TRIM(p_recipient))')).toBeLessThan(
      listSql.indexOf('ORDER BY created DESC'),
    )
    expect(listSql).toContain('created >= l_from_timestamp')
    expect(listSql).toContain('created <= l_to_timestamp')
    expect(listSql).toContain(
      'l_delivered_from_timestamp IS NULL OR delivered >= l_delivered_from_timestamp',
    )
    expect(listSql).toContain(
      'l_delivered_to_timestamp IS NULL OR delivered <= l_delivered_to_timestamp',
    )
    expect(listSql).toContain('l_delivered_from_timestamp > l_delivered_to_timestamp')
    expect(listSql).toContain('ADMIN_EMAIL_DATE_INVALID')
    expect(listSql).toContain('l_from_timestamp > l_to_timestamp')
    expect(listSql).toContain('ADMIN_EMAIL_INTERVAL_INVALID')
    expect(listSql).toContain('FXYYYY-MM-DD"T"HH24:MI:SS.FF3"Z"')
    expect(listSql.indexOf('created >= l_from_timestamp')).toBeLessThan(
      listSql.indexOf('ORDER BY created DESC'),
    )
    expect(listSql.indexOf('delivered >= l_delivered_from_timestamp')).toBeLessThan(
      listSql.indexOf('ORDER BY created DESC'),
    )
    for (const name of [
      'address',
      'recipient',
      'from',
      'to',
      'deliveredFrom',
      'deliveredTo',
      'search',
    ]) {
      expect(list.params).toContainEqual(expect.objectContaining({ name }))
      expect(list.source).toContain(`'${name}' VALUE :${name}`)
    }
    expect(listSql).toContain(
      'ORDER BY created DESC, id DESC FETCH FIRST NVL(p_limit, 25) + 1 ROWS ONLY',
    )
    expect(listSql).not.toContain('content AS')
    const bootstrapSql = (await load('00000000000000-bootstrap')).compile().up().join('\n')
    const userEmails = compileApplicationEndpoints(adminPackage.application())
      .find((endpoint) => endpoint.effectivePattern === 'users/:id/emails')!
      .toNode()
    expect(userEmails.source).toContain("odb_auth.has_role(v_auth_user_id, 'admin')")
    expect(userEmails.source).toContain("'nextCursor' VALUE")
    expect(userEmails.source).toContain("'id' VALUE :userId")
    expect(userEmails.params).toContainEqual(
      expect.objectContaining({ name: 'id', sourceType: 'URI' }),
    )
    const userStart = sql.indexOf('PROCEDURE list_user_emails', sql.indexOf('PACKAGE BODY'))
    const userSql = sql.slice(userStart, sql.indexOf('END list_user_emails;', userStart))
    expect(userSql).toContain('FROM odb_auth_users WHERE id = p_user_id')
    expect(userSql).toContain('ADMIN_USER_NOT_FOUND')
    expect(userSql).toContain('entity_id = p_user_id')
    expect(userSql.indexOf('entity_id = p_user_id')).toBeLessThan(
      userSql.indexOf('ORDER BY created DESC'),
    )
    expect(bootstrapSql).toContain('odb_emails_ix_history')
    expect(bootstrapSql).toContain(
      'created TIMESTAMP(6) DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL',
    )
    const detailStart = sql.indexOf('PROCEDURE get_email', sql.indexOf('PACKAGE BODY'))
    const detailSql = sql.slice(detailStart, sql.indexOf('END get_email;', detailStart))
    expect(detailSql).toContain('DBMS_LOB.GETLENGTH(content)')
    expect(detailSql).toContain(`TO_CHAR(created, 'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"')`)
    expect(detailSql).not.toContain('content AS "content"')
    expect(detailSql).toContain('FROM odb_emails_addr WHERE id_email = p_id')
    expect(detailSql).toContain(
      'FROM odb_emails_refs WHERE id_email = p_id ORDER BY entity_type ASC, entity_id ASC, relationship ASC',
    )
    expect(detailSql).toContain('FROM odb_emails_attc a')
    expect(detailSql).toContain('JOIN odb_storage_files s ON s.id = a.id_storage')
    expect(detailSql).toContain('s.file_name AS "fileName"')
    expect(detailSql).toContain('s.file_size AS "fileSize"')
    expect(detailSql).not.toContain('s.content')
    expect(detailSql).toContain('ADMIN_EMAIL_NOT_FOUND')
    const document = generateApplicationOpenApi(adminPackage.application())
    expect(document).toMatchObject({
      components: {
        schemas: {
          AdminListEmailsItemsItem: {
            properties: {
              toRecipients: { type: ['string', 'null'] },
              ccRecipients: { type: ['string', 'null'] },
              bccRecipients: { type: ['string', 'null'] },
            },
          },
          AdminGetEmailResponse: {
            properties: {
              bodyLength: { type: 'number' },
              delivered: { type: ['string', 'null'] },
              postponed: { type: ['string', 'null'] },
              error: { type: ['string', 'null'] },
            },
            required: expect.arrayContaining([
              'id',
              'bodyLength',
              'addresses',
              'attachments',
              'references',
            ]),
          },
        },
      },
    })
  })

  it('installs the scheduler and exposes admin-only cursor-paged jobs and run history', async () => {
    const bootstrap = await migrations['00000000000000-bootstrap']()
    const bootstrapSql = bootstrap.migration.compile().up().join('\n')
    const grants = bootstrap.schema.toSQLUp()
    expect(grants).toContain('GRANT CREATE JOB TO ODBVUE;')
    expect(grants).not.toContain('MANAGE SCHEDULER')
    expect(grants).not.toContain('CREATE ANY JOB')
    expect(grants).toContain('GRANT EXECUTE ON SYS.DBMS_SCHEDULER TO ODBVUE;')
    expect(bootstrapSql).toContain("job_type => 'STORED_PROCEDURE'")
    expect(bootstrapSql).toContain('auto_drop => FALSE')
    expect(bootstrapSql).toContain('DBMS_SCHEDULER.LOGGING_RUNS')
    expect(bootstrapSql).toContain('use_current_session => FALSE')
    expect(bootstrapSql).toContain('force => TRUE')

    const sandbox = await migrations['00000000000002-sandbox']()
    const sandboxSql = sandbox.migration.compile()
    expect(sandboxSql.up().join('\n')).toContain("'FREQ=MINUTELY;INTERVAL=1'")
    expect(sandboxSql.up().join('\n')).toContain(
      "ODBVUE.odb_scheduler.seed_job('SANDBOX_AUDIT_JOB', 'ODBVUE.PCK_SANDBOX.SCHEDULER_TICK'",
    )
    expect(sandboxSql.down().join('\n')).toContain(
      "ODBVUE.odb_scheduler.remove_seeded_job('SANDBOX_AUDIT_JOB')",
    )
    const sandboxEndpoints = compileApplicationEndpoints(
      sandbox.sandboxPackage.application(),
    ).filter(
      (item) =>
        item.effectivePattern === 'scheduler' || item.effectivePattern.startsWith('scheduler/'),
    )
    expect(sandboxEndpoints).toHaveLength(4)
    for (const endpoint of sandboxEndpoints) {
      expect(endpoint.toNode().source).toContain("odb_auth.has_role(v_auth_user_id, 'admin')")
    }
    expect(sandboxSql.up().join('\n')).toContain("event_name = 'sandbox.scheduler.tick'")
    expect(sandboxSql.up().join('\n')).toContain("'event.name', 'sandbox.scheduler.tick'")
    const schedulerAudit = sandboxEndpoints.find(
      (item) => item.effectivePattern === 'scheduler/audit',
    )!
    expect(schedulerAudit.toNode().source).toContain("'nextCursor' VALUE")
    expect(bootstrapSql).toContain(
      'SELECT enabled, state INTO p_enabled, p_state FROM user_scheduler_jobs WHERE job_name = p_name',
    )

    const { adminPackage, migration } = await migrations['00000000000003-admin']()
    const endpoints = compileApplicationEndpoints(adminPackage.application()).filter((item) =>
      item.effectivePattern.startsWith('jobs'),
    )
    expect(endpoints).toHaveLength(5)
    for (const endpoint of endpoints) {
      expect(endpoint.toNode().source).toContain("odb_auth.has_role(v_auth_user_id, 'admin')")
    }
    const sql = migration.compile().up().join('\n')
    expect(sql).toContain('FROM user_scheduler_jobs WHERE')
    expect(sql).toContain('INSTR(LOWER(job_name), LOWER(TRIM(p_search)))')
    expect(sql).toContain('ORDER BY job_name ASC FETCH FIRST NVL(p_limit, 25) + 1 ROWS ONLY')
    expect(sql).toContain('FROM user_scheduler_job_run_details WHERE job_name = p_name')
    expect(sql).toContain('SYS_EXTRACT_UTC(actual_start_date) AS "actualStartDate"')
    expect(sql).toContain('ORDER BY log_id DESC FETCH FIRST NVL(p_limit, 25) + 1 ROWS ONLY')
    expect(sql).toContain('ADMIN_JOB_NAME_INVALID')
    expect(sql).toContain('ADMIN_JOB_NOT_FOUND')
    expect(sql).toContain(
      "odb_audit.privileged_attempt(p_actor_id, 'admin.job.run', 'job', p_name, 'success')",
    )
  })

  it('reports best-effort audit failure without turning a completed scheduler action into a failed write', async () => {
    const { adminPackage, migration } = await migrations['00000000000003-admin']()
    const sql = migration.compile().up().join('\n')
    for (const action of ['enable', 'disable', 'run']) {
      const start = sql.indexOf(`PROCEDURE ${action}_job`, sql.indexOf('PACKAGE BODY'))
      const procedure = sql.slice(start, sql.indexOf(`END ${action}_job;`, start))
      const call = procedure.indexOf(`odb_scheduler.${action}_job(p_name)`)
      const audit = procedure.indexOf('odb_audit.privileged_attempt(')
      const failed = procedure.indexOf('p_audit_recorded := 0')
      expect(call).toBeGreaterThan(-1)
      expect(audit).toBeGreaterThan(call)
      expect(failed).toBeGreaterThan(audit)
      expect(procedure).toContain('p_audit_recorded := 1')
      expect(procedure).toMatch(/WHEN OTHERS THEN\s+p_audit_recorded := 0;\s+END;/)
      const endpoint = compileApplicationEndpoints(adminPackage.application()).find(
        (item) => item.effectivePattern === `jobs/:name/${action}`,
      )!
      expect(endpoint.toNode().params).toContainEqual(
        expect.objectContaining({
          name: 'auditRecorded',
          direction: 'OUT',
        }),
      )
      expect(endpoint.toNode().source).not.toContain(':status_code := 204')
    }
  })

  it('exposes admin user services with bounded search and safe typed fields', async () => {
    const { adminPackage, migration } = await migrations['00000000000003-admin']()
    const endpoints = compileApplicationEndpoints(adminPackage.application())
    expect(endpoints.map((endpoint) => endpoint.toNode().method)).toEqual([
      'GET',
      'GET',
      'GET',
      'GET',
      'GET',
      'GET',
      'GET',
      'GET',
      'GET',
      'GET',
      'DELETE',
      'DELETE',
      'GET',
      'DELETE',
      'PUT',
      'GET',
      'GET',
      'GET',
      'GET',
      'GET',
      'GET',
      'PUT',
      'GET',
      'PUT',
      'GET',
      'GET',
      'GET',
      'GET',
      'POST',
      'POST',
      'POST',
      'GET',
      'GET',
      'GET',
    ])
    expect(new Set(endpoints.map((endpoint) => endpoint.toNode().module))).toEqual(
      new Set(['admin']),
    )
    for (const endpoint of endpoints.filter((candidate) =>
      ['list_users', 'get_user', 'set_user_enabled'].includes(
        candidate.toNode().procedureName.toLowerCase(),
      ),
    )) {
      const node = endpoint.toNode()
      expect(node.source).toContain("odb_auth.has_role(v_auth_user_id, 'admin')")
      const columns = node.params.find((param) => param.resultColumns?.length)?.resultColumns
      expect(columns?.map((column) => column.name)).toEqual([
        'id',
        'username',
        'display_name',
        'enabled',
        'created_at',
        'updated_at',
      ])
      expect(node.source).toContain("WHEN 1 THEN 'true' WHEN 0 THEN 'false'")
    }
    const sql = migration.compile().up().join('\n')
    expect(sql).toContain('CURSOR_LIMIT_INVALID')
    expect(sql).toContain('v_page_limit < 1')
    expect(sql).toContain('v_page_limit > 100')
    expect(sql).toContain('FETCH FIRST NVL(p_limit, 25) + 1 ROWS ONLY')
    expect(sql).toContain("id > JSON_VALUE(p_after, '$[0]'")
    expect(sql).toContain('ORDER BY id ASC')
    expect(sql).toContain('INSTR(LOWER(username), LOWER(TRIM(p_search)))')
    expect(sql).toContain('INSTR(LOWER(display_name), LOWER(TRIM(p_search)))')
    expect(sql).toContain('WHEN NO_DATA_FOUND THEN')
    expect(sql).toContain('ADMIN_USER_NOT_FOUND')
    expect(sql).not.toContain('password_hash')
    expect(sql).not.toContain('refresh_token')
    expect(sql).toContain('UPDATE odb_auth_users')
    expect(sql).not.toMatch(/\b(?:INSERT INTO|DELETE FROM)\s+odb_auth_users/i)
    expect(JSON.stringify(adminPackage.application())).not.toContain('"kind":"raw"')
    const document = generateApplicationOpenApi(adminPackage.application()) as {
      paths: Record<string, Record<string, { security: unknown; parameters: { name: string }[] }>>
    }
    expect(Object.keys(document.paths)).toEqual([
      '/admin/emails',
      '/admin/users/{id}/emails',
      '/admin/emails/{id}',
      '/admin/storage',
      '/admin/users/{id}/storage',
      '/admin/storage/endpoints',
      '/admin/storage/{id}',
      '/admin/users',
      '/admin/users/{id}',
      '/admin/users/{id}/sessions',
      '/admin/users/{id}/sessions/{sessionId}',
      '/admin/users/{id}/identities',
      '/admin/users/{id}/identities/{identityId}',
      '/admin/users/{id}/status',
      '/admin/roles',
      '/admin/roles/{role}',
      '/admin/roles/{role}/users',
      '/admin/roles/{role}/users/available',
      '/admin/users/{id}/roles',
      '/admin/users/{id}/roles/available',
      '/admin/settings',
      '/admin/settings/{id}',
      '/admin/users/{id}/audit',
      '/admin/audit/events',
      '/admin/jobs',
      '/admin/jobs/{name}/history',
      '/admin/jobs/{name}/enable',
      '/admin/jobs/{name}/disable',
      '/admin/jobs/{name}/run',
      '/admin/health',
      '/admin/health/{component}',
      '/admin/statistics',
    ])
    expect(document.paths['/admin/users']?.get?.parameters.map((param) => param.name)).toEqual([
      'cursor',
      'limit',
      'search',
    ])
    expect(document.paths['/admin/roles']?.get?.parameters).toMatchObject([
      { name: 'cursor', in: 'query', required: false },
      { name: 'limit', in: 'query', required: false },
      { name: 'search', in: 'query', required: false },
    ])
    expect(sql).toContain('LOWER(TRIM(p_search)) IS NULL')
    expect(sql).toContain('INSTR(LOWER(role), LOWER(TRIM(p_search)))')
    expect(sql).toContain('INSTR(LOWER(description), LOWER(TRIM(p_search)))')
    expect(sql).toContain("role > JSON_VALUE(p_after, '$[0]'")
    for (const path of Object.values(document.paths)) {
      for (const operation of Object.values(path)) {
        expect(operation.security).toEqual([{ bearerAuth: [] }])
      }
    }
  })

  it('searches settings by ID without exposing secret values, and updates existing rows only', async () => {
    const { adminPackage, migration } = await migrations['00000000000003-admin']()
    const nodes = compileApplicationEndpoints(adminPackage.application()).map((endpoint) =>
      endpoint.toNode(),
    )
    const list = nodes.find((node) => node.procedureName.toLowerCase() === 'list_settings')!
    const update = nodes.find((node) => node.procedureName.toLowerCase() === 'update_setting')!
    for (const endpoint of [list, update]) {
      expect(endpoint.source).toContain("odb_auth.has_role(v_auth_user_id, 'admin')")
    }
    expect(list.source).toContain("'nextCursor' VALUE")
    expect(list.source).toContain("'meta' VALUE v_output_3_column_3 FORMAT JSON")
    expect(
      list.params.find((param) => param.resultColumns)?.resultColumns?.map((c) => c.name),
    ).toEqual(['id', 'secret', 'readonly', 'meta', 'value'])
    expect(update.source).toContain(':status_code := 204')
    expect(update.source).toContain('v_body_json := JSON_OBJECT_T.parse(v_body)')
    expect(update.source).toContain('ODB_ERROR|400|INVALID_REQUEST')
    expect(update.params.some((param) => param.sourceType === 'RESPONSE')).toBe(false)
    const sql = migration.compile().up().join('\n')
    expect(sql).toMatch(
      /SELECT id AS "id", secret AS "secret", readonly AS "readonly", meta AS "\{\}meta", CASE WHEN secret = 'N' THEN value ELSE TO_CLOB\(NULL\) END AS "value" FROM odb_settings_store WHERE .*INSTR\(LOWER\(id\), LOWER\(TRIM\(p_search\)\)\).*ORDER BY id ASC FETCH FIRST/,
    )
    expect(sql).toContain('odb_settings.update_value(p_id, p_value)')
    expect(sql).not.toContain('APP_SETTINGS_MASTER_KEY_URI')
    expect(sql).toContain(
      "odb_audit.privileged(p_actor_id, 'admin.setting.update', 'setting', p_id, 'success')",
    )
    expect(sql).not.toMatch(/odb_settings.read|odb_settings.decrypt/)
  })

  it('filters user audit in SQL before a stable newest-first cursor page', async () => {
    const { adminPackage, migration } = await migrations['00000000000003-admin']()
    const endpoint = compileApplicationEndpoints(adminPackage.application())
      .find((candidate) => candidate.effectivePattern === 'users/:id/audit')!
      .toNode()
    expect(endpoint.source).toContain("odb_auth.has_role(v_auth_user_id, 'admin')")
    expect(endpoint.source).toContain("'nextCursor' VALUE")
    const sql = migration.compile().up().join('\n')
    const start = sql.indexOf('PROCEDURE list_user_audit', sql.indexOf('PACKAGE BODY'))
    const procedure = sql.slice(start, sql.indexOf('END list_user_audit;', start))
    expect(procedure).toContain('(user_id = p_id OR target_user_id = p_id)')
    expect(procedure).toContain("INSTR(',' || p_severity || ',', ',' || severity_text || ',') > 0")
    expect(procedure).toContain('event_timestamp >= l_from_timestamp')
    expect(procedure).toContain('event_timestamp <= l_to_timestamp')
    expect(procedure).toContain('FXYYYY-MM-DD"T"HH24:MI:SS.FF3"Z"')
    expect(procedure).toContain('INSTR(LOWER(event_name), LOWER(TRIM(p_message_type)))')
    expect(procedure).toContain('INSTR(LOWER(body), LOWER(TRIM(p_search)))')
    expect(procedure).toContain('ADMIN_AUDIT_SEVERITY_INVALID')
    expect(procedure).toContain('ADMIN_AUDIT_DATE_INVALID')
    expect(procedure).toContain('ADMIN_AUDIT_INTERVAL_INVALID')
    expect(procedure).toContain('ORDER BY observed_timestamp DESC, id DESC')
    expect(procedure).toContain('FETCH FIRST NVL(p_limit, 25) + 1 ROWS ONLY')
    expect(procedure.indexOf('user_id = p_id')).toBeLessThan(procedure.indexOf('FETCH FIRST'))
    expect(sql).toContain(
      "odb_audit.privileged(p_actor_id, 'admin.user.role', 'user', p_id, 'success'",
    )
    expect(sql).toContain(
      "odb_audit.privileged(p_actor_id, 'admin.user.status', 'user', p_id, 'success'",
    )
  })

  it('keeps global audit admin-only and paginates after filtering either user role', async () => {
    const { adminPackage, migration } = await migrations['00000000000003-admin']()
    const node = compileApplicationEndpoints(adminPackage.application())
      .find((endpoint) => endpoint.effectivePattern === 'audit/events')!
      .toNode()
    expect(node.source).toContain("odb_auth.has_role(v_auth_user_id, 'admin')")
    expect(node.source).toContain("'username' VALUE")
    expect(node.source).toContain("'displayName' VALUE")
    expect(node.source).toContain("'nextCursor' VALUE")
    expect(node.source).toContain(`YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"`)
    const sql = migration.compile().up().join('\n')
    expect(sql).not.toMatch(/CREATE OR REPLACE VIEW [^\n]*audit/i)
    expect(sql).toContain('FROM (SELECT logs.id, logs.observed_timestamp')
    expect(sql).toContain('LEFT JOIN odb_auth_users actor ON actor.id = logs.user_id')
    expect(sql).toContain('LEFT JOIN odb_auth_users target ON target.id = logs.target_user_id')
    expect(sql).toContain(
      'CASE WHEN actor.id IS NOT NULL THEN actor.display_name ELSE target.display_name END AS display_name',
    )
    expect(sql).toMatch(
      /p_user_id IS NULL OR user_id = p_user_id OR target_user_id = p_user_id[\s\S]*ORDER BY observed_timestamp DESC, id DESC FETCH FIRST/,
    )
    for (const predicate of [
      'user_id = p_actor_id',
      'target_type = p_target_type',
      'target_id = p_target_id',
      'event_outcome = p_outcome',
    ]) {
      expect(sql).toContain(predicate)
      expect(sql.indexOf(predicate)).toBeLessThan(sql.indexOf('END list_audit;'))
    }
  })

  it('rolls back required admin mutations when their audit write fails', async () => {
    const sql = (await load('00000000000003-admin')).compile().up().join('\n')
    for (const name of [
      'revoke_user_session',
      'revoke_all_user_sessions',
      'unlink_user_identity',
      'set_user_enabled',
      'set_user_role',
      'update_setting',
    ]) {
      const start = sql.indexOf(`PROCEDURE ${name}`, sql.indexOf('PACKAGE BODY'))
      const procedure = sql.slice(start, sql.indexOf(`END ${name};`, start))
      expect(procedure).toContain('SAVEPOINT admin_mutation')
      expect(procedure).toContain('odb_audit.privileged(')
      expect(procedure).toMatch(/WHEN OTHERS THEN\s+ROLLBACK TO admin_mutation;\s+RAISE;/)
    }
    const settingStart = sql.indexOf('PROCEDURE update_setting', sql.indexOf('PACKAGE BODY'))
    const setting = sql.slice(settingStart, sql.indexOf('END update_setting;', settingStart))
    expect(setting.match(/odb_audit\.privileged\([^;]+/g)?.join('')).not.toContain('p_value')
  })

  it('audits server errors and privileged authorization failures without request bodies', async () => {
    const failureMessages = new Map([
      ['auth.refresh', 'Refresh failed'],
      ['auth.change_password', 'Change password failed'],
      ['admin.list_audit', 'List audit failed'],
    ])
    const checkedEvents = new Set<string>()
    for (const loadModule of Object.values(migrations).slice(1)) {
      for (const app of (await loadModule()).migration.applications()) {
        for (const endpoint of compileApplicationEndpoints(app)) {
          const node = endpoint.toNode()
          const split = node.source.split(/; EXCEPTION WHEN OTHERS THEN /)
          const normalPath = `${split[0]};`
          const exceptionBody = split.slice(1).join('; EXCEPTION WHEN OTHERS THEN ')
          expect(normalPath).not.toContain('odb_audit.log(')
          if (exceptionBody.includes('odb_audit.privileged_attempt(')) {
            expect(exceptionBody).toContain(':status_code IN (401, 403)')
            expect(exceptionBody).toContain(':status_code BETWEEN 500 AND 599')
            expect(exceptionBody).not.toMatch(/USING[^;]*(v_body|:body|p_password|p_value)/i)
            expect(exceptionBody).not.toContain('odb_audit.log(')
            continue
          }
          expect(exceptionBody.match(/odb_audit\.log\(/g)).toHaveLength(1)
          const [audit] =
            exceptionBody.match(/IF :status_code BETWEEN 500 AND 599 THEN[\s\S]*?END IF;/) ?? []
          expect(audit).toBeDefined()
          const event = `${node.module}.${node.procedureName.toLowerCase()}`
          const failureMessage = failureMessages.get(event)
          if (failureMessage) {
            checkedEvents.add(event)
            expect(audit).toContain(`USING '${failureMessage}'`)
          }
          expect(audit).not.toMatch(/v_body|:body|p_password|p_refresh_token|:cookie|:code/i)
          expect(audit).toContain(`''user.id'', ${node.auth === 'anonymous' ? ':2' : ':2'}`)
          expect(node.source).toContain('v_auth_user_id VARCHAR2(32);')
          expect(audit).toMatch(/USING '[^']+', v_auth_user_id,/)
          expect(audit).toContain(`''event.name'', :3`)
          expect(audit).toContain("''event.outcome'', ''failure''")
          expect(audit).toContain(`''http.request.method'', :4`)
          expect(audit).toContain("''http.response.status_code'', TO_CHAR(:5)")
          expect(audit).toContain("''trace.id'', :6")
          expect(audit).toContain("''exception.code'', TO_CHAR(:7)")
          expect(audit).toContain("''exception.stack'', :8")
          expect(audit).toContain("''exception.stacktrace'', :9")
          const response = exceptionBody.slice(exceptionBody.indexOf(audit) + audit.length)
          expect(response).toContain("'code' VALUE v_error_code")
          expect(response).toContain("'traceId' VALUE v_trace_id")
          expect(response).not.toMatch(/SQLERRM|BACKTRACE|stacktrace/i)
        }
      }
    }
    expect(checkedEvents).toEqual(new Set(failureMessages.keys()))
  })

  it('preserves readable, user-linked session events in the auth package', async () => {
    const domain = (await load('00000000000000-bootstrap')).compile().up().join('\n')
    for (const [message, actor] of [
      ['Signed in', 'p_user_id'],
      ['Two-factor challenge started', 'l_user_id'],
      ['Recovery code consumed; authenticator enrollment required', 'l_user_id'],
      ['Session refreshed', 'l_user_id'],
      ['Signed out', 'session_to_revoke.user_id'],
    ]) {
      expect(domain).toContain(
        `odb_audit.info('${message}', odb_audit.attributes('user.id', ${actor}`,
      )
    }
  })

  it('gates role services to admins and preserves existing grants on repeated adds', async () => {
    const { adminPackage, migration } = await migrations['00000000000003-admin']()
    const nodes = compileApplicationEndpoints(adminPackage.application()).map((endpoint) =>
      endpoint.toNode(),
    )
    const [catalog, role, roleUsers, availableUsers, grants, available, mutation] = [
      'list_roles',
      'get_role',
      'list_role_users',
      'list_available_role_users',
      'list_user_roles',
      'list_available_user_roles',
      'set_user_role',
    ].map((name) => nodes.find((node) => node.procedureName.toLowerCase() === name))
    for (const node of [catalog, role, roleUsers, availableUsers, grants, available, mutation]) {
      expect(node?.source).toContain("odb_auth.has_role(v_auth_user_id, 'admin')")
    }
    expect(catalog?.source).toContain("'description' VALUE")
    expect(catalog?.source).toContain("'nextCursor' VALUE")
    expect(grants?.source).toContain("'validFrom' VALUE")
    expect(grants?.source).toContain("'validTo' VALUE")
    expect(grants?.source).toContain("'nextCursor' VALUE")
    expect(available?.source).toContain("'nextCursor' VALUE")
    for (const node of [roleUsers, availableUsers]) {
      expect(node?.source).toContain("'nextCursor' VALUE")
      expect(node?.source).toContain('p_after =>')
      expect(node?.source).toContain('p_limit =>')
      expect(node?.source).toContain('p_search =>')
    }
    expect(roleUsers?.source).toContain("'assignmentStatus' VALUE")
    expect(roleUsers?.source).toContain("'validFrom' VALUE")
    expect(roleUsers?.source).toContain("'validTo' VALUE")
    expect(mutation?.source).toContain('p_actor_id => v_auth_user_id')
    expect(mutation?.source).toContain('p_assigned =>')
    expect(mutation?.source).toContain(':status_code := 204')
    expect(mutation?.source).not.toContain('SYS_REFCURSOR')
    const sql = migration.compile().up().join('\n')
    expect(sql).toContain("p_id = p_actor_id AND p_role = 'admin' AND p_assigned = FALSE")
    expect(sql).toContain('ADMIN_SELF_ROLE_REMOVAL_FORBIDDEN')
    expect(sql).toContain('ADMIN_ROLE_NOT_FOUND')
    expect(sql).toMatch(
      /MERGE INTO odb_auth_user_roles[^\n]+WHEN NOT MATCHED THEN INSERT \(user_id, role\)/,
    )
    expect(sql.match(/MERGE INTO odb_auth_user_roles[^\n]+/)?.[0]).not.toContain('WHEN MATCHED')
    expect(sql).toContain('odb_auth.revoke_role(p_id, p_role)')
    expect(sql).toContain('ORDER BY user_id ASC, role ASC')
    expect(sql).toContain(
      'NOT EXISTS (SELECT 1 FROM odb_auth_user_roles ur WHERE (ur.user_id = p_id AND ur.role = odb_auth_roles.role))',
    )
    expect(sql).toContain(
      'NOT EXISTS (SELECT 1 FROM odb_auth_user_roles ur WHERE (ur.user_id = odb_auth_users.id AND ur.role = p_role))',
    )
    expect(sql).toContain(
      'EXISTS (SELECT 1 FROM odb_auth_user_roles ur WHERE (ur.user_id = odb_auth_users.id AND ur.role = p_role))',
    )
    expect(sql).toContain("ur.valid_from > SYS_EXTRACT_UTC(SYSTIMESTAMP) THEN 'scheduled'")
    expect(sql).toContain("ur.valid_to <= SYS_EXTRACT_UTC(SYSTIMESTAMP)) THEN 'expired'")
    expect(sql).toContain('FROM odb_auth_users WHERE enabled = 1')
  })

  it('sets an explicit boolean status with trusted actor context and revokes sessions on disable', async () => {
    const { adminPackage, migration } = await migrations['00000000000003-admin']()
    const endpoint = compileApplicationEndpoints(adminPackage.application()).find(
      (candidate) => candidate.toNode().method === 'PUT',
    )!
    const node = endpoint.toNode()
    expect(node.source).toContain("odb_auth.has_role(v_auth_user_id, 'admin')")
    expect(node.source).toContain('p_actor_id => v_auth_user_id')
    expect(node.source).toContain('set_user_enabled')
    const sql = migration.compile().up().join('\n')
    expect(sql).toContain('IF p_enabled IS NULL THEN')
    expect(sql).toContain('ADMIN_USER_STATUS_INVALID')
    expect(sql).toContain('p_id = p_actor_id')
    expect(sql).toContain('ADMIN_SELF_DISABLE_FORBIDDEN')
    expect(sql).toContain('FOR UPDATE')
    expect(sql).toContain('IF l_current_enabled != l_requested_enabled THEN')
    expect(sql).toContain('l_requested_enabled := 1')
    expect(sql).toContain('l_requested_enabled := 0')
    expect(sql).toContain('enabled = l_requested_enabled')
    expect(sql).toContain('updated_at = SYS_EXTRACT_UTC(SYSTIMESTAMP)')
    expect(sql).toContain('IF p_enabled = FALSE THEN')
    expect(sql).toContain('token_version = token_version + 1')
    expect(sql).toContain('UPDATE odb_auth_sessions')
    expect(sql).toContain('revoked_at = SYS_EXTRACT_UTC(SYSTIMESTAMP)')
    expect(sql).toContain('user_id = p_id AND revoked_at IS NULL')
    const document = generateApplicationOpenApi(adminPackage.application()) as {
      paths: Record<
        string,
        Record<
          string,
          {
            parameters: { name: string }[]
            requestBody: { content: { 'application/json': { schema: unknown } } }
          }
        >
      >
    }
    const operation = document.paths['/admin/users/{id}/status']?.put
    expect(operation?.parameters.map((param) => param.name)).toEqual(['id'])
    expect(operation?.requestBody.content['application/json'].schema).toMatchObject({
      type: 'object',
      properties: { enabled: { type: 'boolean' } },
    })
  })

  it('serializes admin removal and disable before checking active grants and locking users', async () => {
    const sql = (await load('00000000000003-admin')).compile().up().join('\n')
    const procedure = (name: string) => {
      const start = sql.indexOf(`PROCEDURE ${name}(`)
      expect(start).toBeGreaterThanOrEqual(0)
      const bodyStart = sql.indexOf(`PROCEDURE ${name}(`, start + 1)
      expect(bodyStart).toBeGreaterThan(start)
      return sql.slice(bodyStart, sql.indexOf(`END ${name};`, bodyStart))
    }
    const guard = procedure('protect_last_admin')
    expect(guard).toContain("FROM odb_auth_roles WHERE role = 'admin' FOR UPDATE")
    expect(guard).toContain("ur.role = 'admin'")
    expect(guard).toContain('u.enabled = 1')
    expect(guard).toContain('ur.valid_from <= SYS_EXTRACT_UTC(SYSTIMESTAMP)')
    expect(guard).toContain('ur.valid_to > SYS_EXTRACT_UTC(SYSTIMESTAMP)')
    expect(guard).toContain(
      'u.id = p_id AND (ur.valid_to IS NULL OR ur.valid_to > SYS_EXTRACT_UTC(SYSTIMESTAMP))',
    )
    expect(guard).toContain('u.id != p_id AND ur.valid_to IS NULL')
    expect(guard.match(/ur\.valid_to > SYS_EXTRACT_UTC\(SYSTIMESTAMP\)/g)).toHaveLength(1)
    expect(guard).toContain('ADMIN_LAST_ADMIN')
    const status = procedure('set_user_enabled')
    const role = procedure('set_user_role')
    expect(status.indexOf('protect_last_admin(p_id)')).toBeLessThan(status.indexOf('FOR UPDATE'))
    expect(role.indexOf('protect_last_admin(p_id)')).toBeLessThan(role.indexOf('FOR UPDATE'))
    expect(status).toContain('protect_last_admin(p_id)')
    expect(role).toContain('protect_last_admin(p_id)')
  })

  it('serializes every existing typed cursor service using its OpenAPI camelCase row names', async () => {
    const packages = [
      (await migrations['00000000000001-app']()).appPackage,
      (await migrations['00000000000002-sandbox']()).sandboxPackage,
      (await migrations['00000000000003-admin']()).adminPackage,
    ]
    let cursorResponses = 0
    for (const pkg of packages) {
      for (const endpoint of compileApplicationEndpoints(pkg.application())) {
        const node = endpoint.toNode()
        for (const parameter of node.params.filter((param) => param.resultColumns?.length)) {
          cursorResponses++
          expect(node.source).toContain('SYS_REFCURSOR;')
          expect(node.source).toContain('JSON_ARRAY_T := JSON_ARRAY_T();')
          expect(node.source).toContain(`'${parameter.name}' VALUE`)
          expect(node.source).toContain('_json FORMAT JSON')
          expect(endpoint.toSQLUp()).not.toContain("p_param_type         => 'RESULTSET'")
          for (const column of parameter.resultColumns ?? []) {
            const name = oracleParameterName(column.name, { stripPrefix: false })
            expect(node.source).toContain(`'${name}' VALUE`)
          }
        }
      }
    }
    expect(cursorResponses).toBeGreaterThanOrEqual(5)
  })

  it('installs the Knoba migration with role-protected sources, chat and settings APIs', async () => {
    const { knobaPackage, migration } = await migrations['00000000000004-knoba']()
    const sql = migration.compile().up().join('\n')
    expect(sql).toContain('knb_documents')
    expect(sql).toContain('knb_chunks')
    expect(sql).toContain('knb_index_jobs')
    expect(sql).toContain('knb_chunk_vectors')
    expect(sql).toContain('knowledge-chat')
    expect(sql).toContain('knowledge-admin')
    expect(sql).toContain('knowledge-read-all')
    expect(sql).toContain('knowledge-sources')
    expect(sql).toContain('knowledge-settings')
    expect(knobaPackage.application).toBeTypeOf('function')
  })

  it('searches only ready chunks from the active model using vector distance', async () => {
    const { knobaPackage } = await migrations['00000000000004-knoba']()
    const sql = knobaPackage.toSQLUp({ schema: 'ODBVUE' })
    expect(sql).toContain('id AS "id"')
    expect(sql).toContain('FROM knb_chunks c JOIN knb_documents d ON c.document_id = d.id')
    expect(sql).toContain("d.status = 'READY'")
    expect(sql).toContain('JOIN knb_chunk_vectors v ON v.chunk_id = c.id')
    expect(sql).toContain('c.model_name = l_model')
    expect(sql).toContain(
      'pck_ai_models.embed(l_model, TO_CLOB(l_query_prefix || p_question), l_embedding)',
    )
    expect(sql).toContain('VECTOR_DISTANCE(v.embedding, TO_VECTOR(l_embedding), COSINE)')
    expect(sql).toContain("WHERE id = 'KNOBA_RETRIEVAL_LIMIT'")
    expect(sql).toContain('Invalid Knoba retrieval limit')
    expect(sql).toContain("WHERE id = 'KNOBA_RETRIEVAL_MAX_PER_DOCUMENT'")
    expect(sql).toContain("WHERE id = 'KNOBA_RETRIEVAL_MAX_DISTANCE'")
    expect(sql).toContain('ROW_NUMBER() OVER (PARTITION BY c.document_id')
    expect(sql).toContain('r.document_rank <= l_per_document')
    expect(sql).toContain('l_max_distance IS NULL OR CASE WHEN')
    expect(sql).toContain('d.embedding_dimensions = l_query_dimensions')
    expect(sql).toContain('d.model_object_id = l_current_model_object_id')
    expect(sql).toContain("WHERE id = 'KNOBA_MODEL_MAX_INPUT_BYTES'")
    expect(sql).toContain(
      "'Configure a matching vocabulary and token budget or an explicit input byte limit for model ' || p_model_name",
    )
    expect(sql).toContain('KNOBA_QUERY_TOO_LONG')
    expect(sql).toContain("object_type = 'MINING MODEL'")
    expect(sql).toContain('l_retrieval_limit != TRUNC(l_retrieval_limit)')
    expect(sql).toContain('FETCH FIRST l_retrieval_limit ROWS ONLY')
    expect(sql).not.toContain('REGEXP_LIKE(c.content, TRIM(p_question))')
    const endpoint = compileApplicationEndpoints(knobaPackage.application())
      .find((item) => item.effectivePattern === 'search')!
      .toNode()
    expect(
      endpoint.params
        .find((parameter) => parameter.name === 'items')
        ?.resultColumns?.map((column) => oracleParameterName(column.name, { stripPrefix: false })),
    ).toEqual([
      'id',
      'documentId',
      'collectionId',
      'collectionName',
      'chunkIndex',
      'sourceOffset',
      'sourceLength',
      'content',
      'fileName',
      'mimeType',
      'fileSize',
      'distance',
      'score',
      'position',
    ])
  })

  it('builds bounded authorized text and vector candidates and fuses their ranks', async () => {
    const { knobaPackage, migration } = await migrations['00000000000004-knoba']()
    const sql = knobaPackage.toSQLUp({ schema: 'ODBVUE' })
    const search = sql.slice(sql.lastIndexOf('PROCEDURE search'))
    expect(search).toContain("IF l_mode != 'KEYWORD' THEN")
    expect(search).toContain("IF l_mode != 'SEMANTIC' THEN")
    expect(search).toContain("REGEXP_SUBSTR(p_question, '[[:alnum:]][[:alnum:]_-]*'")
    expect(search).toContain('KNOBA_TEXT_QUERY_TOO_LONG')
    expect(search).toContain('CONTAINS(c.content, l_text_query, 1) > 0')
    expect(search).toContain('FETCH FIRST l_vector_limit ROWS ONLY')
    expect(search).toContain('FETCH FIRST l_text_limit ROWS ONLY')
    expect(search).toContain('FULL OUTER JOIN')
    expect(search).toContain('1 / (l_rrf_k + vr.vector_rank)')
    expect(search).toContain('1 / (l_rrf_k + tr.text_rank)')
    expect(search).toContain('r.score DESC, r.id ASC')
    expect(search).toContain('r.document_rank = 1')
    expect(search).toContain('r.document_rank <= l_per_document')
    expect(search).toContain('ORDER BY score DESC, id ASC')
    expect(search).toContain("'search.query'")
    expect(search).toContain("'search.mode'")
    expect(search).toContain("'search.result_count'")
    expect(search).toContain("'search.ranking_method'")
    expect(search).toContain("'success'")
    expect(search).toContain("'failure'")
    expect(
      search.match(/collection_permissions\.permission = 'knoba\.collection\.read\.'/g)?.length,
    ).toBeGreaterThanOrEqual(2)
    const statements = migration.compile().up().join('\n')
    expect(statements).toContain('CREATE INDEX ODBVUE.KNB_CHUNKS_TEXT_IDX')
    expect(statements).toContain('KNOBA_TEXT_SYNC_JOB')
    expect(sql).toContain("CTXSYS.CTX_DDL.SYNC_INDEX(idx_name => 'ODBVUE.KNB_CHUNKS_TEXT_IDX')")
  })

  it('builds search audit attributes with PL/SQL JSON objects in both outcomes', async () => {
    const { knobaPackage } = await migrations['00000000000004-knoba']()
    const sql = knobaPackage.toSQLUp({ schema: 'ODBVUE' })
    const search = sql.slice(sql.lastIndexOf('PROCEDURE search'))
    expect(search).toContain('l_audit_attributes JSON_OBJECT_T;')
    expect(search.match(/l_audit_attributes := JSON_OBJECT_T\(\);/g)).toHaveLength(2)
    expect(search.match(/l_audit_attributes\.put\('search\.query', p_question\);/g)).toHaveLength(2)
    expect(
      search.match(/l_audit_attributes\.put\('search\.result_count', l_result_count\);/g),
    ).toHaveLength(2)
    expect(search).toContain("l_audit_attributes.put('event.outcome', 'success');")
    expect(search).toContain("l_audit_attributes.put('event.outcome', 'failure');")
    expect(search).toContain("odb_audit.info('Knoba search', l_audit_attributes.to_clob());")
    expect(search).toContain("odb_audit.error('Knoba search', l_audit_attributes.to_clob());")
    expect(search).not.toContain("odb_audit.info('Knoba search', JSON_OBJECT(")
    expect(search).not.toContain("odb_audit.error('Knoba search', JSON_OBJECT(")
  })

  it('grants Oracle Text execution before package installation', async () => {
    const { migration } = await migrations['00000000000004-knoba']()
    const baseline = migration.compile().up().join('\n')
    const grant = 'GRANT EXECUTE ON CTXSYS.CTX_DDL TO ODBVUE;'
    expect(baseline.indexOf(grant)).toBeGreaterThanOrEqual(0)
    expect(baseline.indexOf(grant)).toBeLessThan(
      baseline.indexOf('CREATE OR REPLACE PACKAGE ODBVUE.PCK_KNOBA_BLUE'),
    )
  })

  it('requires Knoba administration for document previews', async () => {
    const { knobaPackage } = await migrations['00000000000004-knoba']()
    const endpoint = compileApplicationEndpoints(knobaPackage.application()).find(
      (item) => item.effectivePattern === 'documents/:id/text',
    )!
    expect(endpoint.toNode().source).toContain(
      "odb_auth.has_role(v_auth_user_id, 'knowledge-admin')",
    )
    expect(endpoint.toNode().source).not.toContain(
      "odb_auth.has_role(v_auth_user_id, 'knowledge-search')",
    )
  })

  it('uses the single Knoba admin role for all source and model operations', async () => {
    const { knobaPackage } = await migrations['00000000000004-knoba']()
    const endpoints = compileApplicationEndpoints(knobaPackage.application())
    const administrative = endpoints.filter(
      (endpoint) =>
        endpoint.effectivePattern.startsWith('documents') ||
        endpoint.effectivePattern.startsWith('models') ||
        endpoint.effectivePattern === 'jobs' ||
        endpoint.effectivePattern === 'reindex',
    )
    expect(administrative.length).toBeGreaterThan(10)
    for (const endpoint of administrative) {
      const source = endpoint.toNode().source
      expect(source).toContain("odb_auth.has_role(v_auth_user_id, 'knowledge-admin')")
      expect(source).toContain("odb_auth.has_role(v_auth_user_id, 'admin')")
      expect(source).not.toContain("odb_auth.has_role(v_auth_user_id, 'knowledge-sources')")
      expect(source).not.toContain("odb_auth.has_role(v_auth_user_id, 'knowledge-settings')")
      expect(source).not.toContain("odb_auth.has_role(v_auth_user_id, 'knowledge-read-all')")
    }
    const search = endpoints.find((endpoint) => endpoint.effectivePattern === 'search')!.toNode()
    expect(search.source).toContain("odb_auth.has_role(v_auth_user_id, 'knowledge-read-all')")
  })

  it('scopes collection discovery, status and search to active role grants', async () => {
    const { knobaPackage, migration } = await migrations['00000000000004-knoba']()
    const sql = knobaPackage.toSQLUp()
    for (const [procedure, alias] of [
      ['list_collections', 'knb_collections'],
      ['read_status', 'read_collection'],
      ['search', 'read_collection'],
    ]) {
      const start = sql.indexOf(`PROCEDURE ${procedure}(`, sql.indexOf('PACKAGE BODY'))
      const section = sql.slice(start, sql.indexOf(`END ${procedure};`, start))
      expect(section).toContain(
        `collection_permissions.permission = 'knoba.collection.read.' || ${alias}.id`,
      )
      expect(section).toContain('collection_grants.valid_from <= SYS_EXTRACT_UTC(SYSTIMESTAMP)')
      expect(section).toContain('collection_grants.valid_to > SYS_EXTRACT_UTC(SYSTIMESTAMP)')
      expect(section).toContain('collection_users.enabled = 1')
    }
    const chat = sql.slice(sql.indexOf('PROCEDURE search(', sql.indexOf('PACKAGE BODY')))
    expect(chat).toContain('read_collection.active = 1')
    expect(chat).toContain('p_collection_id IS NULL OR read_collection.id = p_collection_id')
    expect(chat).toContain('read_membership.document_id = d.id')
    expect(chat).not.toContain('d.collection_id')
    expect(chat).not.toContain('JOIN knb_document_collections')
    const migrationSql = migration.compile().up().join('\n')
    expect(migrationSql).toContain('CREATE TABLE ODBVUE.knb_collections')
    expect(migrationSql).toContain('knoba.collection.read.00000000000000000000000000000000')
    expect(migrationSql).toContain('CREATE TABLE ODBVUE.knb_document_collections')
  })

  it('seeds General access after the chat role in a separate migration statement', async () => {
    const { migration } = await migrations['00000000000004-knoba']()
    const statements = splitSqlStatements(emitMigrationSql(migration.compile().up()))
    const role = statements.findIndex((statement) =>
      statement.includes("odb_auth.define_role('knowledge-chat'"),
    )
    const permission = statements.findIndex((statement) =>
      statement.includes(
        "odb_auth.grant_permission('knowledge-chat', 'knoba.collection.read.00000000000000000000000000000000')",
      ),
    )
    expect(role).toBeGreaterThanOrEqual(0)
    expect(permission).toBeGreaterThan(role)
    expect(statements[role]).not.toContain('grant_permission')
    expect(statements[permission]).not.toContain('define_role')
  })

  it('moves search role assignments and collection permissions without touching Knoba data', async () => {
    const roleUpgrade = (await load('00000000000005-knoba-search-role')).compile().up().join('\n')
    const serviceUpgrade = (await load('00000000000006-knoba-search')).compile().up().join('\n')
    expect(roleUpgrade).toContain("odb_auth.define_role('knowledge-search'")
    expect(roleUpgrade).toContain('old_user_roles.valid_from')
    expect(roleUpgrade).toContain('old_user_roles.valid_to')
    expect(roleUpgrade).toContain('old_permissions.permission')
    expect(roleUpgrade).toContain('old_user_roles.role = p_source')
    expect(roleUpgrade).toContain('old_permissions.role = p_source')
    expect(roleUpgrade).toContain('Conflicting Knoba search role grants')
    expect(roleUpgrade).toContain('NOT (EXISTS')
    expect(roleUpgrade).not.toMatch(/DROP TABLE/i)
    expect(serviceUpgrade).toContain(
      "ODBVUE.knb_search_role_upgrade.move_grants('knowledge-chat', 'knowledge-search')",
    )
    expect(serviceUpgrade).not.toMatch(/DROP TABLE|DELETE FROM ODBVUE\.knb_/i)
  })

  it('locks membership changes, retains a collection and never rewrites chunks or embeddings', async () => {
    const { knobaPackage } = await migrations['00000000000004-knoba']()
    const sql = knobaPackage.toSQLUp()
    const body = sql.indexOf('PACKAGE BODY')
    const membership = sql.slice(
      sql.indexOf('PROCEDURE set_document_collection(', body),
      sql.indexOf('END set_document_collection;', body),
    )
    expect(membership).toContain('FROM knb_collections WHERE')
    expect(membership).toContain('FROM knb_documents WHERE')
    expect(membership.match(/FOR UPDATE/g)).toHaveLength(2)
    expect(membership).toContain('l_active PLS_INTEGER')
    expect(membership).toContain('l_active = 0')
    expect(membership).toContain('INSERT INTO knb_document_collections')
    expect(membership).toContain('DELETE FROM knb_document_collections')
    expect(membership).toContain('KNOBA_DOCUMENT_COLLECTION_REQUIRED')
    expect(membership).not.toContain('knb_chunks')
    expect(membership).not.toContain('knb_chunk_vectors')
    const upload = sql.slice(
      sql.indexOf('PROCEDURE upload_document(', body),
      sql.indexOf('END upload_document;', body),
    )
    expect(upload).toContain("NVL(p_collection_id, '00000000000000000000000000000000')")
    expect(upload).toContain('INSERT INTO knb_document_collections')
    const list = sql.slice(
      sql.indexOf('PROCEDURE list_documents(', body),
      sql.indexOf('END list_documents;', body),
    )
    expect(list).toContain('LISTAGG(document_collection.collection_name')
    expect(list).toContain('document_membership.document_id = knb_documents.id')
    expect(list).toContain('document_membership.collection_id = p_collection_id')
    const remove = sql.slice(
      sql.indexOf('PROCEDURE delete_collection(', body),
      sql.indexOf('END delete_collection;', body),
    )
    expect(remove).toContain('KNOBA_COLLECTION_NOT_EMPTY')
    expect(remove).toContain('FROM knb_document_collections WHERE collection_id = p_id')
    expect(remove).toContain('FOR UPDATE')
    const update = sql.slice(
      sql.indexOf('PROCEDURE update_collection(', body),
      sql.indexOf('END update_collection;', body),
    )
    expect(update).toContain('KNOBA_GENERAL_REQUIRED')
    expect(update).toContain('active = l_active_flag')
  })

  it('indexes real embeddings and serializes model changes with indexing', async () => {
    const { knobaPackage, migration } = await migrations['00000000000004-knoba']()
    const sql = knobaPackage.toSQLUp({ schema: 'ODBVUE' })
    const worker = sql.slice(sql.indexOf('PROCEDURE index_job IS'), sql.indexOf('END index_job;'))
    const extraction = sql.slice(
      sql.indexOf('PROCEDURE extract_document(', sql.indexOf('PACKAGE BODY')),
      sql.indexOf('END extract_document;'),
    )
    const procedure = knobaPackage
      .application()
      .procedures.find((proc) => proc.name === 'index_job')
    expect(procedure).toBeDefined()
    expect(JSON.stringify(procedure?.body)).not.toContain('"kind":"raw"')
    expect(worker).toContain("WHERE status = 'QUEUED' ORDER BY created_at ASC, id ASC")
    expect(worker).toContain('SAVEPOINT index_start')
    expect(worker).toContain("WHERE id = 'KNOBA_ACTIVE_MODEL' FOR UPDATE NOWAIT")
    expect(worker).toContain(
      'INSERT INTO knb_index_jobs (id, parent_id, document_id, job_type, status, progress) SELECT',
    )
    expect(worker).toContain('LEFT JOIN knb_index_jobs q ON')
    expect(worker).toContain('q.id IS NULL')
    expect(extraction).toContain('PRAGMA AUTONOMOUS_TRANSACTION')
    expect(extraction).toContain('odb_storage.read(l_owner, l_storage')
    expect(extraction).toContain('DBMS_LOB.CONVERTTOCLOB')
    expect(extraction).toContain('DBMS_VECTOR_CHAIN.UTL_TO_TEXT(l_content')
    expect(extraction).toContain(
      'SELECT owner_id, storage_id, extracted_text, extraction_version INTO l_owner, l_storage, l_text, l_extraction_version',
    )
    expect(extraction).toContain('l_extraction_version')
    expect(extraction).toContain('UPDATE knb_documents SET extracted_text = l_text')
    expect(extraction).toContain('Document contains no extractable text')
    expect(extraction.indexOf('COMMIT;')).toBeGreaterThan(
      extraction.indexOf('UPDATE knb_documents SET extracted_text = l_text'),
    )
    expect(extraction).toContain('ROLLBACK;')
    for (const lob of ['l_text', 'l_content', 'l_meta']) {
      expect(extraction.match(new RegExp(`DBMS_LOB.FREETEMPORARY\\(${lob}\\)`, 'g'))).toHaveLength(
        2,
      )
    }
    expect(worker).toContain('extract_document(j.document_id)')
    expect(worker.indexOf('extract_document(j.document_id)')).toBeLessThan(
      worker.indexOf('SELECT extracted_text, chunk_config'),
    )
    expect(worker).toContain('pck_ai_models.embed(l_model, l_embedding_input, l_embedding)')
    expect(worker).toContain('INSERT INTO knb_chunk_vectors')
    expect(worker).toContain('DELETE FROM knb_chunks WHERE document_id = j.document_id')
    expect(worker).toContain('DBMS_VECTOR_CHAIN.UTL_TO_CHUNKS')
    expect(worker).toContain("l_chunk_metadata.get_number('chunk_offset')")
    expect(worker).toContain("l_chunk_metadata.get_number('chunk_length')")
    expect(worker).toContain('l_previous_chunk_config = l_chunk_config')
    expect(worker).toContain('DELETE FROM knb_chunk_vectors')
    expect(worker).toContain('l_previous_model_object_id != l_current_model_object_id')
    expect(worker).toContain('validate_embedding(l_model, l_embedding')
    expect(worker).toContain('Model changed during indexing; retry the document')
    expect(worker).toContain('Passage exceeds the model input limit; reindex required')
    expect(worker).toContain("status = 'READY', model_name = l_model")
    expect(worker).toContain('ROLLBACK TO index_start')
    expect(worker).toContain("status = 'FAILED', error = l_error")
    expect(worker).toContain("UPDATE knb_documents SET status = 'FAILED', error = l_error")
    expect(worker).toContain('WHERE id = j.document_id')
    expect(worker).toContain('DBMS_LOB.ISTEMPORARY(l_text)')
    expect(worker).toContain('DBMS_LOB.ISTEMPORARY(l_embedding)')
    expect(extraction).toContain('DBMS_LOB.ISTEMPORARY(l_content)')
    expect(extraction).toContain('DBMS_LOB.FREETEMPORARY(l_content)')
    expect(worker).not.toContain('l_failures')
    expect(worker).not.toContain('One or more Knoba indexing jobs failed')
    expect(worker).toMatch(/COMMIT;\s+END LOOP;/)
    expect(sql).toContain('KNOBA_FILE_SIZE_MISMATCH')
    expect(sql).toContain('KNOBA_UNSUPPORTED_FILE_TYPE')
    expect(sql).toContain('\\.(txt|md|csv|pdf|doc|docx|xls|xlsx|ppt|pptx|html|htm|rtf)$')
    const up = migration.compile().up().join('\n')
    expect(up).toContain('REFERENCES ODBVUE.knb_chunks(id) ON DELETE CASCADE')
    expect(up.indexOf('CREATE TABLE ODBVUE.knb_chunk_vectors')).toBeLessThan(
      up.indexOf('CREATE OR REPLACE PACKAGE ODBVUE.PCK_KNOBA_BLUE'),
    )
  })

  it('splits native chunks by model byte budget while retaining source locations', async () => {
    const { knobaPackage } = await migrations['00000000000004-knoba']()
    const sql = knobaPackage.toSQLUp()
    const worker = sql.slice(sql.indexOf('PROCEDURE index_job IS'), sql.indexOf('END index_job;'))

    expect(worker).toContain("'normalize' VALUE 'none', 'limit' VALUE 4000, 'vocabulary' VALUE")
    expect(worker).toContain('ABSENT ON NULL RETURNING JSON')
    expect(worker).toContain(
      "'normalize' VALUE l_chunk_normalize, 'limit' VALUE 4000 RETURNING JSON",
    )
    expect(worker).not.toContain("'limit' VALUE l_chunk_byte_limit")
    expect(worker).toContain(
      'LENGTHB(SUBSTR4(l_chunk, l_fragment_start, l_middle)) <= l_chunk_byte_limit',
    )
    expect(worker).toContain('LENGTHB(l_normalized_fragment) > l_chunk_byte_limit')
    expect(worker).toContain('A source character exceeds the model input limit')
    expect(worker).toContain('A normalized character exceeds the model input limit')
    expect(worker).toContain('Oracle returned inconsistent chunk source offsets')
    expect(worker).toContain('DBMS_LOB.SUBSTR(l_text, LENGTH2(l_chunk), l_offset)')
    expect(worker).toContain('l_source_length < LENGTH2(l_chunk)')
    expect(worker).toContain('l_offset + l_source_length > DBMS_LOB.GETLENGTH(l_text) + 1')
    expect(worker).toContain(
      "REGEXP_LIKE(SUBSTR(l_text, l_offset + LENGTH2(l_chunk), l_source_length - LENGTH2(l_chunk)), '[^[:space:]]')",
    )
    expect(worker).toContain('INSTR4(SUBSTR4(l_chunk, l_fragment_start, l_fragment_length)')
    expect(worker).toContain('LENGTH2(SUBSTR4(l_chunk, 1, l_fragment_start - 1))')
    expect(worker).toContain('LENGTH2(l_fragment)')
    expect(worker).toContain('l_fragment_length * l_overlap / l_chunk_size')
    expect(worker).toContain("'native-v3:'")
    expect(worker).toContain('Document exceeds the configured chunk limit')
    expect(worker).toContain("IF l_chunk_by = 'auto' THEN")
    expect(worker).toContain("l_chunk_by := 'vocabulary'")
    expect(worker).toContain('l_model_token_budget := l_max_input_tokens - 32')
    expect(worker).toContain('token_budget(l_passage_prefix || l_normalized_fragment')
    expect(worker).toContain('Model tokenizer changed during indexing; retry the document')
  })

  it('fails jobs clearly when the active or resumed indexing model is unavailable', async () => {
    const { knobaPackage } = await migrations['00000000000004-knoba']()
    const sql = knobaPackage.toSQLUp()
    const start = sql.indexOf('PROCEDURE require_installed_model(', sql.indexOf('PACKAGE BODY'))
    const check = sql.slice(start, sql.indexOf('END require_installed_model;', start))
    const worker = sql.slice(sql.indexOf('PROCEDURE index_job IS'), sql.indexOf('END index_job;'))

    expect(check).toContain('IF p_model_name IS NULL THEN')
    expect(check).toContain('No indexing model is configured')
    expect(check).toContain('FROM user_mining_models')
    expect(check).toContain('model_name = p_model_name')
    expect(check).toContain("algorithm = 'ONNX'")
    expect(check).toContain('FROM knb_model_installs pending_install')
    expect(check).toContain('pending_install.model_name = user_mining_models.model_name')
    expect(check).toContain("pending_install.status != 'INSTALLED'")
    expect(check).toContain('IF l_count != 1 THEN')
    expect(check).toContain('Indexing model is not installed or its installation is incomplete')
    expect(worker).toMatch(
      /IF j\.total_chunks IS NOT NULL THEN\s+l_model := j\.model_name;\s+require_installed_model\(l_model\);/,
    )
    expect(worker.indexOf('SAVEPOINT index_start')).toBeLessThan(
      worker.indexOf('require_installed_model(l_model)'),
    )
    expect(worker.indexOf('require_installed_model(l_model)')).toBeLessThan(
      worker.indexOf("IF j.job_type = 'REINDEX'"),
    )
    expect(worker.lastIndexOf('require_installed_model(l_model)')).toBeLessThan(
      worker.indexOf('extract_document(j.document_id)'),
    )
    expect(worker).toContain('ROLLBACK TO index_start')
    expect(worker).toContain("UPDATE knb_documents SET status = 'FAILED', error = l_error")
  })

  it('enforces document limits before storage or embeddings and lists the shared knowledge base', async () => {
    const { knobaPackage, migration } = await migrations['00000000000004-knoba']()
    const sql = knobaPackage.toSQLUp()
    const section = (name: string) => {
      const start = sql.indexOf(`PROCEDURE ${name}(`, sql.indexOf('PACKAGE BODY'))
      return sql.slice(start, sql.indexOf(`END ${name};`, start))
    }
    const upload = section('upload_document')
    const list = section('list_documents')
    const worker = sql.slice(sql.indexOf('PROCEDURE index_job IS'), sql.indexOf('END index_job;'))
    const up = migration.compile().up().join('\n')
    expect(up).toContain("'KNOBA_MAX_FILE_SIZE_MB', '25'")
    expect(up).toContain("'KNOBA_MAX_EXTRACTED_CHARS', '500000'")
    expect(up).toContain("'KNOBA_MAX_CHUNKS_PER_DOCUMENT', '1000'")
    expect(upload.indexOf('KNOBA_FILE_TOO_LARGE')).toBeLessThan(upload.indexOf('odb_storage.write'))
    expect(upload).toContain('DBMS_LOB.GETLENGTH(p_content)')
    expect(worker.indexOf('Extracted text exceeds the configured character limit')).toBeLessThan(
      worker.indexOf('pck_ai_models.embed'),
    )
    expect(worker.indexOf('Document exceeds the configured chunk limit')).toBeLessThan(
      worker.indexOf('pck_ai_models.embed'),
    )
    expect(list).not.toContain('owner_id =')
    expect(list).toContain("status != 'DELETED'")
    expect(
      compileApplicationEndpoints(knobaPackage.application())
        .find(
          (endpoint) =>
            endpoint.effectivePattern === 'documents' && endpoint.effectiveMethod === 'GET',
        )
        ?.toNode().source,
    ).toContain("odb_auth.has_role(v_auth_user_id, 'knowledge-admin')")
    expect(up).not.toContain('embedding_json')
  })

  it('drains a freshly queried queue within a configurable budget, committing each job', async () => {
    const { knobaPackage, migration } = await migrations['00000000000004-knoba']()
    const sql = knobaPackage.toSQLUp()
    const worker = sql.slice(sql.indexOf('PROCEDURE index_job IS'), sql.indexOf('END index_job;'))
    const outer = worker.indexOf('WHILE (l_found_work = TRUE')
    const lock = worker.indexOf('FOR UPDATE NOWAIT', outer)
    const recover = worker.indexOf('recover_index_jobs()', lock)
    const query = worker.indexOf('FOR j IN', recover)
    const commit = worker.indexOf('COMMIT;', query)
    expect(outer).toBeGreaterThan(-1)
    expect(lock).toBeGreaterThan(outer)
    expect(recover).toBeGreaterThan(lock)
    expect(query).toBeGreaterThan(recover)
    expect(commit).toBeGreaterThan(query)
    expect(worker).toContain('ORDER BY created_at ASC, id ASC FETCH FIRST 1 ROWS ONLY')
    expect(worker).toContain("NUMTODSINTERVAL(l_budget_seconds, 'SECOND')")
    expect(worker).toContain('l_budget_seconds < 1')
    expect(worker).toContain('l_budget_seconds > 86400')
    expect(worker).toContain('l_budget_seconds != TRUNC(l_budget_seconds)')
    expect(worker).toMatch(/recover_index_jobs\(\);\s+l_found_work := FALSE;\s+FOR j IN/)
    expect(worker).toMatch(/LOOP\s+l_found_work := TRUE;\s+l_error := NULL;/)
    expect(worker).toMatch(/refresh_reindex\(\);\s+END LOOP;\s+COMMIT;\s+END LOOP;/)
    expect(worker.slice(query, commit)).not.toContain('RETURN;')
    expect(worker).not.toContain('One or more Knoba indexing jobs failed')
    expect(migration.compile().up().join('\n')).toContain("'KNOBA_INDEX_BUDGET_SECONDS', '55'")
  })

  it('locks globally before choosing work and publishes recoverable running states without releasing that lock', async () => {
    const { knobaPackage } = await migrations['00000000000004-knoba']()
    const sql = knobaPackage.toSQLUp()
    const worker = sql.slice(sql.indexOf('PROCEDURE index_job IS'), sql.indexOf('END index_job;'))
    expect(worker.indexOf('FOR UPDATE NOWAIT')).toBeLessThan(worker.indexOf('FOR j IN'))
    expect(worker).toContain('PRAGMA EXCEPTION_INIT(indexing_busy, -54)')
    expect(worker).toContain('WHEN indexing_busy THEN')
    expect(worker).toContain('Skipped: another indexing operation holds the global lock.')
    expect(worker.indexOf('recover_index_jobs()')).toBeLessThan(worker.indexOf('FOR j IN'))
    expect(worker.indexOf('start_index_job(j.id, j.document_id)')).toBeLessThan(
      worker.indexOf('SAVEPOINT index_start'),
    )
    const start = sql.slice(
      sql.indexOf('PROCEDURE start_index_job(', sql.indexOf('PACKAGE BODY')),
      sql.indexOf('END start_index_job;'),
    )
    expect(start).toContain('PRAGMA AUTONOMOUS_TRANSACTION')
    expect(start).toContain("status = 'RUNNING'")
    expect(start).toContain("status = 'INDEXING'")
    expect(start).toContain('COMMIT;')
    expect(start).toContain('ROLLBACK;\n      RAISE;')
    expect(worker).toContain('DBMS_UTILITY.FORMAT_ERROR_BACKTRACE')
    expect(worker).toContain('SET output = l_output')
    expect(worker.indexOf('SET output = l_output')).toBeLessThan(worker.lastIndexOf('COMMIT;'))
    const recovery = sql.slice(
      sql.indexOf('PROCEDURE recover_index_jobs IS'),
      sql.indexOf('END recover_index_jobs;'),
    )
    expect(recovery).toContain("WHERE job_type = 'INDEX' AND status = 'RUNNING'")
    expect(recovery).toContain('WHERE parent_id = duplicate.id')
    expect(recovery).toContain("status = 'CANCELLED'")
    expect(recovery).toContain('Superseded duplicate reindex batch.')
    expect(recovery).toContain(
      "ORDER BY CASE WHEN status = 'RUNNING' THEN 0 ELSE 1 END ASC, created_at ASC, id ASC",
    )
  })

  it('updates only batch-linked queued documents and keeps the batch active until children finish', async () => {
    const { knobaPackage } = await migrations['00000000000004-knoba']()
    const sql = knobaPackage.toSQLUp()
    expect(sql).toContain('UPDATE knb_index_jobs child SET parent_id = j.id')
    expect(sql).toContain("child.parent_id = j.id AND child.status = 'QUEUED'")
    expect(sql).not.toContain('j.parent_id = j.id')
    const batch = sql.slice(
      sql.indexOf('PROCEDURE refresh_reindex IS'),
      sql.indexOf('END refresh_reindex;'),
    )
    expect(batch).toContain(
      "COUNT(CASE WHEN (c.status = 'COMPLETE' OR (c.status = 'FAILED' OR c.status = 'CANCELLED')) THEN 1 ELSE NULL END)",
    )
    expect(batch).toContain("WHEN l_finished < l_total THEN 'RUNNING'")
    expect(batch).toContain("WHEN l_failures > 0 THEN 'FAILED' ELSE 'COMPLETE'")
    expect(batch).toContain('WHEN l_total = 0 THEN 100')
    expect(batch).toContain('WHEN l_finished = l_total THEN SYS_EXTRACT_UTC(SYSTIMESTAMP)')
    expect(batch).toContain('FROM knb_index_jobs c WHERE c.parent_id = batch.id')
    const reindexStart = sql.indexOf('PROCEDURE reindex(', sql.indexOf('PACKAGE BODY'))
    const reindex = sql.slice(reindexStart, sql.indexOf('END reindex;', reindexStart))
    expect(reindex).toContain('FOR UPDATE NOWAIT')
    expect(reindex).toContain('KNOBA_INDEXING_BUSY')
    expect(reindex).toContain('KNOBA_REINDEX_ACTIVE')
    expect(reindex).toContain("status = 'QUEUED' OR status = 'RUNNING'")
    expect(reindex.indexOf('KNOBA_REINDEX_ACTIVE')).toBeLessThan(
      reindex.indexOf('INSERT INTO knb_index_jobs'),
    )
    const selectStart = sql.indexOf('PROCEDURE select_model(', sql.indexOf('PACKAGE BODY'))
    const select = sql.slice(selectStart, sql.indexOf('END select_model;', selectStart))
    expect(select.indexOf('reindex(p_job_id, l_count)')).toBeLessThan(
      select.indexOf('odb_settings.update_value'),
    )
  })

  it('paginates unified model states and records the model for each new reindex batch', async () => {
    const { knobaPackage, migration } = await migrations['00000000000004-knoba']()
    const sql = knobaPackage.toSQLUp()
    const listStart = sql.indexOf('PROCEDURE list_models(', sql.indexOf('PACKAGE BODY'))
    const list = sql.slice(listStart, sql.indexOf('END list_models;', listStart))
    expect(list).toContain('FULL OUTER JOIN knb_model_installs i')
    expect(list).toContain('LEFT JOIN knb_index_jobs j')
    expect(list).toContain("newer.job_type = 'REINDEX'")
    expect(list).toContain('newer.created_at > j.created_at')
    expect(list).toContain('newer.id > j.id')
    expect(list).toContain('newer.id IS NULL')
    expect(list).toContain("'INSTALL_FAILED'")
    expect(list).toContain("'REINDEX_QUEUED'")
    expect(list).toContain("'REINDEX_RUNNING'")
    expect(list).toContain("'REINDEX_COMPLETE'")
    expect(list).toContain("'REINDEX_FAILED'")
    expect(list).toContain('FETCH FIRST NVL(p_limit, 25) + 1 ROWS ONLY')
    const reindexStart = sql.indexOf('PROCEDURE reindex(', sql.indexOf('PACKAGE BODY'))
    const reindex = sql.slice(reindexStart, sql.indexOf('END reindex;', reindexStart))
    expect(reindex).toContain('model_name, job_type, status, progress')
    expect(reindex).toContain('l_model')
    const selectStart = sql.indexOf('PROCEDURE select_model(', sql.indexOf('PACKAGE BODY'))
    const select = sql.slice(selectStart, sql.indexOf('END select_model;', selectStart))
    expect(select).toContain('SET model_name = UPPER(p_model_name) WHERE id = p_job_id')
    const baseline = migration.compile().up().join('\n')
    expect(baseline).toContain('CREATE INDEX ODBVUE.knb_jobs_ix_model_reindex')
    expect(baseline.indexOf('CREATE INDEX ODBVUE.knb_jobs_ix_model_reindex')).toBeLessThan(
      baseline.indexOf('PACKAGE ODBVUE.PCK_KNOBA_BLUE'),
    )
    const openapi = generateApplicationOpenApi(knobaPackage.application())
    expect(openapi.components.schemas.KnobaListModelsItemsItem?.properties).toHaveProperty('status')
    expect(openapi.components.schemas.KnobaListModelsItemsItem?.properties).toHaveProperty('error')
  })

  it('exposes corpus readiness to every Knoba role and installs job output and batch storage in the baseline', async () => {
    const { knobaPackage } = await migrations['00000000000004-knoba']()
    const endpoint = compileApplicationEndpoints(knobaPackage.application())
      .find((item) => item.effectivePattern === 'status')!
      .toNode()
    for (const role of ['knowledge-search', 'knowledge-read-all', 'knowledge-admin', 'admin']) {
      expect(endpoint.source).toContain(`odb_auth.has_role(v_auth_user_id, '${role}')`)
    }
    const doc = generateApplicationOpenApi(knobaPackage.application())
    expect(doc.components.schemas.KnobaReadStatusResponse?.properties).toHaveProperty(
      'unindexedCount',
    )
    expect(doc.components.schemas.KnobaListJobsItemsItem?.properties).toHaveProperty('output')
    expect(doc.components.schemas.KnobaListDocumentsItemsItem?.properties).toHaveProperty(
      'searchStatus',
    )
    const sql = knobaPackage.toSQLUp()
    expect(sql).toContain('d.model_name != l_model')
    expect(sql).toContain('THEN \'NOT_INDEXED\' ELSE status END AS "searchStatus"')
    expect(sql).toContain('read_membership.document_id = d.id')
    expect(sql).toContain('l_admin_flag = 1 OR EXISTS')
    expect(sql).toContain(
      "collection_permissions.permission = 'knoba.collection.read.' || read_collection.id",
    )
    const migration = (await load('00000000000004-knoba')).compile()
    const up = migration.up().join('\n')
    const jobsStart = up.indexOf('CREATE TABLE ODBVUE.knb_index_jobs')
    const jobs = up.slice(jobsStart, up.indexOf(';', jobsStart))
    expect(jobs).toContain('parent_id CHAR(32 CHAR)')
    expect(jobs).toContain('output VARCHAR2(4000 CHAR)')
    expect(up.indexOf('CREATE INDEX ODBVUE.knb_jobs_ix_parent')).toBeGreaterThan(jobsStart)
    expect(up.indexOf('CREATE INDEX ODBVUE.knb_jobs_ix_parent')).toBeLessThan(
      up.indexOf('PACKAGE ODBVUE.PCK_KNOBA_BLUE'),
    )
    expect(up).toContain('odb_scheduler.capture_output(NULL)')
    expect(up.indexOf('odb_scheduler.capture_output(NULL)')).toBeLessThan(
      up.indexOf("odb_scheduler.enable_job('KNOBA_INDEXING_JOB')"),
    )
    expect(migration.down().join('\n')).not.toContain('DROP PACKAGE ODBVUE.odb_scheduler')
  })

  it('restricts model management and provides a paginated installed-model catalog', async () => {
    const { knobaPackage } = await migrations['00000000000004-knoba']()
    const endpoints = compileApplicationEndpoints(knobaPackage.application())
    for (const [pattern, method] of [
      ['models', 'GET'],
      ['models/huggingface', 'POST'],
      ['models/active', 'PUT'],
    ]) {
      const endpoint = endpoints
        .find((item) => item.effectivePattern === pattern && item.effectiveMethod === method)!
        .toNode()
      expect(endpoint.source).toContain("odb_auth.has_role(v_auth_user_id, 'knowledge-admin')")
      expect(endpoint.source).toContain("odb_auth.has_role(v_auth_user_id, 'admin')")
    }
    const list = endpoints
      .find((item) => item.effectivePattern === 'models' && item.effectiveMethod === 'GET')!
      .toNode()
    expect(list.params.map((parameter) => parameter.name)).toEqual(
      expect.arrayContaining(['cursor', 'limit', 'items', 'activeModel']),
    )
    expect(list.source).toContain("'activeModel' VALUE")
    const doc = generateApplicationOpenApi(knobaPackage.application())
    expect(doc.components.schemas.KnobaListModelsResponse?.properties).toHaveProperty('activeModel')
    const sql = (await load('00000000000004-knoba')).compile().up().join('\n')
    expect(sql).toContain('DBMS_VECTOR.LOAD_ONNX_MODEL_CLOUD')
    expect(sql).toContain('objectstorage[.]')
    expect(sql).toContain("AND algorithm = 'ONNX'")
  })

  it('queues model installation with a commit-resistant recovery lock', async () => {
    const { knobaPackage } = await migrations['00000000000004-knoba']()
    const endpoints = compileApplicationEndpoints(knobaPackage.application())
    for (const [pattern, method] of [
      ['models/huggingface', 'GET'],
      ['models/installs', 'GET'],
      ['models/huggingface', 'POST'],
    ]) {
      const source = endpoints
        .find(
          (endpoint) =>
            endpoint.effectivePattern === pattern && endpoint.effectiveMethod === method,
        )!
        .toNode().source
      expect(source).toContain("odb_auth.has_role(v_auth_user_id, 'knowledge-admin')")
      expect(source).toContain("odb_auth.has_role(v_auth_user_id, 'admin')")
    }

    const doc = generateApplicationOpenApi(knobaPackage.application())
    const installs = doc.components.schemas.KnobaListModelInstallsItemsItem!.properties!
    expect(installs).not.toHaveProperty('settingId')
    expect(installs).not.toHaveProperty('uri')

    const sql = (await load('00000000000004-knoba')).compile().up().join('\n')
    const workerStart = sql.indexOf('PROCEDURE install_model_job IS')
    const worker = sql.slice(workerStart, sql.indexOf('END install_model_job;', workerStart))
    expect(worker).toContain('release_on_commit => FALSE')
    expect(worker).toContain("SET status = 'QUEUED'")
    expect(worker).toContain("WHERE status = 'RUNNING'")
    expect(worker).toContain("SET status = 'RUNNING'")
    expect(worker).toContain('pck_ai_models.install_huggingface_from(')
    expect(worker).toContain('pck_ai_models.embed(')
    expect(worker).toContain("SET status = 'INSTALLED'")
    expect(worker).toContain("SET status = 'FAILED'")
    expect(worker).toContain('DBMS_LOCK.RELEASE(l_handle)')
    expect(worker.slice(0, worker.indexOf('FOR requested IN'))).not.toContain('SQLERRM')
    expect(sql).toContain('KNOBA_MODEL_INSTALL_ACTIVE')
    expect(sql).toContain('WHEN DUP_VAL_ON_INDEX THEN')
    expect(sql).toContain("'KNOBA_MODEL_INSTALL_JOB'")
    expect(sql).toContain('pending_install.model_name = user_mining_models.model_name')
    expect(sql).toContain("pending_install.status != 'INSTALLED'")
    expect(sql).toContain('l_embedding_input := TO_CLOB(l_passage_prefix || pending.content)')
    expect(sql).toContain('l_query_prefix || p_question')
    const prefixes = sql.slice(
      sql.indexOf('PROCEDURE model_prefixes(', sql.indexOf('PACKAGE BODY')),
      sql.indexOf('END model_prefixes;'),
    )
    expect(prefixes).toContain('SELECT passage_prefix, query_prefix')
    expect(prefixes).toContain('WHEN NO_DATA_FOUND THEN')
    expect(prefixes).toContain('p_passage := NULL')
    expect(prefixes).toContain('p_query := NULL')
  })

  it('installs a bounded, verified tokenizer before completing a catalog model installation', async () => {
    const { knbCatalogSetup } = await migrations['00000000000004-knoba']()
    const sql = knbCatalogSetup.toSQLUp()
    const start = sql.indexOf('PROCEDURE install_vocabulary(', sql.indexOf('PACKAGE BODY'))
    const installer = sql.slice(start, sql.indexOf('END install_vocabulary;', start))
    expect(installer).toContain('FROM odb_settings_store WHERE id = l_setting_id')
    expect(installer).toContain('FROM all_vector_vocab')
    expect(installer).toContain('UTL_HTTP.SET_FOLLOW_REDIRECT(l_request, 0)')
    expect(installer).toContain('us[.]aws[.]cdn[.]hf[.]co')
    expect(installer).toContain('l_bytes > 33554432')
    expect(installer).toContain(
      'RAWTOHEX(DBMS_CRYPTO.HASH(l_blob, DBMS_CRYPTO.HASH_SH256)) != l_sha',
    )
    expect(installer).toContain("l_model.get_string('type') != 'Unigram'")
    expect(installer).toContain('l_vocabulary.get_size() > 500000')
    expect(installer).toContain('TREAT(l_vocabulary.get(l_vocabulary_index) AS JSON_ARRAY_T)')
    expect(installer).not.toContain('l_vocabulary.get_array(')
    expect(installer).toContain('COUNT(DISTINCT token)')
    expect(installer.indexOf('create_vocabulary(l_name, l_format, l_cased)')).toBeLessThan(
      installer.indexOf('UPDATE knb_model_catalog SET vocabulary_name = l_name'),
    )
    expect(installer).toContain('UTL_HTTP.END_RESPONSE(l_response)')
    expect(installer).toContain('DBMS_LOB.FREETEMPORARY(l_blob)')
    expect(installer).toContain('RAISE;')
    const { knobaPackage } = await migrations['00000000000004-knoba']()
    const knoba = knobaPackage.toSQLUp()
    const workerStart = knoba.indexOf('PROCEDURE install_model_job IS')
    const worker = knoba.slice(workerStart, knoba.indexOf('END install_model_job;', workerStart))
    expect(worker.indexOf('knb_catalog_setup.install_vocabulary(installation.id)')).toBeGreaterThan(
      0,
    )
    expect(worker.indexOf('knb_catalog_setup.install_vocabulary(installation.id)')).toBeLessThan(
      worker.indexOf("status = 'INSTALLED'"),
    )
  })

  it('persists and starts requested reindexing after successful installation, retrying busy jobs', async () => {
    const { knobaPackage } = await migrations['00000000000004-knoba']()
    const baselineSql = (await load('00000000000004-knoba')).compile().up().join('\n')
    expect(baselineSql).toContain("reindex_after_install VARCHAR2(1 CHAR) DEFAULT 'N' NOT NULL")
    expect(baselineSql.indexOf('CREATE TABLE ODBVUE.knb_model_installs')).toBeLessThan(
      baselineSql.indexOf('PACKAGE BODY ODBVUE.PCK_KNOBA_BLUE'),
    )
    const doc = generateApplicationOpenApi(knobaPackage.application())
    const request = doc.paths['/knoba/models/huggingface']!.post!.requestBody
    expect(JSON.stringify(request)).toContain('"reindexAfterInstall":{"type":"boolean"}')
    const sql = knobaPackage.toSQLUp()
    const worker = sql.slice(
      sql.indexOf('PROCEDURE install_model_job IS'),
      sql.indexOf('END install_model_job;'),
    )
    expect(worker.indexOf("SET status = 'INSTALLED'")).toBeLessThan(
      worker.indexOf('FOR requested IN'),
    )
    expect(worker).toContain("ready.status = 'INSTALLED' AND ready.reindex_after_install = 'Y'")
    expect(worker).toContain('select_model(requested.model_name, l_job_id)')
    expect(worker).toContain('ODB_ERROR|CONFLICT|KNOBA_INDEXING_BUSY')
    expect(worker).toContain('ODB_ERROR|CONFLICT|KNOBA_REINDEX_ACTIVE')
    expect(worker).toContain('Automatic reindex could not be started.')
    expect(worker.indexOf("SET reindex_after_install = 'N', error = NULL")).toBeGreaterThan(
      worker.indexOf('select_model(requested.model_name, l_job_id)'),
    )
  })

  it('validates actual embedding dimensions before completing catalog and custom installs', async () => {
    const { knobaPackage } = await migrations['00000000000004-knoba']()
    const sql = knobaPackage.toSQLUp()
    const start = sql.indexOf('PROCEDURE install_model_job IS')
    const worker = sql.slice(start, sql.indexOf('END install_model_job;', start))
    expect(worker).toContain(
      'LEFT JOIN knb_model_catalog catalog ON catalog.model_name = pending.model_name',
    )
    expect(worker).toContain('catalog.dimensions')
    expect(worker).toContain('l_embedding_array := JSON_ARRAY_T.PARSE(l_embedding)')
    expect(worker).toContain('l_actual_dimensions := l_embedding_array.get_size()')
    expect(worker).toContain('IF l_actual_dimensions <= 0 THEN')
    expect(worker).toContain(
      'installation.dimensions IS NOT NULL AND l_actual_dimensions != installation.dimensions',
    )
    expect(worker).toContain('Embedding dimensions mismatch. Expected ')
    expect(worker).toContain('Installed model returned a malformed embedding.')
    expect(worker.indexOf('l_actual_dimensions != installation.dimensions')).toBeLessThan(
      worker.indexOf("SET status = 'INSTALLED'"),
    )
  })

  it('commits individual installation failures and reports aggregate failure after releasing the lock', async () => {
    const { knobaPackage } = await migrations['00000000000004-knoba']()
    const sql = knobaPackage.toSQLUp()
    const start = sql.indexOf('PROCEDURE install_model_job IS')
    const worker = sql.slice(start, sql.indexOf('END install_model_job;', start))
    const failureStart = worker.indexOf('WHEN OTHERS THEN')
    const loopEnd = worker.indexOf('END LOOP;', failureStart)
    const failure = worker.slice(failureStart, loopEnd)
    expect(failure).toContain('ROLLBACK;')
    expect(failure).toContain('DBMS_LOB.FREETEMPORARY(l_embedding)')
    expect(failure).toContain("SET status = 'FAILED', error = l_error")
    expect(failure).toContain('COMMIT;')
    expect(failure).toContain('l_failure_count := l_failure_count + 1')
    expect(failure).toContain(
      "l_output := SUBSTRB(l_output || installation.model_name || ': ' || l_error || CHR(10), -4000)",
    )
    expect(failure).not.toMatch(/RAISE|RETURN;/)
    const completedLoop = worker.slice(loopEnd)
    expect(completedLoop.indexOf('DBMS_LOCK.RELEASE(l_handle)')).toBeLessThan(
      completedLoop.indexOf('IF l_failure_count > 0 THEN'),
    )
    expect(completedLoop.indexOf('l_lock_held := FALSE')).toBeLessThan(
      completedLoop.indexOf('IF l_failure_count > 0 THEN'),
    )
    expect(completedLoop).toContain('IF l_lock_held = TRUE THEN')
    expect(completedLoop).toContain('DBMS_OUTPUT.PUT_LINE(l_output)')
    expect(worker).toContain('l_embedding := NULL')
    expect(worker).toContain('l_embedding_array := NULL')
    expect(worker.slice(0, worker.indexOf('FOR requested IN'))).not.toContain('SQLERRM')
  })

  it('removes only models successfully loaded by the failing attempt and records cleanup failures', async () => {
    const { knobaPackage } = await migrations['00000000000004-knoba']()
    const sql = knobaPackage.toSQLUp()
    const start = sql.indexOf('PROCEDURE install_model_job IS')
    const worker = sql.slice(start, sql.indexOf('END install_model_job;', start))
    const loading = worker.slice(
      worker.indexOf('IF l_count = 0 THEN'),
      worker.indexOf('pck_ai_models.embed('),
    )
    expect(worker).toContain('l_created_model := FALSE')
    expect(loading.indexOf('l_created_model := TRUE')).toBeGreaterThan(
      loading.indexOf('pck_ai_models.install_huggingface_from('),
    )
    const failureStart = worker.indexOf('WHEN OTHERS THEN')
    const failure = worker.slice(failureStart, worker.indexOf('END LOOP;', failureStart))
    expect(failure).toContain('IF l_created_model = TRUE THEN')
    expect(failure).toContain(
      "FROM user_mining_models WHERE model_name = installation.model_name AND algorithm = 'ONNX'",
    )
    expect(failure).toContain(
      'DBMS_VECTOR.DROP_ONNX_MODEL(model_name => installation.model_name, force => FALSE)',
    )
    expect(failure).toContain(
      'Database model cleanup failed; retry will revalidate the retained model.',
    )
    expect(failure.indexOf('DBMS_VECTOR.DROP_ONNX_MODEL')).toBeLessThan(
      failure.indexOf("SET status = 'FAILED'"),
    )
    expect(failure).not.toMatch(/RAISE|RETURN;/)
  })

  it('bounds ZIP downloads and extracts only the named ONNX entry through typed Oracle APIs', async () => {
    const bootstrap = (await migrations['00000000000000-bootstrap']()).schema.toSQLUp()
    expect(bootstrap).toContain('GRANT EXECUTE ON APEX_ZIP TO ODBVUE')
    expect(bootstrap).toContain('GRANT EXECUTE ON SYS.DBMS_LOCK TO ODBVUE')
    const sql = (await load('00000000000004-knoba')).compile().up().join('\n')
    const start = sql.indexOf('PROCEDURE install_zip(')
    const body = sql.indexOf('PROCEDURE install_zip(', start + 1)
    const install = sql.slice(body, sql.indexOf('END install_zip;', body))
    expect(install).toContain('DBMS_CLOUD.GET_OBJECT(')
    expect(install).toContain('endoffset => 1610612736')
    expect(install).toContain('DBMS_LOB.GETLENGTH(l_archive) > 1610612736')
    expect(install).toContain('APEX_ZIP.GET_DIR_ENTRIES(l_archive)')
    expect(install).toContain('l_entries.EXISTS(p_entry_name) = FALSE')
    expect(install).toContain('l_entries(p_entry_name).uncompressed_length > 1610612736')
    expect(install).toContain('APEX_ZIP.GET_FILE_CONTENT(l_archive, l_entries(p_entry_name))')
    expect(install).toContain(
      'DBMS_LOB.GETLENGTH(l_model) != l_entries(p_entry_name).uncompressed_length',
    )
    expect(install).toContain('DBMS_VECTOR.LOAD_ONNX_MODEL(')
    expect(install).not.toContain('SQLERRM')
  })

  it('creates an empty catalog for discovered Hugging Face models', async () => {
    const sql = emitMigrationSql((await load('00000000000004-knoba')).compile().up())
    const seeds = splitSqlStatements(sql).filter((statement) =>
      statement.startsWith('INSERT INTO ODBVUE.knb_model_catalog '),
    )
    expect(seeds).toHaveLength(0)
    expect(sql).toContain('KNOBA_HUGGINGFACE_REPOSITORIES')
    expect(sql).not.toContain('KNOBA_CATALOG_IDENTITY_IMMUTABLE')
  })

  it('grants model privileges before installation and recovers stranded queued documents', async () => {
    const statements = (await load('00000000000004-knoba')).compile().up()
    const sql = statements.join('\n')
    for (const grant of [
      'GRANT EXECUTE ON DBMS_CLOUD TO ODBVUE',
      'GRANT EXECUTE ON DBMS_VECTOR TO ODBVUE',
      'GRANT EXECUTE ON DBMS_VECTOR_CHAIN TO ODBVUE',
      'GRANT CREATE MINING MODEL TO ODBVUE',
      'GRANT CREATE TABLE TO ODBVUE',
    ])
      expect(sql).toContain(grant)
    expect(sql.indexOf('GRANT EXECUTE ON DBMS_VECTOR TO ODBVUE')).toBeLessThan(
      sql.indexOf('CREATE OR REPLACE PACKAGE ODBVUE.PCK_AI_MODELS_BLUE'),
    )
    expect(sql).toContain("WHERE d.status = 'QUEUED'")
    expect(sql).toContain("(j.status = 'QUEUED' OR j.status = 'RUNNING')")
    expect(sql).toContain('FROM ODBVUE.knb_index_jobs j WHERE j.document_id = d.id')
    expect(sql.indexOf("WHERE d.status = 'QUEUED'")).toBeGreaterThan(
      sql.indexOf('CREATE TABLE ODBVUE.knb_index_jobs'),
    )
    expect(sql.match(/CREATE OR REPLACE PACKAGE ODBVUE.PCK_AI_MODELS_BLUE AS/g)).toHaveLength(1)
    expect(sql.match(/CREATE OR REPLACE PACKAGE ODBVUE.PCK_KNOBA_BLUE AS/g)).toHaveLength(1)
  })

  it('authors Knoba indexing, recovery, batch status and model selection without raw statement nodes', async () => {
    const { knobaPackage } = await migrations['00000000000004-knoba']()
    for (const name of [
      'log_output',
      'recover_index_jobs',
      'start_index_job',
      'refresh_reindex',
      'index_job',
      'read_status',
      'reindex',
      'select_model',
    ]) {
      const procedure = knobaPackage.application().procedures.find((item) => item.name === name)
      expect(procedure, name).toBeDefined()
      expect(JSON.stringify(procedure?.body), name).not.toContain('"kind":"raw"')
    }
  })

  it('splits the fresh-schema baseline into ordered migrations with one owner per API package', async () => {
    expect(Object.keys(migrations)).toEqual(Object.keys(migrations).toSorted())
    expect(
      readdirSync(new URL('../../../apps/db/src/migrations/', import.meta.url))
        .filter((file) => file.endsWith('.ts'))
        .toSorted(),
    ).toEqual(Object.keys(migrations).map((file) => `${file}.ts`))
    const ordered = await Promise.all(
      Object.values(migrations).map(async (loadModule) => (await loadModule()).migration),
    )
    const compiled = ordered.map((migration) => migration.compile())
    expect(compiled.map((migration) => migration.name)).toEqual([
      '00000000000000_bootstrap',
      '00000000000001_app',
      '00000000000002_sandbox',
      '00000000000003_admin',
      '00000000000004_knoba',
      '00000000000005_knoba_search_role',
      '00000000000006_knoba_search',
    ])
    expect(ordered.map((migration) => migration.applications().map((app) => app.name))).toEqual([
      [],
      ['pck_app'],
      ['pck_sandbox'],
      ['pck_admin'],
      ['pck_knoba'],
      [],
      ['pck_knoba'],
    ])
    expect(compiled.map((migration) => migration.blueGreenObjects)).toEqual([
      [],
      ['pck_app'],
      ['pck_sandbox'],
      ['pck_admin'],
      ['pck_ai_models', 'knb_catalog_setup', 'pck_knoba'],
      ['knb_search_role_upgrade'],
      ['pck_knoba'],
    ])
    const up = compiled.map((migration) => migration.up().join('\n'))
    for (const [index, marker] of [
      [0, 'CREATE TABLE ODBVUE.odb_storage_files'],
      [0, 'CREATE TABLE ODBVUE.odb_auth_users'],
      [0, 'CREATE TABLE ODBVUE.odb_emails_queue'],
      [0, "ODBVUE.odb_auth.define_role('admin'"],
      [1, 'CREATE OR REPLACE PACKAGE ODBVUE.PCK_APP_BLUE AS'],
      [2, 'CREATE OR REPLACE PACKAGE ODBVUE.PCK_SANDBOX_BLUE AS'],
      [3, 'CREATE OR REPLACE PACKAGE ODBVUE.PCK_ADMIN_BLUE AS'],
    ] as const) {
      expect(up[index]).toContain(marker)
      expect(up.filter((sql) => sql.includes(marker))).toHaveLength(1)
    }
    expect(up[1]).not.toContain('CREATE TABLE')
    expect(up[2]).not.toContain('CREATE TABLE')
    expect(up[3]).toContain('CREATE OR REPLACE VIEW ODBVUE.app_dashboard')
  })

  it('includes Hugging Face installation and protected endpoints in the Knoba baseline', async () => {
    const migration = await load('00000000000004-knoba')
    const sql = migration.compile().up().join('\n')
    expect(sql).toContain('pck_ai_models.resolve_huggingface(')
    expect(sql).toContain('pck_ai_models.install_huggingface_from(')
    expect(sql).toContain('Installed model does not match its source metadata.')
    const document = generateApplicationsOpenApi(migration.applications()) as {
      paths: Record<string, Record<string, { security: unknown; 'x-odb-auth': unknown }>>
    }
    for (const method of ['get', 'post']) {
      const endpoint = document.paths['/knoba/models/huggingface']?.[method]
      expect(endpoint?.security).toEqual([{ bearerAuth: [] }])
      expect(endpoint?.['x-odb-auth']).toEqual({
        match: 'any',
        roles: ['knowledge-admin', 'admin'],
      })
    }
  })

  it('serves cursor-paged Hugging Face catalog results from the refreshed database cache', async () => {
    const migration = await load('00000000000004-knoba')
    const baseline = migration.compile().up().join('\n')
    expect(baseline.indexOf('CREATE TABLE ODBVUE.odb_ai_hf_models')).toBeLessThan(
      baseline.indexOf('CREATE OR REPLACE PACKAGE ODBVUE.PCK_AI_MODELS_BLUE AS'),
    )
    expect(baseline).toContain('CREATE TABLE ODBVUE.odb_ai_hf_state')
    expect(baseline).toContain('INSERT INTO ODBVUE.odb_ai_hf_state')
    const { knobaPackage } = await migrations['00000000000004-knoba']()
    const sql = knobaPackage.toSQLUp()
    const start = sql.indexOf('PROCEDURE search_huggingface(', sql.indexOf('PACKAGE BODY'))
    const search = sql.slice(start, sql.indexOf('END search_huggingface;', start))
    expect(search).toContain('FROM odb_ai_hf_state')
    expect(search).toContain('l_cached_sources != l_sources')
    expect(search).toContain('FROM odb_ai_hf_models')
    expect(search).toContain('ORDER BY id ASC')
    expect(search).not.toContain('pck_ai_models.search_huggingface')
    expect(
      JSON.stringify(
        knobaPackage
          .application()
          .procedures.find((procedure) => procedure.name === 'search_huggingface')?.body,
      ),
    ).not.toContain('"kind":"raw"')
    const document = generateApplicationOpenApi(knobaPackage.application())
    const schema = document.components.schemas.KnobaSearchHuggingfaceResponse
    expect(schema?.properties).toHaveProperty('items')
    expect(schema?.properties).toHaveProperty('nextCursor')
    expect(schema?.properties).toHaveProperty('refreshedAt')
  })

  it('uses explicit and catalog limits before the configurable tokenizer-guarded default', async () => {
    const { knobaPackage } = await migrations['00000000000004-knoba']()
    const sql = knobaPackage.toSQLUp()
    const start = sql.indexOf('PROCEDURE model_input_limit(', sql.indexOf('PACKAGE BODY'))
    const procedure = sql.slice(start, sql.indexOf('END model_input_limit;', start))
    expect(procedure).toContain('l_values.has(p_model_name)')
    expect(procedure).toContain('l_values.get_number(p_model_name)')
    expect(procedure).toContain(
      'SELECT max_input_bytes, source_kind INTO p_max_bytes, l_source_kind',
    )
    expect(procedure).toContain(
      'model_tokenizer(p_model_name, l_vocabulary_name, l_max_input_tokens)',
    )
    expect(procedure).toContain("l_values.has('*')")
    expect(procedure).toContain("l_values.get_number('*')")
    expect(procedure).toContain('p_max_bytes := 512')
    expect(procedure).toContain('p_max_bytes < 1')
    expect(procedure).toContain('p_max_bytes > 4000')
    expect(procedure).toContain('p_max_bytes != TRUNC(p_max_bytes)')
    expect(procedure.indexOf('SELECT max_input_bytes')).toBeGreaterThan(
      procedure.indexOf('l_values.get_number(p_model_name)'),
    )
    expect(procedure.indexOf("l_values.get_number('*')")).toBeGreaterThan(
      procedure.indexOf('model_tokenizer(p_model_name'),
    )
  })

  it('queues a pinned Hugging Face artifact without requiring a vocabulary', async () => {
    const { knobaPackage } = await migrations['00000000000004-knoba']()
    const sql = knobaPackage.toSQLUp()
    const start = sql.indexOf('PROCEDURE install_huggingface(', sql.indexOf('PACKAGE BODY'))
    const procedure = sql.slice(start, sql.indexOf('END install_huggingface;', start))

    expect(procedure).toContain('KNOBA_HUGGINGFACE_REPOSITORIES')
    expect(procedure).toContain(
      'pck_ai_models.resolve_huggingface(p_repository, p_revision, p_path',
    )
    expect(procedure).toContain("p_repository || '@' || p_revision || '/' || p_path")
    expect(procedure).not.toContain('l_vocabulary_config')
    expect(procedure).toContain('queue_model_install(l_id, p_reindex_after_install)')
    const queueStart = sql.indexOf('PROCEDURE queue_model_install(', sql.indexOf('PACKAGE BODY'))
    const queue = sql.slice(queueStart, sql.indexOf('END queue_model_install;', queueStart))
    expect(queue).toContain("source_kind = 'HUGGINGFACE' FOR UPDATE")
    expect(queue).toContain('KNOBA_MODEL_INSTALL_ACTIVE')
    expect(queue).toContain('KNOBA_MODEL_ALREADY_INSTALLED')
    const document = generateApplicationOpenApi(knobaPackage.application())
    expect(document.paths['/knoba/models']?.post).toBeUndefined()
    expect(document.paths['/knoba/models/catalog']).toBeUndefined()
  })

  it('validates vocabulary-free collection installs in the baseline', async () => {
    const sql = (await load('00000000000004-knoba')).compile().up().join('\n')
    expect(sql).toContain('dimensions NUMBER')
    expect(sql).toContain('KNOBA_HUGGINGFACE_REPOSITORIES')
    expect(sql).toContain('Installed model failed an input-limit embedding probe.')
    expect(sql).toContain('Model returned a non-numeric embedding')
    expect(sql).toContain('Model returned an all-zero embedding')
    expect(sql).toContain("l_chunk_by := 'characters'")
    expect(sql).toContain("l_chunk_split := 'recursively'")
  })

  it('rolls back APIs and seeds before their runtime dependencies', async () => {
    const ordered = await Promise.all(
      Object.values(migrations).map(async (loadModule) => (await loadModule()).migration),
    )
    const down = ordered
      .toReversed()
      .flatMap((migration) => migration.compile().down())
      .join('\n')
    const markers = [
      'DROP PACKAGE ODBVUE.PCK_ADMIN_BLUE',
      'DROP PACKAGE ODBVUE.PCK_SANDBOX_BLUE',
      'DROP PACKAGE ODBVUE.PCK_APP_BLUE',
      "ODBVUE.odb_settings.remove('APP_VERSION')",
      "ODBVUE.odb_settings.remove('SMTP_HOST')",
      'DROP PACKAGE ODBVUE.odb_emails',
      'DROP PACKAGE ODBVUE.odb_acl',
      'DROP PACKAGE ODBVUE.odb_google',
      'DROP PACKAGE ODBVUE.odb_auth',
      'DROP TABLE ODBVUE.odb_storage_files',
      'DROP TABLE ODBVUE.odb_settings_store',
      'DROP PACKAGE ODBVUE.odb_validation',
    ]
    const positions = markers.map((marker) => down.indexOf(marker))
    expect(positions.every((position) => position >= 0)).toBe(true)
    expect(positions).toEqual(positions.toSorted((a, b) => a - b))
  })

  it('generates separate configuration and user operations without raw statement nodes', async () => {
    const { appPackage } = await migrations['00000000000001-app']()
    expect(JSON.stringify(appPackage.application())).not.toContain('"kind":"raw"')
    const sql = appPackage.toSQLUp()
    expect(sql).toContain('PROCEDURE get_config(')
    expect(sql).toContain('PROCEDURE get_me(')
    expect(sql).not.toContain('PROCEDURE get_state(')
  })

  it('installs profile storage before identity runtime packages', async () => {
    const up = await loadUpSql()
    expect(up).toContain('CREATE TABLE ODBVUE.odb_auth_users')
    expect(up).toContain('avatar CHAR(32 CHAR)')
    expect(up.indexOf('CREATE TABLE ODBVUE.odb_storage_files')).toBeLessThan(
      up.indexOf('CREATE TABLE ODBVUE.odb_auth_users'),
    )
    expect(up.indexOf('PACKAGE ODBVUE.odb_lob AS')).toBeLessThan(
      up.indexOf('PACKAGE ODBVUE.odb_auth AS'),
    )
    expect(up).toContain('google_avatar_url VARCHAR2(2048')
    expect(up).toContain('CREATE OR REPLACE PACKAGE ODBVUE.odb_auth AS')
    expect(up).toContain('CREATE OR REPLACE PACKAGE ODBVUE.odb_google AS')
  })

  it('binds profile changes to verified identity and exposes actual provider and avatar fields', async () => {
    const migration = await load('00000000000001-app')
    const sql = migration.compile().up().join('\n')
    const app = migration.applications()[0]!
    for (const name of ['update_avatar', 'change_password']) {
      const proc = app.procedures.find((p) => p.name === name)!
      expect(proc.service?.auth).toBe('authenticated')
      expect(proc.service?.params?.context).toMatchObject({ userId: { name: 'p_user_id' } })
      expect(proc.service?.params?.body).not.toHaveProperty('userId')
    }
    const config = app.procedures.find((p) => p.name === 'get_config')!
    expect(config.service).toMatchObject({ auth: 'anonymous', path: 'config' })
    expect(config.service?.params?.response).toMatchObject({
      password: { name: 'p_password' },
      google: { name: 'p_google' },
      ldap: { name: 'p_ldap' },
      signup: { name: 'p_signup' },
      twoFactor: { name: 'p_two_factor' },
    })
    expect(config.service?.params?.response).not.toHaveProperty('user')
    const me = app.procedures.find((p) => p.name === 'get_me')!
    expect(me.service).toMatchObject({ auth: 'authenticated', path: 'me' })
    expect(me.service?.params?.context).toMatchObject({ userId: { name: 'p_subject' } })
    expect(me.service?.params?.response).toMatchObject({
      userId: { name: 'p_user_id' },
      avatarId: { name: 'p_avatar_id' },
      googleConnected: { name: 'p_google_connected' },
      roles: { name: 'p_roles' },
      permissions: { name: 'p_permissions' },
    })
    expect(me.service?.params?.response).not.toHaveProperty('password')
    const avatar = app.procedures.find((p) => p.name === 'update_avatar')!
    expect(avatar.service).toMatchObject({
      auth: 'authenticated',
      method: 'PUT',
      path: 'me/avatar',
    })
    expect(sql).toContain('odb_google.enabled()')
    expect(sql).toContain("p_signup := 'true'")
    expect(sql).toContain("p_cache_control := 'no-store'")
    const download = app.procedures.find((p) => p.name === 'download_avatar')!
    expect(download.service?.auth).toBe('authenticated')
    expect(download.service?.params?.context).toMatchObject({ userId: { name: 'p_user_id' } })
    expect(sql).toContain('PROFILE_AVATAR_NOT_FOUND')
    expect(sql).toContain(
      'odb_storage.read(p_user_id, p_id, l_file_name, l_mime_type, l_file_size, l_content, l_meta)',
    )
    expect(sql).toContain("v_body_json.get_clob(''avatar'')")
    expect(sql).toContain('odb_auth.change_password(p_user_id, p_current_password, p_password)')
    expect(sql).toContain('PASSWORD_CHANGE_PASSWORD_MISMATCH')
    const change = sql.slice(
      sql.indexOf('PROCEDURE change_password(', sql.indexOf('PACKAGE BODY ODBVUE.PCK_APP')),
    )
    expect(change).toContain(
      "p_set_cookie := '__Host-odb_refresh=' || '' || '; Path=/' || '; HttpOnly' || '; Secure' || '; SameSite=Lax' || '; Max-Age=0'",
    )
  })

  it('uses SQL numeric types for user flags returned as JSON on Oracle 19c', async () => {
    const { appPackage } = await migrations['00000000000001-app']()
    const sql = appPackage.toSQLUp()
    const me = sql.slice(
      sql.indexOf('PROCEDURE get_me(', sql.indexOf('PACKAGE BODY')),
      sql.indexOf('END get_me;'),
    )
    for (const flag of ['avatar_uploaded', 'password_connected', 'google_connected']) {
      expect(me).toContain(`p_${flag} OUT NUMBER`)
      expect(me).not.toContain(`p_${flag} OUT PLS_INTEGER`)
    }
  })

  it('streams configuration booleans and user authorization as native JSON', async () => {
    const sql = (await load('00000000000001-app')).compile().up().join('\n')
    expect(sql).toContain("'password'' VALUE v_output_0 FORMAT JSON")
    expect(sql).toContain("'google'' VALUE v_output_1 FORMAT JSON")
    expect(sql).toContain("'ldap'' VALUE v_output_2 FORMAT JSON")
    expect(sql).toContain("'signup'' VALUE v_output_3 FORMAT JSON")
    expect(sql).toContain("'twoFactor'' VALUE v_output_4 FORMAT JSON")
    expect(sql).toContain("'roles'' VALUE v_output_9 FORMAT JSON")
    expect(sql).toContain("'permissions'' VALUE v_output_10 FORMAT JSON")
    expect(sql).toContain("'avatarId'' VALUE RTRIM(v_output_6)")
    expect(sql).toContain('RETURNING CLOB STRICT) RETURNING CLOB ASCII) INTO v_json_response')
    expect(sql).toContain('p_user_id => v_output_1')
    expect(sql).toContain('p_password => v_output_0')
    expect(sql).toContain('p_signup => v_output_3')
    expect(sql).toContain("htp.p(''Cache-Control: '' || v_output_5)")
    expect(sql).toContain('v_json_amount := 8000')
    expect(sql).toContain(
      'DBMS_LOB.READ(v_json_response, v_json_amount, v_json_offset, v_json_chunk)',
    )
    expect(sql).toContain('v_json_offset := v_json_offset + v_json_amount')
    expect(sql).not.toContain("p_name               => 'user'")
    expect(sql).not.toContain("p_name               => 'providers'")
    expect(sql).not.toContain("p_name               => 'signup'")
  })

  it('guides collisions through existing-account login and preserves the destination after linking', async () => {
    const sql = (await load('00000000000001-app')).compile().up().join('\n')
    const start = sql.indexOf('PACKAGE BODY ODBVUE.PCK_APP')
    const callback = sql.slice(
      sql.indexOf('PROCEDURE google_callback(', start),
      sql.indexOf('END google_callback;', start),
    )
    expect(callback).toContain("IF l_outcome = 'conflict' THEN")
    expect(callback).toContain('l_return_path VARCHAR2(32767)')
    expect(callback).toContain("l_return_path := '/settings/account?redirect=' || UTL_URL.ESCAPE(")
    expect(callback).toContain("NVL(l_return_path, '/')")
    expect(callback).toContain("IF l_outcome = 'success' THEN")
    expect(callback).not.toContain('GOOGLE_EMAIL_EXISTS')
    expect(callback).toContain("l_callback_path := '/settings/account?google='")
    expect(callback).toContain("NVL(l_return_path, '/settings/account')")
    expect(callback).toContain("'&redirect=' || UTL_URL.ESCAPE(")
  })

  it('protects link start with bearer auth, browser origin, password and refresh-cookie binding', async () => {
    const migration = await load('00000000000001-app')
    const sql = migration.compile().up().join('\n')
    const app = migration.applications()[0]!
    const start = app.procedures.find((p) => p.name === 'google_link_start')!
    expect(start.service).toMatchObject({
      auth: 'authenticated',
      method: 'POST',
      path: 'google/link/start',
    })
    expect(start.service?.params).toMatchObject({
      body: { redirect: { name: 'p_redirect' }, password: { name: 'p_password' } },
    })
    const startBody = sql.slice(
      sql.indexOf('PROCEDURE google_link_start(', sql.indexOf('PACKAGE BODY ODBVUE.PCK_APP')),
      sql.indexOf('END google_link_start;'),
    )
    expect(startBody).toContain('GOOGLE_ORIGIN_INVALID')
    expect(startBody).toContain(
      'odb_google.start_link(p_redirect, p_subject, REGEXP_SUBSTR(p_cookie',
    )
    expect(startBody).toContain('__Host-odb_refresh=')
    expect(startBody).toContain('p_password, p_authorization_url')
    expect(startBody).not.toContain("p_set_cookie := '__Host-odb_refresh=")
    const openapi = generateApplicationOpenApi(app) as {
      paths: Record<
        string,
        Record<string, { security: unknown; responses: Record<string, unknown> }>
      >
    }
    expect(openapi.paths['/auth/google/link/start']?.post?.security).toEqual([{ bearerAuth: [] }])
    expect(openapi.paths['/auth/google/callback']?.get?.security).toEqual([])
    expect(openapi.paths['/auth/google/callback']?.get?.responses).toHaveProperty('303')
    expect(openapi.paths).not.toHaveProperty('/auth/google/link/callback')
  })

  it('uses one callback and only writes refresh cookies for successful login transactions', async () => {
    const migration = await load('00000000000001-app')
    const sql = migration.compile().up().join('\n')
    const callback = sql.slice(
      sql.indexOf('PROCEDURE google_callback(', sql.indexOf('PACKAGE BODY ODBVUE.PCK_APP')),
      sql.indexOf('END google_callback;'),
    )
    expect(callback).toContain('odb_google.complete(')
    expect(callback).toContain('__Host-odb_google=')
    expect(callback).toContain('__Host-odb_refresh=')
    expect(callback).toContain("IF l_purpose = 'link' THEN")
    expect(callback).toContain("l_callback_path := '/settings/account?google='")
    expect(callback).toContain("l_callback_path := '/login?google='")
    expect(callback).toContain("l_outcome := 'linked'")
    expect(callback).toContain("IF (l_purpose = 'login' AND l_outcome = 'success') THEN")
    expect(callback).toMatch(
      /IF \(l_purpose = 'login' AND l_outcome = 'success'\) THEN\s+p_set_cookie := '__Host-odb_refresh='/,
    )
    expect(callback.match(/p_set_cookie := '__Host-odb_refresh='/g)).toHaveLength(1)
    expect(callback).not.toMatch(/odb_auth[.](login|refresh|logout)\(/i)
    expect(sql).not.toContain('PROCEDURE google_link_callback(')
  })

  it('installs emails and seeds SMTP settings with a default port and no host ACL', async () => {
    const sql = await loadUpSql()
    expect(sql).toContain('CREATE TABLE ODBVUE.odb_emails_queue')
    expect(sql).toContain('CREATE TABLE ODBVUE.odb_emails_addr')
    expect(sql).toContain('CREATE TABLE ODBVUE.odb_emails_attc')
    expect(sql).toContain('CREATE OR REPLACE PACKAGE ODBVUE.odb_emails AS')
    for (const id of [
      'SMTP_HOST',
      'SMTP_USERNAME',
      'SMTP_PASSWORD',
      'SMTP_FROM_ADDR',
      'SMTP_FROM_NAME',
    ]) {
      expect(sql).toContain(`ODBVUE.odb_settings.write('${id}', ''`)
    }
    expect(sql).toContain(
      `ODBVUE.odb_settings.write('SMTP_PORT', '587', '{"label":"SMTP port","type":"number","rules":[{"type":"custom","params":"port"}]}')`,
    )
    expect(sql).not.toContain("ODBVUE.odb_settings.write('smtp'")
    expect(sql).toContain(
      `ODBVUE.odb_settings.write('SMTP_PASSWORD', '', '{"label":"SMTP password","type":"string","secret":"Y"}')`,
    )
    expect(sql).toContain(
      `ODBVUE.odb_settings.write('APP_SETTINGS_MASTER_KEY_URI', '', '{"label":"OCI Vault master key secret bundle URI","type":"string","readonly":"Y"}')`,
    )
    expect(sql.indexOf('CREATE OR REPLACE PACKAGE ODBVUE.odb_audit AS')).toBeLessThan(
      sql.indexOf('CREATE OR REPLACE PACKAGE ODBVUE.odb_settings AS'),
    )
    const aclPackageSql = odbAclPackage.toSQLUp({ schema: 'ODBVUE' })
    expect(sql).toContain(aclPackageSql)
    const bootstrapSql = (await load('00000000000000-bootstrap'))
      .compile()
      .up()
      .join('\n')
      .replace(aclPackageSql, '')
    expect(bootstrapSql).not.toContain('DBMS_NETWORK_ACL_ADMIN.APPEND_HOST_ACE')
    expect(bootstrapSql).not.toMatch(/odb_acl\.add_(?:http|smtp)\s*\(/i)
    const schemaSql = (await migrations['00000000000000-bootstrap']()).schema.toSQLUp()
    expect(schemaSql).toContain('GRANT EXECUTE ON UTL_SMTP TO ODBVUE')
    expect(schemaSql).toContain('GRANT EXECUTE ON SYS.DBMS_NETWORK_ACL_ADMIN TO ODBVUE;')
    expect(schemaSql).toContain('GRANT SELECT ON SYS.DBA_HOST_ACES TO ODBVUE;')
    expect(sql).not.toContain('GRANT EXECUTE ON SYS.DBMS_NETWORK_ACL_ADMIN')
    expect(sql).not.toContain('GRANT SELECT ON SYS.DBA_HOST_ACES')
    const down = (await load('00000000000000-bootstrap')).compile().down().join('\n')
    expect(down).not.toContain('DBMS_NETWORK_ACL_ADMIN.REMOVE_HOST_ACE')
    expect(down).toContain("ODBVUE.odb_settings.remove('SMTP_HOST')")
  })

  it('exposes admin-only email send, history and retry services with owner-scoped attachments', async () => {
    const migration = await load('00000000000002-sandbox')
    const sql = migration.compile().up().join('\n')
    expect(sql).toContain(
      'odb_emails.mail(p_address, p_name, p_subject, p_content, p_priority, p_id)',
    )
    expect(sql).toContain('odb_emails.attc(p_id, p_owner_id, p_attachment_id)')
    expect(sql).toMatch(/COMMIT;\s+odb_emails.send\(p_id, 300\)/)
    expect(sql).toContain('odb_emails.list(p_after, p_limit, p_items)')
    expect(sql).toContain("v_body_json.get_clob(''content'')")
    expect(sql).not.toContain('odb_emails_queue')
    const openapi = generateApplicationOpenApi(migration.applications()[0]) as {
      paths: Record<string, Record<string, { security: unknown; parameters?: { name: string }[] }>>
    }
    for (const [path, method] of [
      ['/sandbox/emails', 'post'],
      ['/sandbox/emails', 'get'],
      ['/sandbox/emails/{id}/send', 'post'],
    ]) {
      const operation = openapi.paths[path!]?.[method!]
      expect(operation?.security).toEqual([{ bearerAuth: [] }])
      expect(operation?.parameters).not.toContainEqual(expect.objectContaining({ name: 'ownerId' }))
    }
    expect(sql).toContain("odb_auth.has_role(v_auth_user_id, ''admin'')")
    expect(openapi).toMatchObject({
      components: {
        schemas: {
          SandboxListEmailsItemsItem: {
            properties: {
              id: { type: 'string' },
              attempts: { type: 'number' },
              error: { type: ['string', 'null'] },
            },
          },
        },
      },
    })
  })

  it('seeds the configured application admin credentials and role grant', async () => {
    const sql = (await load('00000000000000-bootstrap')).compile().up().join('\n')
    expect(sql).toContain("ODBVUE.odb_auth_crypto.hash_password('CustomSecure123!')")
    const grants = sql
      .match(/^DECLARE[\s\S]*?^END;\n\//gm)
      ?.filter((block) => block.includes('.grant_role('))
    expect(grants).toHaveLength(1)
    expect(grants?.[0]).toContain("'owner@example.com'")
    expect(grants?.[0]).toContain(
      "ODBVUE.odb_auth.grant_role(l_user_id, 'admin', SYS_EXTRACT_UTC(SYSTIMESTAMP), NULL)",
    )
    expect(sql).not.toContain("'admin@odbvue.com'")
  })

  it('installs storage and exposes owner-scoped upload, download, list and delete', async () => {
    const bootstrap = (await load('00000000000000-bootstrap')).compile().up().join('\n')
    expect(bootstrap).toContain('CREATE TABLE ODBVUE.odb_storage_files')
    expect(bootstrap).toContain('CREATE OR REPLACE PACKAGE ODBVUE.odb_storage AS')
    for (const setting of [
      'S3_ENABLED',
      'S3_ENDPOINT_ID',
      'S3_DEFAULT_HOT_DAYS',
      'S3_SYNC_BATCH_SIZE',
    ]) {
      expect(bootstrap).toContain(`odb_settings.write('${setting}',`)
      expect(bootstrap).toContain(`setting_value('${setting}')`)
    }
    expect(bootstrap).toContain('CREATE TABLE ODBVUE.odb_storage_s3_endpoints')
    expect(bootstrap).toContain('STORAGE_S3_ENDPOINT_IMMUTABLE')
    expect(bootstrap).toContain('access_key CLOB NOT NULL')
    expect(bootstrap).toContain('secret_key CLOB NOT NULL')
    expect(bootstrap).toContain('ODB_STORAGE_SYNC')
    expect(bootstrap).toContain("ODBVUE.odb_scheduler.enable_job('ODB_STORAGE_SYNC')")
    expect(bootstrap.toLowerCase()).toContain('odbvue.odb_emails.backfill_storage_refs;')
    const migration = await load('00000000000002-sandbox')
    const sql = migration.compile().up().join('\n')
    const list = compileApplicationEndpoints(migration.applications()[0])
      .find(
        (endpoint) => endpoint.effectivePattern === 'storage' && endpoint.effectiveMethod === 'GET',
      )
      ?.toNode()
    expect(list?.params.find((parameter) => parameter.name === 'items')?.resultColumns).toEqual(
      expect.arrayContaining([{ name: 'backend', type: 'string', nullable: false }]),
    )
    expect(bootstrap).toMatch(/SELECT[^;]*backend[^;]*FROM odb_storage_files/)
    expect(sql).toContain('odb_storage.list(p_owner_id, p_after, p_limit, p_items)')
    expect(sql).toContain(
      'odb_storage.write(p_owner_id, p_file_name, p_mime_type, p_content, p_meta, p_id)',
    )
    expect(sql).toContain(
      'odb_storage.read(p_owner_id, p_id, l_file_name, l_mime_type, l_file_size, l_binary_content, l_meta)',
    )
    expect(sql).toContain('odb_storage.remove(p_owner_id, p_id)')
    expect(sql).not.toContain('odb_lob.base64_to_blob(p_content)')
    expect(sql).toContain('v_binary_body BLOB := :body')
    expect(sql).toContain('p_content => v_binary_body')
    expect(sql).not.toContain("JSON_VALUE(v_body, ''$.content'' RETURNING VARCHAR2(32767))")
    expect(sql).toContain('wpg_docload.download_file(l_binary_content)')
    expect(sql).toContain('Content-Disposition: attachment;')
    expect(sql).not.toContain('odb_lob.blob_to_base64(l_binary_content)')
    expect(sql).not.toContain('STORAGE_BASE64_INVALID')
    expect(sql).not.toContain('STORAGE_FILE_SIZE_MISMATCH')
    expect(sql).not.toContain('odb_storage_files')
    const openapi = generateApplicationOpenApi(migration.applications()[0]) as {
      paths: Record<
        string,
        Record<
          string,
          {
            security: unknown
            parameters?: { name: string }[]
            responses: Record<string, { content: unknown }>
          }
        >
      >
    }
    for (const [path, method] of [
      ['/sandbox/storage', 'post'],
      ['/sandbox/storage', 'get'],
      ['/sandbox/storage/{id}', 'get'],
      ['/sandbox/storage/{id}', 'delete'],
    ]) {
      const operation = openapi.paths[path!]?.[method!]
      expect(operation?.security).toEqual([{ bearerAuth: [] }])
      expect(operation?.parameters).not.toContainEqual(expect.objectContaining({ name: 'ownerId' }))
    }
    expect(openapi.paths['/sandbox/storage/{id}']?.get?.responses['200']?.content).toEqual({
      'application/octet-stream': { schema: { type: 'string', format: 'binary' } },
    })
    expect(openapi.paths['/sandbox/storage']?.post).toMatchObject({
      parameters: [
        { name: 'fileName', in: 'query' },
        { name: 'mimeType', in: 'query' },
        { name: 'meta', in: 'query' },
      ],
      requestBody: {
        content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
      },
    })
  })

  it('installs app auth routes in the app API migration while keeping sandbox settings separate', async () => {
    const sql = (await load('00000000000001-app')).compile().up().join('\n')
    expect(sql).toContain('CREATE OR REPLACE PACKAGE ODBVUE.PCK_APP_BLUE AS')
    expect(sql).toContain('CREATE OR REPLACE SYNONYM ODBVUE.pck_app')
    expect(sql).toContain("p_base_path      => 'auth/'")
    expect(sql).not.toContain("p_base_path      => 'secrets/'")
    expect(sql).not.toContain("p_base_path      => 'settings/'")
    expect(sql).not.toContain('CREATE OR REPLACE PACKAGE ODBVUE.PCK_SECRETS_BLUE AS')
    expect(sql).not.toContain('CREATE OR REPLACE SYNONYM ODBVUE.pck_secrets')
  })

  it('installs the odb_settings package before application seeds', async () => {
    const sql = await loadUpSql()
    expect(sql).toContain('CREATE OR REPLACE PACKAGE ODBVUE.odb_validation AS')
    expect(sql.indexOf('CREATE OR REPLACE PACKAGE BODY ODBVUE.odb_validation AS')).toBeLessThan(
      sql.indexOf('CREATE OR REPLACE PACKAGE BODY ODBVUE.odb_settings AS'),
    )
    expect(sql).toContain('CREATE TABLE ODBVUE.odb_settings_store')
    expect(sql).toContain('CREATE OR REPLACE PACKAGE ODBVUE.odb_settings AS')
    expect(sql).toContain("ODBVUE.odb_settings.write('APP_VERSION', '1.0.0'")
    expect(sql.indexOf("ODBVUE.odb_settings.write('SANDBOX_DEMO'")).toBeGreaterThan(
      sql.indexOf('CREATE OR REPLACE PACKAGE ODBVUE.odb_settings AS'),
    )
  })

  it('installs the transport-independent odb_auth package after settings', async () => {
    const sql = await loadUpSql()
    expect(sql).toContain('CREATE OR REPLACE PACKAGE ODBVUE.odb_auth AS')
    expect(sql).toContain('odb_auth_crypto.verify_password(p_password, l_password_hash) = FALSE')
    expect(sql).toContain('IF l_presented_refresh_token_hash = l_previous_refresh_token_hash THEN')
    const authSql = sql.slice(
      sql.indexOf('CREATE OR REPLACE PACKAGE ODBVUE.odb_auth AS'),
      sql.indexOf('CREATE OR REPLACE PACKAGE ODBVUE.odb_acl AS'),
    )
    expect(authSql).not.toContain('Set-Cookie')
    expect(authSql).not.toContain('__Host-odb_refresh')
    expect(sql.indexOf('CREATE OR REPLACE PACKAGE ODBVUE.odb_settings AS')).toBeLessThan(
      sql.indexOf('CREATE OR REPLACE PACKAGE ODBVUE.odb_auth_jwt AS'),
    )
    expect(sql).toContain(
      "ODBVUE.odb_settings.write('AUTH_JWT_SECRET', LOWER(RAWTOHEX(DBMS_CRYPTO.RANDOMBYTES(32))),",
    )
    expect(sql).toContain("ODBVUE.odb_settings.write('AUTH_JWT_ISSUER', 'odbvue',")
    expect(sql).toContain("ODBVUE.odb_settings.write('AUTH_JWT_EXPIRATION_SECONDS', '900',")
    expect(sql).not.toContain('change-this-development-only')
  })

  it('exposes auth and settings services from a single pck_sandbox package', async () => {
    const migration = await load('00000000000002-sandbox')
    const sql = migration.compile().up().join('\n')
    expect(sql).toContain('CREATE OR REPLACE PACKAGE ODBVUE.PCK_SANDBOX_BLUE AS')
    expect(sql.match(/CREATE OR REPLACE PACKAGE (?:BODY )?ODBVUE\.\w+/g)).toHaveLength(2)

    expect(sql).toContain("p_base_path      => 'sandbox/auth/'")
    expect(sql).not.toContain("p_base_path      => 'auth/'")
    for (const route of ['login', 'refresh', 'logout', 'me']) {
      expect(sql).toContain(`p_pattern        => '${route}'`)
    }
    expect(sql).toContain(
      'odb_auth.begin_login(p_username, p_password, p_access_token, l_refresh_token, p_challenge, p_setup_secret)',
    )
    expect(sql).toContain("p_set_cookie := '__Host-odb_refresh=' || l_refresh_token")
    expect(sql).toContain(
      "odb_auth.refresh(REGEXP_SUBSTR(p_cookie, '(^|;[[:space:]]*)__Host-odb_refresh=([^;]*)'",
    )
    expect(sql).toContain("p_name               => 'Set-Cookie'")

    // settings are authenticated and delegate to odb_settings
    expect(sql).toContain("p_base_path      => 'sandbox/'")
    expect(sql).toContain("p_pattern        => 'settings'")
    expect(sql).toContain("p_pattern        => 'settings/:id'")
    expect(sql).toContain(
      "odb_auth.require_user(REGEXP_SUBSTR(:odb_authorization, ''^Bearer[[:space:]]+(.+)$''",
    )
    expect(sql).toContain("odb_auth.has_role(v_auth_user_id, ''admin'')")
    expect(sql).not.toContain('p_authorization IN')
    expect(sql).toContain('odb_settings.list(p_after, p_limit, p_items)')
    expect(sql).toContain('odb_settings.read_masked(p_id, p_value, p_meta)')
    expect(sql).not.toContain('odb_settings.read(p_id, p_value, p_meta)')
    expect(sql).toContain('odb_settings.update_value(p_id, p_value)')
    expect(sql).not.toContain('odb_settings.remove_editable(p_id)')
    expect(sql).not.toContain('APP_SETTINGS_MASTER_KEY_URI')
    expect(sql).toContain("ODBVUE.odb_settings.write('SANDBOX_DEMO'")
  })

  it('keeps the auth OpenAPI contract free of cookies', async () => {
    const migration = await load('00000000000001-app')
    const openapi = generateApplicationOpenApi(migration.applications()[0]) as {
      components: { schemas: Record<string, { properties: Record<string, unknown> }> }
    }
    const schemas = Object.entries(openapi.components.schemas)
    const login = schemas.find(([name]) => name.endsWith('LoginResponse'))?.[1]
    expect(login?.properties).toMatchObject({ accessToken: { type: 'string' } })
    expect(login?.properties).not.toHaveProperty('refreshToken')
    expect(login?.properties).not.toHaveProperty('setCookie')
  })

  it('wires Google code-flow endpoints without exposing provider identity claims or tokens', async () => {
    const app = await load('00000000000001-app')
    const sql = await loadUpSql()
    expect(sql).toContain('CREATE TABLE ODBVUE.odb_auth_identities')
    expect(sql).toContain('CREATE OR REPLACE PACKAGE ODBVUE.odb_google')
    expect(sql).toContain("odb_rate_limit.enforce('AUTH_GOOGLE_START_IP'")
    expect(sql).toContain("odb_rate_limit.enforce('AUTH_GOOGLE_CALLBACK_IP'")
    const appSql = (await migrations['00000000000001-app']()).appPackage.toSQLUp()
    const start = appSql.slice(
      appSql.indexOf('PROCEDURE google_start(', appSql.indexOf('PACKAGE BODY')),
      appSql.indexOf('END google_start;'),
    )
    const callback = appSql.slice(
      appSql.indexOf('PROCEDURE google_callback(', appSql.indexOf('PACKAGE BODY')),
      appSql.indexOf('END google_callback;'),
    )
    expect(start).toContain('l_app_url := odb_google.public_url()')
    expect(callback).toContain('l_app_url := odb_google.public_url()')
    expect(start).not.toContain('odb_rate_limit.')
    expect(callback).not.toContain('odb_rate_limit.')
    expect(appSql).not.toContain('read_google_app_url')
    expect(appSql).not.toContain('GOOGLE_APP_URL_INVALID')
    expect(sql).toContain('GOOGLE_ORIGIN_INVALID')
    expect(sql).toContain('p_origin IS NULL')
    expect(sql).toContain("p_fetch_site = 'cross-site'")
    expect(sql).toContain(
      'odb_google.start_login(p_redirect, p_authorization_url, l_browser_token)',
    )
    expect(sql).not.toMatch(/\bodb_google\.start\s*\(/i)
    expect(sql).toContain('__Host-odb_google=')
    expect(sql).toContain('; HttpOnly')
    expect(sql).toContain('; Secure')
    expect(sql).toContain("p_referrer_policy := 'no-referrer'")
    expect(sql).toContain("p_cache_control := 'no-store'")
    expect(sql).toContain(':status_code := 303')
    const schemaSql = (await migrations['00000000000000-bootstrap']()).schema.toSQLUp()
    expect(schemaSql).toContain('GRANT EXECUTE ON UTL_HTTP')
    expect(schemaSql).toContain('GRANT EXECUTE ON UTL_URL')
    const document = generateApplicationOpenApi(app.applications()[0]) as {
      paths: Record<
        string,
        Record<
          string,
          {
            security: unknown[]
            responses: Record<string, unknown>
            requestBody?: {
              content: { 'application/json': { schema: { properties: Record<string, unknown> } } }
            }
            parameters?: Array<{ name: string; in: string }>
          }
        >
      >
    }
    expect(document.paths['/auth/config']?.get?.security).toEqual([])
    expect(document.paths).not.toHaveProperty('/auth/google/config')
    expect(document.paths['/auth/me']?.get?.security).not.toEqual([])
    expect(document.paths).not.toHaveProperty('/auth/state')
    expect(
      document.paths['/auth/google/start']?.post?.requestBody?.content['application/json'].schema
        .properties,
    ).toEqual({
      redirect: { type: 'string' },
    })

    expect(document.paths['/auth/google/callback']?.get?.responses).toHaveProperty('303')
    const query = document.paths['/auth/google/callback']?.get?.parameters?.filter(
      (item) => item.in === 'query',
    )
    expect(query?.map((item) => item.name)).toEqual(['state', 'code', 'error'])
    expect(Object.keys(document.paths).some((path) => path.includes('login-google'))).toBe(false)
  })

  it('does not expose setting deletion through the sandbox API', async () => {
    const migration = await load('00000000000002-sandbox')
    const openapi = generateApplicationOpenApi(migration.applications()[0]) as {
      paths: Record<string, { delete?: unknown }>
    }
    expect(openapi.paths['/sandbox/settings/{id}'].delete).toBeUndefined()
  })

  it('owns all auth endpoints in pck_app with signup and email delivery wired into the migration sequence', async () => {
    const app = await load('00000000000001-app')
    const sandbox = await load('00000000000002-sandbox')
    const sql = await loadUpSql()
    expect(sql).not.toContain('pck_registration')
    expect(sql).toContain("ODBVUE.odb_settings.write('APP_PUBLIC_URL', ''")
    expect(sql).toContain(
      'odb_auth.signup_with_user(p_email, p_password, p_full_name, l_token, l_recipient_id)',
    )
    expect(sql).toContain('odb_auth.confirm_email(p_token)')
    expect(sql).toContain('odb_auth.recover_password_with_user(p_email, l_token, l_recipient_id)')
    expect(sql).toContain('odb_auth.reset_password(p_token, p_password)')
    expect(sql).toContain('/reset-password#token=')
    expect(sql).toContain('PASSWORD_RESET_PASSWORD_MISMATCH')
    expect(sql).toContain('RECOVERY_URL_NOT_CONFIGURED')
    expect(sql).toMatch(/IF l_token IS NULL THEN\s+RETURN;/)
    for (const scope of ['AUTH_RECOVERY_IP', 'AUTH_RECOVERY_EMAIL', 'AUTH_RESET_IP']) {
      expect(sql).toContain(`odb_rate_limit.enforce('${scope}'`)
      expect(sql).toContain(`odb_rate_limit.failure('${scope}'`)
    }
    expect(sql).toContain('SIGNUP_PASSWORD_MISMATCH')
    expect(sql).toContain('SIGNUP_URL_NOT_CONFIGURED')
    expect(sql).toContain('/confirm-email#token=')
    expect(sql).toContain('odb_emails.mail(l_address, NULL,')
    expect(
      sql.match(/odb_emails\.ref\(l_email_id, 'auth\.user', l_recipient_id, 'recipient'\)/g),
    ).toHaveLength(2)
    expect(sql).toMatch(
      /odb_emails\.ref\(l_email_id, 'auth\.user', l_recipient_id, 'recipient'\);\s+COMMIT;\s+odb_emails\.send/,
    )
    expect(sql).toMatch(/COMMIT;\s+odb_emails.send\(l_email_id, 300\)/)
    const publicApi = generateApplicationOpenApi(app.applications()[0]) as {
      paths: Record<
        string,
        Record<
          string,
          {
            security: unknown
            requestBody?: {
              content: { 'application/json': { schema: { properties: Record<string, unknown> } } }
            }
          }
        >
      >
      components: { schemas: Record<string, { properties: Record<string, unknown> }> }
    }
    for (const removed of [
      '/auth/state',
      '/auth/confirm-email',
      '/auth/recover-password',
      '/auth/reset-password',
      '/auth/change-password',
      '/auth/avatar',
    ]) {
      expect(publicApi.paths).not.toHaveProperty(removed)
    }
    expect(publicApi.paths['/auth/me']?.get?.security).toEqual([{ bearerAuth: [] }])
    expect(publicApi.paths['/auth/me/avatar']?.put?.security).toEqual([{ bearerAuth: [] }])
    expect(publicApi.paths['/auth/password/change']?.post?.security).toEqual([{ bearerAuth: [] }])
    for (const [path, method] of [
      ['/auth/login', 'post'],
      ['/auth/refresh', 'post'],
      ['/auth/logout', 'post'],
      ['/auth/signup', 'post'],
      ['/auth/signup/confirm', 'post'],
      ['/auth/password/recover', 'post'],
      ['/auth/password/reset', 'post'],
      ['/auth/config', 'get'],
    ]) {
      expect(publicApi.paths[path!]?.[method!]?.security).toEqual([])
    }
    expect(
      publicApi.paths['/auth/signup']?.post?.requestBody?.content['application/json'].schema
        .properties,
    ).toMatchObject({
      email: { type: 'string' },
      fullName: { type: 'string' },
      password: { type: 'string' },
      passwordRepeat: { type: 'string' },
    })
    expect(
      publicApi.paths['/auth/password/recover']?.post?.requestBody?.content['application/json']
        .schema.properties,
    ).toEqual({ email: { type: 'string' } })
    expect(
      publicApi.paths['/auth/password/reset']?.post?.requestBody?.content['application/json'].schema
        .properties,
    ).toMatchObject({
      token: { type: 'string' },
      password: { type: 'string' },
      passwordRepeat: { type: 'string' },
    })
    const document = generateApplicationsOpenApi([
      ...app.applications(),
      ...sandbox.applications(),
    ]) as { paths: Record<string, unknown> }
    expect(document.paths).toHaveProperty('/auth/signup')
    expect(document.paths).toHaveProperty('/sandbox/auth/login')
  })

  it('exposes authenticated audit listing and severity actions', async () => {
    const migration = await load('00000000000002-sandbox')
    const sql = migration.compile().up().join('\n')
    expect(sql).toContain('odb_audit.list(p_after, p_limit, p_items)')
    for (const severity of ['info', 'warn', 'error']) {
      expect(sql).toContain(
        `odb_audit.${severity}(p_message, odb_audit.attributes('user.id', p_user_id, 'event.name', 'sandbox.audit.${severity}'))`,
      )
    }
    expect(sql).toMatch(/WHEN OTHERS THEN\s+odb_audit.error\(p_message,[^\n]+;\s+RAISE;/)
    expect(sql).toContain('SANDBOX_AUDIT_ERROR')
    expect(sql).toContain('AUDIT_MESSAGE_REQUIRED')
    const listStart = sql.indexOf('PROCEDURE list_audit', sql.indexOf('PACKAGE BODY'))
    expect(sql.slice(listStart, sql.indexOf('END list_audit;', listStart))).not.toContain(
      'odb_audit_logs',
    )
    const openapi = generateApplicationOpenApi(migration.applications()[0]) as {
      paths: Record<
        string,
        Record<string, { parameters: { name: string; in: string }[]; security: unknown }>
      >
    }
    const list = openapi.paths['/sandbox/audit']?.get
    expect(list).toBeDefined()
    expect(
      list?.parameters.filter((parameter) => parameter.in === 'query').map((p) => p.name),
    ).toEqual(['cursor', 'limit'])
    for (const severity of ['info', 'warn', 'error']) {
      const action = openapi.paths[`/sandbox/audit/${severity}`]?.post
      expect(action).toBeDefined()
      expect(action?.security).toEqual([{ bearerAuth: [] }])
      expect(action?.parameters).not.toContainEqual(
        expect.objectContaining({ name: 'Authorization' }),
      )
    }
  })

  it('keeps settings meta typed as JSON and lists with limit/cursor query parameters', async () => {
    const migration = await load('00000000000002-sandbox')
    const openapi = generateApplicationOpenApi(migration.applications()[0]) as {
      paths: Record<string, Record<string, { parameters: { name: string; in: string }[] }>>
      components: { schemas: Record<string, { properties: Record<string, unknown> }> }
    }
    expect(openapi.components.schemas.SandboxReadSettingResponse?.properties.meta).toEqual({
      'x-odb-type': 'json',
    })
    expect(openapi.components.schemas.SandboxListSettingsResponse?.properties).toHaveProperty(
      'items',
    )
    const parameters = openapi.paths['/sandbox/settings']?.get?.parameters ?? []
    expect(parameters.filter((parameter) => parameter.in === 'query').map((p) => p.name)).toEqual([
      'cursor',
      'limit',
    ])

    const sql = migration.compile().up().join('\n')
    expect(sql).toContain('list_settings(p_after => v_page_after')
  })

  it('seeds an admin grant without an unprivileged test user after identity installation', async () => {
    const sql = await loadUpSql()
    expect(sql).toContain('CREATE TABLE ODBVUE.odb_auth_user_roles')
    expect(sql).toContain("ODBVUE.odb_auth.define_role('admin'")
    expect(sql).toContain(
      "ODBVUE.odb_auth.grant_role(l_user_id, 'admin', SYS_EXTRACT_UTC(SYSTIMESTAMP), NULL)",
    )
    expect(sql).not.toContain("'test@odbvue.com'")
    expect(sql).toContain("ODBVUE.odb_auth_crypto.hash_password('CustomSecure123!')")
    expect(sql.match(/ODBVUE\.odb_auth\.grant_role\(/g)).toHaveLength(1)
    const grants = sql
      .match(/^DECLARE[\s\S]*?^END;\n\//gm)
      ?.filter((block) => block.includes('.grant_role('))
    expect(grants).toHaveLength(1)
    expect(grants?.[0]).toContain("'owner@example.com'")
    expect(grants?.[0]).not.toContain("'test@odbvue.com'")
  })
})
