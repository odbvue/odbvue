import { describe, expect, it } from 'vitest'
import {
  odbStorage,
  odbStoragePackage,
  storageFiles,
  storageRefs,
  storageTypes,
  storageTransfers,
} from '../../../src/capabilities/storage/index.js'

describe('Storage', () => {
  const sql = odbStorage.toSQLUp({ schema: 'APP' })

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
    expect(sql).toContain('FOR UPDATE SKIP LOCKED')
    expect(sql).toContain('STORAGE_OBJECT_INTEGRITY_FAILED')
    expect(sql).toContain("setting_value('S3_DEFAULT_HOT_DAYS')")
    expect(sql).not.toContain('odb_http')
    expect(sql).not.toContain('DBMS_CLOUD')
    expect(
      odbStoragePackage.application().procedures.find((procedure) => procedure.name === 'sync')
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
    expect(sql).toContain("CASE WHEN l_operation = 'DELETE' THEN 'DELETING' ELSE 'ERROR' END")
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
    expect(sql).toContain("'DELETE', NULL, l_verified_content")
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
