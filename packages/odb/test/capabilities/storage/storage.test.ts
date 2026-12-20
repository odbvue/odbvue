import { describe, expect, it } from 'vitest'
import {
  odbStorage,
  odbStoragePackage,
  storageFiles,
  storageRefs,
  storageS3Endpoints,
  storageTypes,
  storageTransfers,
} from '../../../src/capabilities/storage/index.js'

describe('Storage', () => {
  const sql = odbStorage.toSQLUp({ schema: 'APP' })
  const procedure = (name: string) => {
    const start = sql.indexOf(`  PROCEDURE ${name}`, sql.indexOf('PACKAGE BODY'))
    if (start < 0) throw new Error(`Missing generated procedure: ${name}`)
    return sql.slice(start, sql.indexOf(`  END ${name};`, start))
  }

  it('accounts managed file bytes and counts in the file transaction', () => {
    expect(sql).toContain('CREATE TABLE APP.odb_storage_usage')
    expect(sql).toContain("INSERT INTO APP.odb_storage_usage (id, backend) VALUES ('DB', 'DB')")
    const account = procedure('account_file')
    expect(account).toContain('FROM odb_storage_files WHERE id = p_id FOR UPDATE')
    expect(account).toContain('file_count = file_count + p_delta')
    expect(account).toContain('total_bytes = total_bytes + l_file_size * p_delta')
    expect(account).toContain(
      "CASE WHEN l_backend = 'DB' THEN 'DB' ELSE TRIM(l_s3_endpoint_id) END",
    )
    expect(account).toContain('STORAGE_USAGE_MISSING')
    expect(account).not.toContain('COMMIT')
    expect(procedure('configure_s3')).toContain(
      "INSERT INTO odb_storage_usage (id, backend, s3_endpoint_id) VALUES (l_id, 'S3', l_id)",
    )
    expect(procedure('write')).toContain('account_file(p_id, 1)')
    const remove = procedure('remove')
    expect(remove).toMatch(/account_file\(p_id, -1\);\s+DELETE FROM odb_storage_files/)
    expect(remove.indexOf('account_file(p_id, -1)')).toBeGreaterThan(
      remove.indexOf(
        "source_backend, target_backend, operation, s3_endpoint_id, object_key) VALUES (p_id, 'DB'",
      ),
    )
    for (const name of ['sync', 'reconcile']) {
      const move = procedure(name)
      expect(move).toMatch(
        /account_file\(l_storage_id, -1\);\s+UPDATE odb_storage_files SET backend = 'S3'[^;]+;\s+account_file\(l_storage_id, 1\);/,
      )
      expect(move).not.toMatch(
        /account_file\(l_storage_id, -1\);\s+UPDATE odb_storage_files SET status = 'MIGRATING'/,
      )
    }
    expect(procedure('sync')).toMatch(
      /account_file\(l_storage_id, -1\);\s+DELETE FROM odb_storage_files WHERE id = l_storage_id/,
    )
    const down = odbStorage.toSQLDown({ schema: 'APP' })
    expect(down.indexOf('DROP TABLE APP.odb_storage_usage')).toBeLessThan(
      down.indexOf('DROP TABLE APP.odb_storage_s3_endpoints'),
    )
  })

  it('installs a BLOB store and a transport-independent package', () => {
    expect(sql).toContain('CREATE TABLE APP.odb_storage_files')
    expect(sql).toContain('content BLOB')
    expect(sql).toContain("backend VARCHAR2(3 CHAR) DEFAULT 'DB' NOT NULL")
    expect(sql).toContain("status VARCHAR2(10 CHAR) DEFAULT 'ACTIVE' NOT NULL")
    expect(sql).toContain("status IN ('ACTIVE', 'MIGRATING', 'ERROR', 'DELETING')")
    expect(sql).toContain("backend = 'S3' AND object_key IS NOT NULL")
    expect(sql).not.toContain('CHECK (content')
    expect(sql).toContain('CREATE TABLE APP.odb_storage_refs')
    expect(sql).toContain('CREATE TABLE APP.odb_storage_transfers')
    expect(sql).toContain("operation VARCHAR2(6 CHAR) DEFAULT 'MOVE' NOT NULL")
    expect(sql).toContain('CREATE OR REPLACE PACKAGE APP.odb_storage AS')
    expect(sql).toContain('AWS4-HMAC-SHA256')
    expect(sql).toContain('UTL_HTTP.BEGIN_REQUEST')
    expect(sql).toContain('FETCH FIRST l_batch_size ROWS ONLY')
    expect(sql).not.toContain('ROWNUM')
    expect(sql).toContain('STORAGE_OBJECT_INTEGRITY_FAILED')
    expect(sql).toContain("setting_value('S3_DEFAULT_HOT_DAYS')")
    expect(sql).not.toContain('odb_http')
    expect(procedure('s3_request')).not.toContain('DBMS_CLOUD')
    expect(
      odbStoragePackage.application().procedures.find((candidate) => candidate.name === 'sync')
        ?.autonomous,
    ).toBe(true)
    expect(odbStorage.types).toBe(storageTypes)
  })

  it('scopes every lookup and deletion to the owner', () => {
    expect(sql.match(/owner_id = p_owner_id/g)).toHaveLength(7)
    expect(sql).toContain('SQL%ROWCOUNT = 0')
    expect(sql).toContain('STORAGE_FILE_NOT_FOUND')
    expect(sql).toContain('RAISE STORAGE_ERROR')
    expect(sql).toContain("id > JSON_VALUE(p_after, '$[0]'")
    expect(sql).toContain('FETCH FIRST NVL(p_limit, 25) + 1 ROWS ONLY')
  })

  it('validates filenames, metadata and server-computed byte sizes', () => {
    expect(sql).toContain('STORAGE_FILENAME_INVALID')
    expect(sql).toContain('STORAGE_MIME_TYPE_INVALID')
    expect(sql).toContain('STORAGE_META_INVALID')
    expect(sql).toContain('l_file_size := DBMS_LOB.GETLENGTH(p_content)')
    expect(sql).toContain(`l_file_size > ${odbStorage.maxFileBytes}`)
    expect(sql).toContain('STORAGE_CONTENT_REQUIRED')
    expect(sql).toContain("meta CLOB DEFAULT '{}' NOT NULL CHECK (meta IS JSON)")
  })

  it('renders S3 endpoint, prefix and retry status expressions as Oracle string literals', () => {
    expect(sql).toContain("INSTR(p_prefix, '..')")
    expect(sql).toContain("REGEXP_SUBSTR(p_endpoint, ':[0-9]+$')")
    expect(sql).toContain("REGEXP_SUBSTR(p_endpoint, '^https?://([^/]+)', 1, 1, 'i', 1)")
    expect(sql).toContain('attempts < 10')
    expect(sql).toContain("'Recovered stale processing transfer'")
  })

  it('separates canonical headers and signed headers with a blank line', () => {
    expect(sql).toContain(
      'l_canonical_request := p_method || CHR(10) || p_uri || CHR(10) || CHR(10) || l_canonical_headers || CHR(10) || l_signed_headers || CHR(10) || p_payload_hash;',
    )
  })

  it('counts and appends the bytes actually returned by an S3 read', () => {
    expect(sql).toContain('UTL_HTTP.READ_RAW(l_response, l_chunk, 8192)')
    expect(sql).toContain('l_total := l_total + UTL_RAW.LENGTH(l_chunk)')
    expect(sql).toContain('DBMS_LOB.WRITEAPPEND(p_content_out, UTL_RAW.LENGTH(l_chunk), l_chunk)')
  })

  it('emits typed calls and drops the package before the store', () => {
    expect(odbStorage.configureS3('n', 'e', 'r', 'b', 'a', 's', 'p').toSQL()).toBe(
      'odb_storage.configure_s3(n, e, r, b, a, s, p)',
    )
    expect(odbStorage.useS3('n').toSQL()).toBe('odb_storage.use_s3(n)')
    expect(odbStorage.write('u', 'f', 'm', 'b', 'NULL', 'id').toSQL()).toBe(
      'odb_storage.write(u, f, m, b, NULL, id)',
    )
    expect(odbStorage.write('u', 'f', 'm', 'b', 'meta', 'id').toSQL()).toBe(
      'odb_storage.write(u, f, m, b, meta, id)',
    )
    expect(odbStorage.read('u', 'id', 'f', 'm', 's', 'b', 'meta').toSQL()).toBe(
      'odb_storage.read(u, id, f, m, s, b, meta)',
    )
    expect(odbStorage.remove('u', 'id').toSQL()).toBe('odb_storage.remove(u, id)')
    expect(odbStorage.retry('u', 'transfer').toSQL()).toBe('odb_storage.retry(u, transfer)')
    expect(odbStorage.confirmWriterQuiesced('transfer', 'writer', 'reason').toSQL()).toBe(
      'odb_storage.confirm_writer_quiesced(transfer, writer, reason)',
    )
    expect(odbStorage.reconcile('u', 'transfer').toSQL()).toBe('odb_storage.reconcile(u, transfer)')
    expect(odbStorage.sync().toSQL()).toBe('odb_storage.sync()')
    expect(odbStorage.ref.add('u', 'id', 'type', 'entity', 'relationship').toSQL()).toBe(
      'odb_storage.ref_add(u, id, type, entity, relationship)',
    )
    expect(odbStorage.ref.remove('u', 'id', 'type', 'entity', 'relationship').toSQL()).toBe(
      'odb_storage.ref_remove(u, id, type, entity, relationship)',
    )
    expect(odbStorage.ref.list('u', 'id', 'after', 'limit', 'items').toSQL()).toBe(
      'odb_storage.ref_list(u, id, after, limit, items)',
    )
    const down = odbStorage.toSQLDown({ schema: 'APP' })
    expect(down.indexOf(odbStoragePackage.toSQLDown({ schema: 'APP' }))).toBeLessThan(
      down.indexOf(storageFiles.toSQLDown({ schema: 'APP' })),
    )
    expect(down.indexOf(storageTransfers.toSQLDown({ schema: 'APP' }))).toBeLessThan(
      down.indexOf(storageFiles.toSQLDown({ schema: 'APP' })),
    )
    expect(down.indexOf(storageRefs.toSQLDown({ schema: 'APP' }))).toBeLessThan(
      down.indexOf(storageFiles.toSQLDown({ schema: 'APP' })),
    )
    expect(down.indexOf(storageFiles.toSQLDown({ schema: 'APP' }))).toBeLessThan(
      down.indexOf(storageS3Endpoints.toSQLDown({ schema: 'APP' })),
    )
    expect(down.indexOf(storageTransfers.toSQLDown({ schema: 'APP' }))).toBeLessThan(
      down.indexOf(storageS3Endpoints.toSQLDown({ schema: 'APP' })),
    )
  })

  it('encrypts named endpoint credentials with the settings master key and a distinct authenticated context', () => {
    const configure = procedure('configure_s3')
    const load = procedure('load_s3_config')
    expect(configure).toContain("encrypt_value(l_id || ':access-key', l_access_key)")
    expect(configure).toContain("encrypt_value(l_id || ':secret-key', p_secret_key)")
    expect(configure).toContain('access_key, secret_key) VALUES')
    expect(configure).toContain('l_encrypted_access_key, l_encrypted_secret_key)')
    expect(load).toContain("decrypt_value(p_id || ':access-key', l_encrypted_access_key)")
    expect(load).toContain("decrypt_value(p_id || ':secret-key', l_encrypted_secret_key)")
    expect(sql).toContain("id = 'APP_SETTINGS_MASTER_KEY_URI'")
    expect(sql).toContain("'odb-storage-s3:encryption'")
    expect(sql).toContain("'odb-storage-s3:authentication'")
    expect(sql).toContain("'odb-storage-s3:v1:'")
    expect(sql).toContain('DBMS_CRYPTO.RANDOMBYTES(16)')
    expect(sql).toContain('SETTINGS_CIPHERTEXT_INVALID')
  })

  it('rejects location changes under a name but rotates only its encrypted credentials', () => {
    const configure = procedure('configure_s3')
    expect(configure).toContain('WHERE name = p_name FOR UPDATE')
    for (const field of ['endpoint', 'region', 'bucket', 'prefix'])
      expect(configure).toContain(`l_existing_${field} != l_${field}`)
    expect(configure).toContain('l_existing_prefix IS NULL AND l_prefix IS NOT NULL')
    expect(configure).toContain('l_existing_prefix IS NOT NULL AND l_prefix IS NULL')
    expect(configure).toContain('STORAGE_S3_ENDPOINT_IMMUTABLE')
    expect(configure).toContain(
      'UPDATE odb_storage_s3_endpoints SET access_key = l_encrypted_access_key, secret_key = l_encrypted_secret_key WHERE id = l_id',
    )
    expect(configure).toContain('ROLLBACK TO storage_configure')
    expect(sql).not.toContain('CREATE OR REPLACE TRIGGER')
    expect(sql).toContain('CREATE UNIQUE INDEX APP.odb_storage_s3_uq_name')
  })

  it('uses the saved endpoint for reads and queued deletes, independently of the current default', () => {
    const read = procedure('read')
    const remove = procedure('remove')
    expect(read).toContain('s3_endpoint_id')
    expect(read).toContain('load_s3_config(l_s3_endpoint_id,')
    expect(read).not.toContain('S3_ENDPOINT_ID')
    expect(remove).toContain(
      "source_backend, target_backend, operation, s3_endpoint_id, object_key) VALUES (p_id, 'S3', 'S3', 'DELETE', l_s3_endpoint_id, l_object_key)",
    )
    expect(remove).not.toContain('S3_ENDPOINT_ID')
    expect(sql).toContain(
      'FOREIGN KEY (s3_endpoint_id) REFERENCES APP.odb_storage_s3_endpoints (id)',
    )
    for (const setting of [
      'S3_ENDPOINT',
      'S3_REGION',
      'S3_BUCKET',
      'S3_PREFIX',
      'S3_ACCESS_KEY_ID',
      'S3_SECRET_ACCESS_KEY',
    ])
      expect(sql).not.toContain(`setting_value('${setting}')`)
  })

  it('commits endpoint/key assignment before network I/O and never reassigns retries', () => {
    const sync = procedure('sync')
    const assignment = sync.slice(0, sync.indexOf('FOR transfer IN'))
    const processing = sync.slice(sync.indexOf('FOR transfer IN'))
    expect(assignment).toContain('WHERE (t.s3_endpoint_id IS NULL')
    expect(assignment).toContain("setting_value('S3_ENDPOINT_ID')")
    expect(assignment).toContain('SET s3_endpoint_id = l_s3_endpoint_id, object_key = l_object_key')
    expect(assignment).toContain('COMMIT;')
    expect(assignment).not.toContain('s3_request(')
    expect(sync).toContain(
      "SET status = 'PROCESSING', started_at = SYS_EXTRACT_UTC(SYSTIMESTAMP), claim_token = l_claim_token",
    )
    expect(sync).toContain('IF SQL%ROWCOUNT > 0 THEN')
    expect(sync).toContain("NUMTODSINTERVAL(21600, 'SECOND')")
    expect(processing).not.toContain('FOR UPDATE SKIP LOCKED')
    expect(processing).toContain('load_s3_config(l_s3_endpoint_id,')
    expect(processing).toContain('ROLLBACK TO storage_transfer')
    expect(processing.indexOf('COMMIT;')).toBeLessThan(processing.indexOf('s3_request('))
    expect(processing).toContain("status = 'MIGRATING', s3_endpoint_id = l_s3_endpoint_id")
    expect(assignment).toContain('ROLLBACK TO storage_assignment')
    expect(assignment).toContain("status = 'FAILED'")
  })

  it('qualifies both transfer queue queries against the settings join', () => {
    const sync = procedure('sync')
    for (const loop of ['unassigned', 'transfer']) {
      expect(sync).toContain(
        `FOR ${loop} IN (SELECT t.storage_id, t.id, t.operation, t.s3_endpoint_id, t.object_key FROM odb_storage_transfers t JOIN odb_settings_store s ON s.id = 'S3_ENABLED'`,
      )
    }
    expect(sync).toContain('ORDER BY t.created_at ASC, t.id ASC')
  })

  it('keeps S3 reads and queued deletes available when migration sync is disabled', () => {
    const read = procedure('read')
    const sync = procedure('sync')
    expect(read).toContain('load_s3_config(l_s3_endpoint_id,')
    expect(read).not.toContain('s3_enabled()')
    expect(sync).not.toContain('IF s3_enabled() = FALSE THEN')
    expect(sync).toContain("operation = 'DELETE'")
  })

  it('queues cleanup for objects left by failed moves and supports owner-scoped retry', () => {
    const remove = procedure('remove')
    const sync = procedure('sync')
    const retry = procedure('retry')
    expect(sync).toContain(
      "SET status = 'ERROR', s3_endpoint_id = l_s3_endpoint_id, object_key = l_transfer_object_key",
    )
    expect(remove).toContain(
      'source_backend, target_backend, operation, s3_endpoint_id, object_key',
    )
    expect(remove).toContain("'DB', 'S3', 'DELETE'")
    expect(sync).toContain("status = 'DELETING'")
    expect(retry).toContain('l_stored_owner_id != p_owner_id')
    expect(retry).toContain("SET status = 'PENDING', attempts = 0")
  })

  it('adds uncertain transfer reconciliation and exponential retry backoff', () => {
    expect(sql).toContain(
      "status IN ('PENDING', 'PROCESSING', 'COMPLETE', 'FAILED', 'UNCERTAIN', 'CANCELLED')",
    )
    const reconcile = procedure('reconcile')
    expect(reconcile).toContain("status = 'UNCERTAIN'")
    expect(reconcile).toContain('l_claim_token := LOWER(RAWTOHEX(SYS_GUID()))')
    expect(reconcile).toContain('s3_request(l_endpoint, l_region, l_bucket')
    expect(reconcile).toContain('STORAGE_OBJECT_INTEGRITY_FAILED')
    expect(reconcile).toContain('l_error_code = -20007')
    expect(reconcile).toContain("status = 'FAILED'")
    expect(reconcile).toContain('claim_token = NULL')
    expect(sql).toContain('attempts + 1 < 10')
    expect(sql).toContain('86400')
    expect(sql).toMatch(/CASE WHEN attempts \+ 1 < 10 THEN .*? ELSE 86400 END/)
  })

  it('retains the remote location and defers cleanup while a move is unresolved', () => {
    const remove = procedure('remove')
    const sync = procedure('sync')
    expect(sql).toContain("status IN ('MIGRATING', 'ERROR', 'DELETING')")
    expect(remove).not.toContain('s3_endpoint_id = NULL')
    expect(sync).not.toContain('s3_endpoint_id = NULL, object_key = NULL')
    expect(remove.indexOf('SAVEPOINT storage_remove')).toBeLessThan(
      remove.indexOf('STORAGE_FILE_REFERENCED'),
    )
    expect(remove).toContain(
      "operation = 'MOVE' AND (status = 'PROCESSING' OR status = 'UNCERTAIN')",
    )
    expect(remove).toContain('IF l_count = 0 THEN')
    expect(sync).toContain('l_file_s3_endpoint_id != l_s3_endpoint_id')
    expect(sync).toContain('l_object_key != l_transfer_object_key')
    expect(sync).toContain('STORAGE_MOVE_UNRESOLVED')
  })

  it('fences reclaimed deletes and quarantines uncertain or stale uploads', () => {
    const sync = procedure('sync')
    const lockClaim = sql.slice(
      sql.indexOf('  FUNCTION lock_transfer_claim(', sql.indexOf('PACKAGE BODY')),
      sql.indexOf('  END lock_transfer_claim;'),
    )
    expect(lockClaim).toContain("status = 'PROCESSING' AND claim_token = p_token")
    expect(lockClaim).toContain('FOR UPDATE')
    expect(sync).toContain(
      "status = 'PROCESSING' AND operation = 'DELETE' AND lease_until < SYS_EXTRACT_UTC(SYSTIMESTAMP)",
    )
    expect(sync).toContain(
      "status = 'PROCESSING' AND operation = 'MOVE' AND lease_until < SYS_EXTRACT_UTC(SYSTIMESTAMP)",
    )
    expect(sync).toContain('l_claim_token := LOWER(RAWTOHEX(SYS_GUID()))')
    expect(sync.match(/lock_transfer_claim\(transfer\.id, l_claim_token\)/g)).toHaveLength(5)
    expect(sync).toContain("status = 'UNCERTAIN'")
    expect(sync).toContain("IF (l_operation = 'MOVE' AND l_put_pending = TRUE")
    expect(sync.indexOf('l_put_pending := TRUE')).toBeLessThan(
      sync.indexOf("'PUT', l_file_content"),
    )
    expect(
      sync.indexOf('l_put_pending := FALSE', sync.indexOf('l_put_pending := TRUE')),
    ).toBeGreaterThan(sync.indexOf("'PUT', l_file_content"))
  })

  it('requires operator quiescence and fences reconciliation before every database change', () => {
    const reconcile = procedure('reconcile')
    const network = reconcile.indexOf('s3_request(')
    const failure = reconcile.indexOf('WHEN OTHERS THEN', network)
    const successPath = reconcile.slice(network, failure)
    const failurePath = reconcile.slice(failure)
    expect(reconcile).toContain('PRAGMA AUTONOMOUS_TRANSACTION')
    expect(reconcile.indexOf('STORAGE_WRITER_NOT_QUIESCED')).toBeLessThan(network)
    expect(reconcile).toContain('l_writer_quiesced_at IS NULL')
    expect(reconcile).toContain('l_file_s3_endpoint_id != l_s3_endpoint_id')
    expect(reconcile).toContain('l_file_object_key != l_object_key')
    expect(successPath.indexOf('FOR UPDATE')).toBeLessThan(
      successPath.indexOf('lock_transfer_claim'),
    )
    expect(successPath.indexOf('lock_transfer_claim')).toBeLessThan(
      successPath.indexOf('UPDATE odb_storage_files'),
    )
    expect(failurePath.indexOf('lock_storage_file')).toBeLessThan(
      failurePath.indexOf('lock_transfer_claim'),
    )
    expect(failurePath.indexOf('lock_transfer_claim')).toBeLessThan(
      failurePath.indexOf('SELECT status INTO l_status'),
    )
    expect(failurePath.indexOf('SELECT status INTO l_status')).toBeLessThan(
      failurePath.indexOf('l_error_code = -20007'),
    )
    expect(failurePath).not.toContain('DELETE FROM odb_storage_files')
    const uncertainPath = failurePath.slice(failurePath.lastIndexOf("SET status = 'UNCERTAIN'"))
    expect(uncertainPath).not.toContain('writer_quiesced_at = NULL')
    expect(reconcile).toContain('l_writer_quiesced_token != l_writer_token')
    expect(failurePath).toContain('RAISE;')
    expect(procedure('s3_request')).toContain(
      "raise_application_error(-20007, 'STORAGE_OBJECT_NOT_FOUND')",
    )
  })

  it('restricts, binds and audits writer confirmations', () => {
    const confirm = procedure('confirm_writer_quiesced')
    expect(confirm).toContain('PRAGMA AUTONOMOUS_TRANSACTION')
    expect(confirm).toContain("SYS_CONTEXT('USERENV', 'SESSION_USER')")
    expect(confirm).toContain("SYS_CONTEXT('USERENV', 'CURRENT_USER')")
    expect(confirm).toContain("SYS_CONTEXT('USERENV', 'PROXY_USER') IS NOT NULL")
    expect(confirm).toContain("owa_util.get_cgi_env('REQUEST_METHOD') IS NOT NULL")
    expect(confirm).toContain('STORAGE_OPERATOR_REQUIRED')
    expect(confirm).toContain('STORAGE_CONFIRMATION_REASON_INVALID')
    expect(confirm).toContain('FOR UPDATE')
    expect(confirm).toContain("l_operation != 'MOVE' OR l_status != 'UNCERTAIN'")
    expect(confirm).toContain('p_writer_token != l_stored_token')
    expect(confirm).toContain('STORAGE_WRITER_TOKEN_MISMATCH')
    expect(confirm).toContain("'storage.writer.quiesced'")
    expect(confirm).toContain("'storage.reason', TRIM(p_reason)")
    expect(confirm.indexOf('odb_audit.info')).toBeLessThan(
      confirm.indexOf('UPDATE odb_storage_transfers'),
    )
    expect(sql).toContain('writer_quiesced_token = writer_token')
  })

  it('retries only definitive S3 authentication rejections and quarantines unknown PUT outcomes', () => {
    const sync = procedure('sync')
    const request = procedure('s3_request')
    const recovery = sync.slice(
      sync.indexOf("SET status = 'UNCERTAIN'"),
      sync.indexOf("SET status = 'FAILED'", sync.indexOf("SET status = 'UNCERTAIN'")),
    )
    const newClaim = sync.slice(
      sync.indexOf("SET status = 'PROCESSING'"),
      sync.indexOf('IF SQL%ROWCOUNT', sync.indexOf("SET status = 'PROCESSING'")),
    )
    expect(request).toContain('is_rejected_put(l_response_code, l_error_body) = TRUE')
    expect(request).toContain("raise_application_error(-20009, 'STORAGE_PUT_REJECTED')")
    expect(sql).toContain('SignatureDoesNotMatch|InvalidAccessKeyId')
    expect(sync).toContain('l_put_pending = TRUE AND l_error_code != -20009')
    expect(recovery).not.toContain('writer_quiesced_')
    for (const field of ['at', 'by', 'token', 'reason'])
      expect(newClaim).toContain(`writer_quiesced_${field} = NULL`)
  })

  it('orders transfer selection before applying the batch limit and caps automatic attempts', () => {
    const sync = procedure('sync')
    expect(sync).toContain('ORDER BY t.created_at ASC, t.id ASC FETCH FIRST l_batch_size ROWS ONLY')
    expect(sync).toContain(
      'ORDER BY t.created_at ASC, t.id ASC FETCH FIRST l_batch_remaining ROWS ONLY',
    )
    expect(sync).toContain("DBMS_LOB.COMPARE(s.value, 'Y') = 0")
    expect(sync).toContain('attempts < 10')
    expect(sync).not.toContain('ROWNUM')
  })

  it('protects referenced files and validates entity references', () => {
    expect(sql).toContain('STORAGE_FILE_REFERENCED')
    expect(sql).toContain('STORAGE_FILE_DELETE_PENDING')
    expect(sql).toContain('STORAGE_REFERENCE_INVALID')
    expect(sql).toContain('owner_id = p_owner_id')
    expect(sql).toContain('odb_storage_refs_ix_entity')
    expect(sql).toContain('odb_storage_transfers_ix_queue')
    expect(sql).toContain("SET status = 'DELETING'")
    expect(sql).toContain("operation = 'DELETE'")
    expect(sql).toContain("'DELETE', NULL, FALSE, l_verified_content")
    expect(
      sql.indexOf('FROM odb_storage_files WHERE (id = p_id AND owner_id = p_owner_id)'),
    ).toBeLessThan(sql.indexOf('FROM odb_storage_refs WHERE id_storage = p_id'))
  })

  it('seeds and enables the bounded transfer scheduler job', () => {
    const up = odbStorage.transferJob.toSQLUp({ schema: 'app' })
    expect(up).toContain("APP.odb_scheduler.seed_job('ODB_STORAGE_SYNC'")
    expect(up).toContain("APP.odb_scheduler.enable_job('ODB_STORAGE_SYNC')")
    expect(up).toContain('FREQ=MINUTELY;INTERVAL=10')
    expect(() => odbStorage.transferJob.toSQLUp()).toThrow('schema is required')
    expect(() => odbStorage.transferJob.toSQLUp({ schema: 'APP; DROP USER X' })).toThrow(
      'invalid schema',
    )
    expect(odbStorage.transferJob.toSQLDown({ schema: 'APP' })).toContain(
      "APP.odb_scheduler.remove_seeded_job('ODB_STORAGE_SYNC')",
    )
  })
})
