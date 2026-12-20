import { createHash, createHmac, randomBytes } from 'node:crypto'
import oracledb from 'oracledb'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { connect } from '../../../src/execution/oracle.js'
import { odbStoragePackage } from '../../../src/capabilities/storage/index.js'
import { odbSettingsPackage } from '../../../src/capabilities/settings/index.js'

const connectString = process.env.ODB_TEST_CONNECT_STRING
const extractFunction = (sql: string, name: string) => {
  const start = sql.indexOf(`  FUNCTION ${name}(`, sql.indexOf('PACKAGE BODY'))
  const end = sql.indexOf(`  END ${name};`, start)
  if (start < 0 || end < 0) throw new Error(`Missing generated encryption function: ${name}`)
  return sql.slice(start, end + `  END ${name};`.length)
}
const extractProcedure = (sql: string, name: string) => {
  const start = sql.indexOf(`  PROCEDURE ${name}(`, sql.indexOf('PACKAGE BODY'))
  const end = sql.indexOf(`  END ${name};`, start)
  if (start < 0 || end < 0) throw new Error(`Missing generated procedure: ${name}`)
  return sql.slice(start, end + `  END ${name};`.length)
}

describe.skipIf(!connectString)('storage S3 signing on Oracle', () => {
  let connection: Awaited<ReturnType<typeof connect>>
  beforeAll(async () => {
    connection = await connect({
      connectString,
      user: process.env.ODB_TEST_USER,
      password: process.env.ODB_TEST_PASSWORD,
      configDir: process.env.ODB_TEST_WALLET_DIR,
      walletLocation: process.env.ODB_TEST_WALLET_DIR,
      walletPassword: process.env.ODB_TEST_WALLET_PASSWORD,
    })
  }, 30_000)
  afterAll(async () => {
    await connection?.close()
  })

  it.each([
    ['ok', 'PUT,GET,DELETE,', 0],
    ['timeout', 'PUT,', -20001],
    ['denied', 'PUT,', -20001],
    ['corrupt', 'PUT,GET,', -20003],
    ['cleanup', 'DELETE,', 0],
  ])('runs the bounded health probe in %s mode', async (mode, calls, code) => {
    const sql = odbStoragePackage.toSQLUp()
    const result = await connection.execute<{ calls: string; code: number }>(
      `DECLARE
  l_calls VARCHAR2(100);
  PROCEDURE load_s3_config(p_id IN VARCHAR2, p_endpoint OUT VARCHAR2, p_region OUT VARCHAR2,
    p_bucket OUT VARCHAR2, p_access_key OUT VARCHAR2, p_secret_key OUT VARCHAR2, p_prefix OUT VARCHAR2) IS
  BEGIN
    p_endpoint := 'test'; p_region := 'test'; p_bucket := 'test';
    p_access_key := 'test'; p_secret_key := 'test'; p_prefix := 'prefix';
  END;
  PROCEDURE s3_request(p_endpoint IN VARCHAR2, p_region IN VARCHAR2, p_bucket IN VARCHAR2,
    p_access_key IN VARCHAR2, p_secret_key IN VARCHAR2, p_object_key IN VARCHAR2,
    p_method IN VARCHAR2, p_content_in IN BLOB, p_probe IN BOOLEAN, p_content_out OUT BLOB) IS
  BEGIN
    IF NOT p_probe OR p_object_key != 'prefix/.odbvue-health/0123456789abcdef0123456789abcdef' THEN
      RAISE_APPLICATION_ERROR(-20002, 'Incorrect probe request');
    END IF;
    l_calls := l_calls || p_method || ',';
    IF :mode IN ('timeout', 'denied') AND p_method = 'PUT' THEN
      RAISE_APPLICATION_ERROR(-20001, 'simulated failure');
    END IF;
    IF p_method = 'GET' THEN
      DBMS_LOB.CREATETEMPORARY(p_content_out, TRUE, DBMS_LOB.CALL);
      IF :mode = 'corrupt' THEN
        DBMS_LOB.WRITEAPPEND(p_content_out, 1, HEXTORAW('02'));
      ELSE
        DBMS_LOB.WRITEAPPEND(p_content_out, 1, HEXTORAW('01'));
      END IF;
    END IF;
  END;
${extractProcedure(sql, 'health_s3')}
BEGIN
  :code := 0;
  BEGIN
    health_s3('endpoint', '0123456789abcdef0123456789abcdef', :mode = 'cleanup');
  EXCEPTION WHEN OTHERS THEN
    :code := SQLCODE;
  END;
  :calls := l_calls;
END;`,
      {
        mode,
        code: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
        calls: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 100 },
      },
    )
    expect(result.outBinds).toMatchObject({ calls, code })
  })

  it('updates usage with writes, confirmed moves and deletes, and rolls it back with file changes', async () => {
    const suffix = randomBytes(8).toString('hex')
    const sql = odbStoragePackage.toSQLUp()
    await connection.execute(
      `DECLARE
  l_file CHAR(32);
  l_empty CHAR(32);
  l_endpoint CHAR(32);
  l_content BLOB;
  l_db_count NUMBER;
  l_db_bytes NUMBER;
  PROCEDURE expect_usage(p_id VARCHAR2, p_count NUMBER, p_bytes NUMBER) IS
  l_count NUMBER;
  l_bytes NUMBER;
  BEGIN
  SELECT file_count, total_bytes INTO l_count, l_bytes FROM odb_storage_usage WHERE id = p_id;
  IF l_count != p_count OR l_bytes != p_bytes THEN
    RAISE_APPLICATION_ERROR(-20000, 'Incorrect managed storage totals');
  END IF;
  END;
${extractProcedure(sql, 'account_file')}
BEGIN
  SELECT file_count, total_bytes INTO l_db_count, l_db_bytes
  FROM odb_storage_usage WHERE id = 'DB' FOR UPDATE;
  odb_storage.configure_s3(:name, 'https://storage.example.test', 'eu-stockholm-1',
  'test-bucket', 'access', 'secret', NULL);
  SELECT id INTO l_endpoint FROM odb_storage_s3_endpoints WHERE name = :name;
  expect_usage(l_endpoint, 0, 0);
  DBMS_LOB.CREATETEMPORARY(l_content, TRUE);
  DBMS_LOB.WRITEAPPEND(l_content, 3, HEXTORAW('010203'));
  odb_storage.write('storage-usage-test', 'usage.bin', 'application/octet-stream',
  l_content, NULL, l_file);
  DBMS_LOB.FREETEMPORARY(l_content);
  expect_usage('DB', l_db_count + 1, l_db_bytes + 3);
  odb_storage.write('storage-usage-test', 'empty.bin', 'application/octet-stream',
  EMPTY_BLOB(), NULL, l_empty);
  expect_usage('DB', l_db_count + 2, l_db_bytes + 3);
  odb_storage.remove('storage-usage-test', l_empty);
  expect_usage('DB', l_db_count + 1, l_db_bytes + 3);
  SAVEPOINT before_move;
  UPDATE odb_storage_files SET status = 'MIGRATING', s3_endpoint_id = l_endpoint,
  object_key = 'test/' || l_file WHERE id = l_file;
  expect_usage('DB', l_db_count + 1, l_db_bytes + 3);
  account_file(l_file, -1);
  UPDATE odb_storage_files SET backend = 'S3', content = NULL, status = 'ACTIVE' WHERE id = l_file;
  account_file(l_file, 1);
  expect_usage('DB', l_db_count, l_db_bytes);
  expect_usage(l_endpoint, 1, 3);
  odb_storage.remove('storage-usage-test', l_file);
  odb_storage.remove('storage-usage-test', l_file);
  expect_usage(l_endpoint, 1, 3);
  account_file(l_file, -1);
  DELETE FROM odb_storage_files WHERE id = l_file;
  expect_usage(l_endpoint, 0, 0);
  ROLLBACK TO before_move;
  expect_usage('DB', l_db_count + 1, l_db_bytes + 3);
  expect_usage(l_endpoint, 0, 0);
  SAVEPOINT before_remove;
  odb_storage.remove('storage-usage-test', l_file);
  expect_usage('DB', l_db_count, l_db_bytes);
  ROLLBACK TO before_remove;
  expect_usage('DB', l_db_count + 1, l_db_bytes + 3);
END;`,
      { name: `storage-usage-${suffix}` },
    )
  }, 30_000)

  it('matches an independently computed SigV4 signature', async () => {
    const sql = odbStoragePackage.toSQLUp({ schema: 'APP' })
    const signatureFunction = sql.match(
      /  FUNCTION s3_signature\([^;\n]*\) RETURN VARCHAR2 IS[\s\S]*?  END s3_signature;/,
    )?.[0]
    if (!signatureFunction) throw new Error('Generated S3 signature function not found')

    const timestamp = '20240102T030405Z'
    const date = '20240102'
    const region = 'us-east-1'
    const host = 'storage.example.test:9000'
    const uri = '/test-bucket/prefix/object'
    const secret = 'example-secret'
    const accessKey = 'example-access-key'
    const payloadHash = createHash('sha256').update('example payload').digest('hex')
    const scope = `${date}/${region}/s3/aws4_request`
    const signedHeaders = 'host;x-amz-content-sha256;x-amz-date'
    const headers = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${timestamp}\n`
    const canonical = ['PUT', uri, '', headers, signedHeaders, payloadHash].join('\n')
    const canonicalHash = createHash('sha256').update(canonical).digest('hex')
    const stringToSign = ['AWS4-HMAC-SHA256', timestamp, scope, canonicalHash].join('\n')
    const hmac = (key: string | Buffer, value: string) =>
      createHmac('sha256', key).update(value).digest()
    const key = hmac(hmac(hmac(hmac(`AWS4${secret}`, date), region), 's3'), 'aws4_request')
    const signature = hmac(key, stringToSign).toString('hex')
    const expected = `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`

    const result = await connection.execute<{ result: string }>(
      `DECLARE
${signatureFunction}
BEGIN
  :result := s3_signature('PUT', 'https://${host}', '${region}', '${accessKey}', '${secret}', '${uri}', '${payloadHash}', '${timestamp}');
END;`,
      { result: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 4000 } },
    )
    expect(result.outBinds?.result).toBe(expected)
  }, 30_000)

  it('appends a full chunk and a short final chunk without losing bytes', async () => {
    const sql = odbStoragePackage.toSQLUp({ schema: 'APP' })
    const readBody = sql.match(
      /l_total := l_total \+ UTL_RAW\.LENGTH\(l_chunk\);[\s\S]*?DBMS_LOB\.WRITEAPPEND\(p_content_out, UTL_RAW\.LENGTH\(l_chunk\), l_chunk\);/,
    )?.[0]
    if (!readBody) throw new Error('Generated S3 read body not found')
    await connection.execute(`DECLARE
  l_content BLOB;
  l_total NUMBER := 0;
  l_chunk RAW(8192);
  PROCEDURE append_chunk IS
  BEGIN
    ${readBody.replace('p_content_out', 'l_content')}
  END;
BEGIN
  DBMS_LOB.CREATETEMPORARY(l_content, TRUE);
  l_chunk := HEXTORAW(RPAD('ab', 16384, 'ab'));
  append_chunk;
  l_chunk := HEXTORAW('0001FF');
  append_chunk;
  IF l_total != 8195 OR DBMS_LOB.GETLENGTH(l_content) != 8195
    OR RAWTOHEX(DBMS_LOB.SUBSTR(l_content, 3, 8193)) != '0001FF' THEN
    RAISE_APPLICATION_ERROR(-20000, 'Incorrect S3 read length or content');
  END IF;
  DBMS_LOB.FREETEMPORARY(l_content);
END;`)
  }, 30_000)

  it('round-trips endpoint secrets with randomized ciphertext and rejects another field or encryption context', async () => {
    const storageSql = odbStoragePackage.toSQLUp()
    const settingsSql = odbSettingsPackage.toSQLUp()
    await connection.execute(`DECLARE
  l_first CLOB;
  l_second CLOB;
  l_rejected BOOLEAN := FALSE;
  FUNCTION master_key RETURN RAW IS
  BEGIN
    RETURN HEXTORAW(RPAD('12', 64, '12'));
  END;
${extractFunction(storageSql, 'encrypt_value')}
${extractFunction(storageSql, 'decrypt_value')}
${extractFunction(settingsSql, 'encrypt_value').replaceAll('encrypt_value', 'encrypt_setting')}
BEGIN
  l_first := encrypt_value('endpoint-a:access-key', 'example-secret');
  l_second := encrypt_value('endpoint-a:access-key', 'example-secret');
  IF DBMS_LOB.COMPARE(l_first, l_second) = 0 OR
     decrypt_value('endpoint-a:access-key', l_first) != 'example-secret' THEN
    RAISE_APPLICATION_ERROR(-20000, 'Endpoint secret round-trip or randomized IV failed');
  END IF;
  BEGIN
    l_second := decrypt_value('endpoint-a:secret-key', l_first);
  EXCEPTION WHEN OTHERS THEN
    IF INSTR(SQLERRM, 'SETTINGS_CIPHERTEXT_INVALID') = 0 THEN RAISE; END IF;
    l_rejected := TRUE;
  END;
  IF NOT l_rejected THEN
    RAISE_APPLICATION_ERROR(-20000, 'Ciphertext was accepted for another credential field');
  END IF;
  l_rejected := FALSE;
  l_first := encrypt_setting('endpoint-a:access-key', 'example-secret');
  BEGIN
    l_second := decrypt_value('endpoint-a:access-key', l_first);
  EXCEPTION WHEN OTHERS THEN
    IF INSTR(SQLERRM, 'SETTINGS_CIPHERTEXT_INVALID') = 0 THEN RAISE; END IF;
    l_rejected := TRUE;
  END;
  IF NOT l_rejected THEN
    RAISE_APPLICATION_ERROR(-20000, 'Settings ciphertext was accepted in the storage context');
  END IF;
END;`)
  }, 30_000)

  it('uses exponential retry delays without exceeding 24 hours', async () => {
    const sql = odbStoragePackage.toSQLUp()
    const delay = sql.match(/CASE WHEN attempts \+ 1 < 10 THEN .*? ELSE 86400 END/)?.[0]
    if (!delay) throw new Error('Generated retry delay expression not found')
    await connection.execute(`DECLARE
  l_failures NUMBER;
BEGIN
  SELECT COUNT(*) INTO l_failures FROM (
    SELECT 0 attempts, 300 expected FROM dual UNION ALL
    SELECT 1, 600 FROM dual UNION ALL
    SELECT 8, 76800 FROM dual UNION ALL
    SELECT 9, 86400 FROM dual
  ) WHERE ${delay} != expected;
  IF l_failures != 0 THEN
    RAISE_APPLICATION_ERROR(-20000, 'Incorrect retry delays');
  END IF;
END;`)
  }, 30_000)

  it('classifies only complete S3 authentication rejections as definitive PUT failures', async () => {
    const sql = odbStoragePackage.toSQLUp()
    await connection.execute(`DECLARE
${extractFunction(sql, 'is_rejected_put')}
BEGIN
  IF NOT is_rejected_put(403, '<Error><Code>SignatureDoesNotMatch</Code><Message>bad signature</Message></Error>')
     OR NOT is_rejected_put(403, '<?xml version="1.0"?><Error><Code>InvalidAccessKeyId</Code></Error>')
     OR is_rejected_put(500, '<Error><Code>SignatureDoesNotMatch</Code></Error>')
     OR is_rejected_put(403, '<Error><Code>AccessDenied</Code></Error>')
     OR is_rejected_put(403, '<Error><Code>SignatureDoesNotMatch</Code>')
     OR is_rejected_put(403, '<html><Code>SignatureDoesNotMatch</Code></html>') THEN
    RAISE_APPLICATION_ERROR(-20000, 'Incorrect PUT response classification');
  END IF;
END;`)
  }, 30_000)
})

describe.skipIf(!connectString || process.env.ODB_TEST_STORAGE_APP !== '1')(
  'named S3 endpoints on a deployed test schema',
  () => {
    let connection: Awaited<ReturnType<typeof connect>>
    beforeAll(async () => {
      connection = await connect({
        connectString,
        user: process.env.ODB_TEST_USER,
        password: process.env.ODB_TEST_PASSWORD,
        configDir: process.env.ODB_TEST_WALLET_DIR,
        walletLocation: process.env.ODB_TEST_WALLET_DIR,
        walletPassword: process.env.ODB_TEST_WALLET_PASSWORD,
      })
    }, 30_000)
    afterEach(async () => {
      await connection.rollback()
    })
    afterAll(async () => {
      await connection?.close()
    })

    it('compiles both generated transfer queue cursors', async () => {
      const sql = odbStoragePackage.toSQLUp()
      const cursors = ['unassigned', 'transfer'].map((name) => {
        const match = sql.match(new RegExp(`FOR ${name} IN \\((SELECT [^\\n]+)\\) LOOP`))
        if (!match) throw new Error(`Missing generated ${name} cursor`)
        return match[1]
      })
      await connection.execute(`DECLARE
  l_batch_size NUMBER := 1;
  l_batch_remaining NUMBER := 1;
BEGIN
  IF 1 = 0 THEN
    FOR unassigned IN (${cursors[0]}) LOOP NULL; END LOOP;
    FOR transfer IN (${cursors[1]}) LOOP NULL; END LOOP;
  END IF;
END;`)
    }, 30_000)

    it('keeps file/delete locations when switching defaults and rotating credentials, and rejects location mutation', async () => {
      const suffix = randomBytes(8).toString('hex')
      await connection.execute(
        `DECLARE
  l_a CHAR(32);
  l_rotated CHAR(32);
  l_file CHAR(32) := LOWER(RAWTOHEX(SYS_GUID()));
  l_access VARCHAR2(2000);
  l_count NUMBER;
  PROCEDURE expect_immutable(
    p_name VARCHAR2, p_endpoint VARCHAR2, p_region VARCHAR2,
    p_bucket VARCHAR2, p_prefix VARCHAR2
  ) IS
    l_rejected BOOLEAN := FALSE;
  BEGIN
    BEGIN
      odb_storage.configure_s3(p_name, p_endpoint, p_region, p_bucket,
        'access-a', 'secret-a', p_prefix);
    EXCEPTION WHEN OTHERS THEN
      IF INSTR(SQLERRM, 'STORAGE_S3_ENDPOINT_IMMUTABLE') = 0 THEN RAISE; END IF;
      l_rejected := TRUE;
    END;
    IF NOT l_rejected THEN
      RAISE_APPLICATION_ERROR(-20000, 'Location mutation was accepted');
    END IF;
  END;
BEGIN
  odb_storage.configure_s3(:name_a, 'https://a.example.test', 'eu-stockholm-1',
    'bucket-a', 'access-a', 'secret-a', 'prefix');
  odb_storage.configure_s3(:name_b, 'https://b.example.test', 'eu-stockholm-1',
    'bucket-b', 'access-b', 'secret-b', NULL);
  odb_storage.use_s3(:name_a);
  SELECT id, DBMS_LOB.SUBSTR(access_key, 2000, 1) INTO l_a, l_access
    FROM odb_storage_s3_endpoints WHERE name = :name_a;
  IF l_access = 'access-a' OR SUBSTR(l_access, 1, 3) != 'v1:' THEN
    RAISE_APPLICATION_ERROR(-20000, 'Credentials are not encrypted');
  END IF;
  INSERT INTO odb_storage_files
    (id, owner_id, file_name, mime_type, file_size, backend, s3_endpoint_id, object_key)
  VALUES (l_file, 'storage-test', 'test.txt', 'text/plain', 1, 'S3', l_a, 'prefix/test');
  odb_storage.remove('storage-test', l_file);
  odb_storage.remove('storage-test', l_file);
  odb_storage.use_s3(:name_b);
  odb_storage.configure_s3(:name_a, 'https://a.example.test', 'eu-stockholm-1',
    'bucket-a', 'rotated-access', 'rotated-secret', 'prefix');
  SELECT id INTO l_rotated FROM odb_storage_s3_endpoints
    WHERE name = :name_a AND DBMS_LOB.SUBSTR(access_key, 2000, 1) != l_access;
  IF l_rotated != l_a THEN
    RAISE_APPLICATION_ERROR(-20000, 'Credential rotation changed endpoint identity');
  END IF;
  SELECT COUNT(*) INTO l_count FROM odb_storage_files f
    JOIN odb_storage_transfers t ON t.storage_id = f.id
    WHERE f.id = l_file AND f.s3_endpoint_id = l_a AND t.s3_endpoint_id = l_a
      AND t.object_key = f.object_key AND t.operation = 'DELETE';
  IF l_count != 1 THEN
    RAISE_APPLICATION_ERROR(-20000, 'Default switch redirected an existing file or delete');
  END IF;
  expect_immutable(:name_a, 'https://changed.example.test', 'eu-stockholm-1', 'bucket-a', 'prefix');
  expect_immutable(:name_a, 'https://a.example.test', 'eu-other-1', 'bucket-a', 'prefix');
  expect_immutable(:name_a, 'https://a.example.test', 'eu-stockholm-1', 'different-bucket', 'prefix');
  expect_immutable(:name_a, 'https://a.example.test', 'eu-stockholm-1', 'bucket-a', 'other');
  expect_immutable(:name_a, 'https://a.example.test', 'eu-stockholm-1', 'bucket-a', NULL);
  expect_immutable(:name_b, 'https://b.example.test', 'eu-stockholm-1', 'bucket-b', 'prefix');
END;`,
        { name_a: `storage-test-a-${suffix}`, name_b: `storage-test-b-${suffix}` },
      )
    }, 30_000)

    it('preserves locations through deletion and waits for processing moves', async () => {
      const suffix = randomBytes(8).toString('hex')
      await connection.execute(
        `DECLARE
  l_endpoint CHAR(32);
  l_file CHAR(32);
  l_count NUMBER;
  l_rejected BOOLEAN := FALSE;
  PROCEDURE check_remove(p_status VARCHAR2, p_transfer_status VARCHAR2) IS
    l_key VARCHAR2(100);
  BEGIN
    l_file := LOWER(RAWTOHEX(SYS_GUID()));
    l_key := 'test/' || l_file;
    INSERT INTO odb_storage_files
      (id, owner_id, file_name, mime_type, file_size, backend, status, content, s3_endpoint_id, object_key)
    VALUES (l_file, 'storage-test', 'test.txt', 'text/plain', 0, 'DB', p_status,
      EMPTY_BLOB(), l_endpoint, l_key);
    IF p_transfer_status IS NOT NULL THEN
      INSERT INTO odb_storage_transfers
        (storage_id, source_backend, target_backend, operation, status, s3_endpoint_id, object_key)
      VALUES (l_file, 'DB', 'S3', 'MOVE', p_transfer_status, l_endpoint, l_key);
    END IF;
    odb_storage.remove('storage-test', l_file);
    odb_storage.remove('storage-test', l_file);
    SELECT COUNT(*) INTO l_count FROM odb_storage_files
      WHERE id = l_file AND status = 'DELETING' AND s3_endpoint_id = l_endpoint AND object_key = l_key;
    IF l_count != 1 THEN
      RAISE_APPLICATION_ERROR(-20000, 'Deletion lost the remote location');
    END IF;
    SELECT COUNT(*) INTO l_count FROM odb_storage_transfers
      WHERE storage_id = l_file AND operation = 'DELETE' AND s3_endpoint_id = l_endpoint AND object_key = l_key;
    IF (p_transfer_status IS NOT NULL AND l_count != 0) OR (p_transfer_status IS NULL AND l_count != 1) THEN
      RAISE_APPLICATION_ERROR(-20000, 'Incorrect cleanup queue for move state');
    END IF;
  END;
BEGIN
  odb_storage.configure_s3(:name, 'https://storage.example.test', 'eu-stockholm-1',
    'test-bucket', 'access', 'secret', NULL);
  SELECT id INTO l_endpoint FROM odb_storage_s3_endpoints WHERE name = :name;
  check_remove('MIGRATING', 'PROCESSING');
  check_remove('MIGRATING', 'UNCERTAIN');
  check_remove('MIGRATING', NULL);
  check_remove('ERROR', NULL);
  check_remove('ERROR', 'PROCESSING');
  check_remove('ERROR', 'UNCERTAIN');

  l_file := LOWER(RAWTOHEX(SYS_GUID()));
  INSERT INTO odb_storage_files (id, owner_id, file_name, mime_type, file_size, content)
    VALUES (l_file, 'storage-test', 'test.txt', 'text/plain', 0, EMPTY_BLOB());
  INSERT INTO odb_storage_refs (id_storage, entity_type, entity_id, relationship)
    VALUES (l_file, 'test', 'entity', 'test');
  BEGIN
    odb_storage.remove('storage-test', l_file);
  EXCEPTION WHEN OTHERS THEN
    IF INSTR(SQLERRM, 'STORAGE_FILE_REFERENCED') = 0 THEN RAISE; END IF;
    l_rejected := TRUE;
  END;
  IF NOT l_rejected THEN
    RAISE_APPLICATION_ERROR(-20000, 'Referenced file was deleted');
  END IF;
END;`,
        { name: `storage-state-${suffix}` },
      )
    }, 30_000)

    it('requires quiescence, preserves deletion intent, and does not commit the caller transaction', async () => {
      const endpointId = randomBytes(16).toString('hex')
      const fileId = randomBytes(16).toString('hex')
      const markerId = randomBytes(16).toString('hex')
      const transferId = randomBytes(16).toString('hex')
      const writerToken = randomBytes(16).toString('hex')
      const other = await connect({
        connectString,
        user: process.env.ODB_TEST_USER,
        password: process.env.ODB_TEST_PASSWORD,
        configDir: process.env.ODB_TEST_WALLET_DIR,
        walletLocation: process.env.ODB_TEST_WALLET_DIR,
        walletPassword: process.env.ODB_TEST_WALLET_PASSWORD,
      })
      try {
        await connection.execute(
          `BEGIN
  INSERT INTO odb_storage_s3_endpoints (id, name, endpoint, region, bucket, access_key, secret_key)
  VALUES (:endpoint, :endpoint_name, 'https://storage.example.test', 'us-east-1', 'test-bucket', 'invalid', 'invalid');
  INSERT INTO odb_storage_files
    (id, owner_id, file_name, mime_type, file_size, content, backend, status, s3_endpoint_id, object_key, checksum_sha256)
  VALUES (:file_id, 'storage-test', 'test.txt', 'text/plain', 0, EMPTY_BLOB(), 'DB', 'MIGRATING',
    :endpoint, 'test/object', RPAD('0', 64, '0'));
  INSERT INTO odb_storage_transfers
    (id, storage_id, source_backend, target_backend, operation, status, s3_endpoint_id, object_key, writer_token)
  VALUES (:transfer_id, :file_id, 'DB', 'S3', 'MOVE', 'UNCERTAIN', :endpoint, 'test/object', :writer_token);
END;`,
          {
            endpoint: endpointId,
            endpoint_name: `storage-reconcile-${endpointId}`,
            file_id: fileId,
            transfer_id: transferId,
            writer_token: writerToken,
          },
        )
        await connection.commit()
        const generatedConfirm = extractProcedure(
          odbStoragePackage.toSQLUp(),
          'confirm_writer_quiesced',
        )
        const untrustedConfirm = generatedConfirm.replace(
          "SYS_CONTEXT('USERENV', 'SESSION_USER')",
          "'#' || SYS_CONTEXT('USERENV', 'CURRENT_USER')",
        )
        if (untrustedConfirm === generatedConfirm)
          throw new Error('Generated operator identity check not found')
        await expect(
          other.execute(
            `DECLARE
${untrustedConfirm}
BEGIN
  confirm_writer_quiesced(:id, :token, 'test');
END;`,
            { id: transferId, token: writerToken },
          ),
        ).rejects.toThrow('STORAGE_OPERATOR_REQUIRED')
        if (process.env.ODB_TEST_UNPRIVILEGED_USER) {
          if (!process.env.ODB_TEST_UNPRIVILEGED_PASSWORD)
            throw new Error('ODB_TEST_UNPRIVILEGED_PASSWORD is required')
          const schema = await connection.execute<{ name: string }>(
            'SELECT USER AS "name" FROM dual',
          )
          const schemaName = schema.rows?.[0]?.name
          if (!schemaName || !/^[A-Za-z][A-Za-z0-9_$#]{0,127}$/.test(schemaName))
            throw new Error('Test schema name cannot be safely qualified')
          const unprivileged = await connect({
            connectString,
            user: process.env.ODB_TEST_UNPRIVILEGED_USER,
            password: process.env.ODB_TEST_UNPRIVILEGED_PASSWORD,
            configDir: process.env.ODB_TEST_WALLET_DIR,
            walletLocation: process.env.ODB_TEST_WALLET_DIR,
            walletPassword: process.env.ODB_TEST_WALLET_PASSWORD,
          })
          try {
            await expect(
              unprivileged.execute(
                `BEGIN ${schemaName}.odb_storage.confirm_writer_quiesced(:id, :token, 'test'); END;`,
                { id: transferId, token: writerToken },
              ),
            ).rejects.toThrow('STORAGE_OPERATOR_REQUIRED')
          } finally {
            await unprivileged.close()
          }
        }
        await connection.execute(
          `INSERT INTO odb_storage_files (id, owner_id, file_name, mime_type, file_size, content)
           VALUES (:id, 'storage-test', 'marker', 'text/plain', 0, EMPTY_BLOB())`,
          { id: markerId },
        )
        await expect(
          connection.execute('BEGIN odb_storage.reconcile(:owner_id, :id); END;', {
            owner_id: 'storage-test',
            id: transferId,
          }),
        ).rejects.toThrow('STORAGE_WRITER_NOT_QUIESCED')
        await expect(
          connection.execute('BEGIN odb_storage.reconcile(:owner_id, :id); END;', {
            owner_id: 'another-owner',
            id: transferId,
          }),
        ).rejects.toThrow('STORAGE_TRANSFER_NOT_FOUND')

        await other.execute('BEGIN odb_storage.remove(:owner_id, :id); END;', {
          owner_id: 'storage-test',
          id: fileId,
        })
        await other.commit()
        const blocked = await other.execute<{ count: number }>(
          `SELECT COUNT(*) AS "count" FROM odb_storage_transfers
           WHERE storage_id = :id AND operation = 'DELETE'`,
          { id: fileId },
        )
        expect(blocked.rows?.[0]?.count).toBe(0)

        await expect(
          other.execute('BEGIN odb_storage.confirm_writer_quiesced(:id, :token, :reason); END;', {
            id: transferId,
            token: randomBytes(16).toString('hex'),
            reason: 'verified test worker',
          }),
        ).rejects.toThrow('STORAGE_WRITER_TOKEN_MISMATCH')
        await expect(
          other.execute('BEGIN odb_storage.confirm_writer_quiesced(:id, :token, :reason); END;', {
            id: transferId,
            token: writerToken,
            reason: ' ',
          }),
        ).rejects.toThrow('STORAGE_CONFIRMATION_REASON_INVALID')
        await other.execute(
          'BEGIN odb_storage.confirm_writer_quiesced(:id, :token, :reason); END;',
          {
            id: transferId,
            token: writerToken,
            reason: 'verified test worker',
          },
        )
        const audit = await other.execute<{ count: number }>(
          `SELECT COUNT(*) AS "count" FROM odb_audit_logs
           WHERE event_name = 'storage.writer.quiesced'
             AND JSON_VALUE(attributes, '$."storage.transfer.id"') = :id
             AND JSON_VALUE(attributes, '$."storage.writer.token"') = :token
             AND JSON_VALUE(attributes, '$."storage.reason"') = 'verified test worker'`,
          { id: transferId, token: writerToken },
        )
        expect(audit.rows?.[0]?.count).toBe(1)
        await other.execute(
          "UPDATE odb_storage_transfers SET status = 'PROCESSING' WHERE id = :id",
          {
            id: transferId,
          },
        )
        await other.commit()
        await expect(
          other.execute('BEGIN odb_storage.confirm_writer_quiesced(:id, :token, :reason); END;', {
            id: transferId,
            token: writerToken,
            reason: 'verified test worker',
          }),
        ).rejects.toThrow('STORAGE_TRANSFER_NOT_RECONCILABLE')
        await other.execute(
          "UPDATE odb_storage_transfers SET status = 'UNCERTAIN' WHERE id = :id",
          {
            id: transferId,
          },
        )
        await other.commit()
        await expect(
          connection.execute('BEGIN odb_storage.reconcile(:owner_id, :id); END;', {
            owner_id: 'storage-test',
            id: transferId,
          }),
        ).rejects.toThrow()
        const state = await other.execute<{
          status: string
          file_status: string
          has_content: number
          has_error: number
          confirmed_token: string
        }>(
          `SELECT t.status AS "status", f.status AS "file_status",
            CASE WHEN f.content IS NOT NULL THEN 1 ELSE 0 END AS "has_content",
            CASE WHEN t.error IS NOT NULL THEN 1 ELSE 0 END AS "has_error",
            t.writer_quiesced_token AS "confirmed_token"
           FROM odb_storage_transfers t JOIN odb_storage_files f ON f.id = t.storage_id
           WHERE t.id = :id`,
          { id: transferId },
        )
        expect(state.rows?.[0]).toEqual({
          status: 'UNCERTAIN',
          file_status: 'DELETING',
          has_content: 1,
          has_error: 1,
          confirmed_token: writerToken,
        })
        const marker = await other.execute<{ count: number }>(
          'SELECT COUNT(*) AS "count" FROM odb_storage_files WHERE id = :id',
          { id: markerId },
        )
        expect(marker.rows?.[0]?.count).toBe(0)
      } finally {
        await connection.rollback()
        await other.rollback()
        await other.execute(
          `BEGIN
  DELETE FROM odb_storage_transfers WHERE id = :transfer_id;
  DELETE FROM odb_storage_files WHERE id = :file_id;
  DELETE FROM odb_storage_s3_endpoints WHERE id = :endpoint;
  DELETE FROM odb_audit_logs WHERE event_name = 'storage.writer.quiesced'
    AND JSON_VALUE(attributes, '$."storage.transfer.id"') = :transfer_id;
END;`,
          { transfer_id: transferId, file_id: fileId, endpoint: endpointId },
        )
        await other.commit()
        await other.close()
      }
    }, 60_000)

    it.each([
      {
        mode: 'valid',
        transfer: 'COMPLETE',
        file: 'ACTIVE',
        backend: 'S3',
        content: 0,
        deletes: 0,
      },
      { mode: 'missing', transfer: 'FAILED', file: 'ERROR', backend: 'DB', content: 1, deletes: 0 },
      {
        mode: 'corrupt',
        transfer: 'UNCERTAIN',
        file: 'MIGRATING',
        backend: 'DB',
        content: 1,
        deletes: 0,
      },
      {
        mode: 'timeout',
        transfer: 'UNCERTAIN',
        file: 'MIGRATING',
        backend: 'DB',
        content: 1,
        deletes: 0,
      },
      {
        mode: 'lost',
        transfer: 'UNCERTAIN',
        file: 'MIGRATING',
        backend: 'DB',
        content: 1,
        deletes: 0,
      },
      {
        mode: 'lost-valid',
        transfer: 'UNCERTAIN',
        file: 'MIGRATING',
        backend: 'DB',
        content: 1,
        deletes: 0,
      },
      {
        mode: 'deleting',
        transfer: 'COMPLETE',
        file: 'DELETING',
        backend: 'S3',
        content: 0,
        deletes: 1,
      },
      {
        mode: 'missing-deleting',
        transfer: 'COMPLETE',
        file: 'DELETING',
        backend: 'DB',
        content: 1,
        deletes: 1,
      },
      {
        mode: 'late',
        transfer: 'UNCERTAIN',
        file: 'DELETING',
        backend: 'DB',
        content: 1,
        deletes: 0,
      },
    ])(
      'fences and reconciles $mode remote outcomes',
      async (scenario) => {
        const endpointId = randomBytes(16).toString('hex')
        const fileId = randomBytes(16).toString('hex')
        const transferId = randomBytes(16).toString('hex')
        const writerToken = randomBytes(16).toString('hex')
        const checksum = createHash('sha256').update('payload').digest('hex')
        const sql = odbStoragePackage.toSQLUp()
        try {
          await connection.execute(
            `DECLARE
  l_content BLOB;
  l_data RAW(100) := UTL_RAW.CAST_TO_RAW('payload');
BEGIN
  INSERT INTO odb_storage_s3_endpoints (id, name, endpoint, region, bucket, access_key, secret_key)
  VALUES (:endpoint, :endpoint_name, 'https://storage.example.test', 'us-east-1', 'test-bucket', 'invalid', 'invalid');
  INSERT INTO odb_storage_files
    (id, owner_id, file_name, mime_type, file_size, content, backend, status, s3_endpoint_id, object_key, checksum_sha256)
  VALUES (:file_id, 'storage-test', 'test.txt', 'text/plain', 7, EMPTY_BLOB(), 'DB', 'MIGRATING',
    :endpoint, 'test/object', :checksum)
  RETURNING content INTO l_content;
  DBMS_LOB.WRITEAPPEND(l_content, UTL_RAW.LENGTH(l_data), l_data);
  INSERT INTO odb_storage_transfers
    (id, storage_id, source_backend, target_backend, operation, status, s3_endpoint_id, object_key,
     writer_token, writer_quiesced_at, writer_quiesced_by, writer_quiesced_token, writer_quiesced_reason)
  VALUES (:transfer_id, :file_id, 'DB', 'S3', 'MOVE', 'UNCERTAIN', :endpoint, 'test/object',
    :writer_token, SYS_EXTRACT_UTC(SYSTIMESTAMP), 'test-operator', :writer_token, 'test evidence');
END;`,
            {
              endpoint: endpointId,
              endpoint_name: `storage-reconcile-${endpointId}`,
              file_id: fileId,
              transfer_id: transferId,
              writer_token: writerToken,
              checksum,
            },
          )
          await connection.commit()
          const reconcile = `DECLARE
  l_mode VARCHAR2(30) := :mode;
  l_file_id VARCHAR2(32) := :file_id;
  l_transfer_id VARCHAR2(32) := :transfer_id;
${extractFunction(sql, 'lock_storage_file')}
${extractFunction(sql, 'lock_transfer_claim')}
  PROCEDURE load_s3_config(
    p_id IN VARCHAR2, p_endpoint OUT VARCHAR2, p_region OUT VARCHAR2,
    p_bucket OUT VARCHAR2, p_access_key OUT VARCHAR2, p_secret_key OUT VARCHAR2,
    p_prefix OUT VARCHAR2
  ) IS
  BEGIN
    p_endpoint := 'test'; p_region := 'test'; p_bucket := 'test';
    p_access_key := 'test'; p_secret_key := 'test'; p_prefix := NULL;
  END;
  PROCEDURE s3_request(
    p_endpoint IN VARCHAR2, p_region IN VARCHAR2, p_bucket IN VARCHAR2,
    p_access_key IN VARCHAR2, p_secret_key IN VARCHAR2, p_object_key IN VARCHAR2,
    p_method IN VARCHAR2, p_content_in IN BLOB, p_probe IN BOOLEAN, p_content_out OUT BLOB
  ) IS
    PRAGMA AUTONOMOUS_TRANSACTION;
    l_data RAW(100);
  BEGIN
    IF l_mode IN ('lost', 'lost-valid', 'late') THEN
      UPDATE odb_storage_transfers SET status = 'UNCERTAIN', claim_token = NULL,
        lease_until = NULL, error = 'new-owner-state'
        WHERE id = l_transfer_id;
      IF l_mode = 'late' THEN
        odb_storage.remove('storage-test', l_file_id);
      END IF;
    ELSIF l_mode IN ('deleting', 'missing-deleting') THEN
      UPDATE odb_storage_files SET status = 'DELETING' WHERE id = l_file_id;
    END IF;
    COMMIT;
    IF l_mode = 'timeout' THEN
      RAISE_APPLICATION_ERROR(-20001, 'simulated GET timeout');
    END IF;
    IF l_mode IN ('missing', 'missing-deleting', 'lost', 'late') THEN
      RAISE_APPLICATION_ERROR(-20007, 'STORAGE_OBJECT_NOT_FOUND');
    END IF;
    l_data := UTL_RAW.CAST_TO_RAW(CASE WHEN l_mode = 'corrupt' THEN 'corrupt' ELSE 'payload' END);
    DBMS_LOB.CREATETEMPORARY(p_content_out, TRUE, DBMS_LOB.CALL);
    DBMS_LOB.WRITEAPPEND(p_content_out, UTL_RAW.LENGTH(l_data), l_data);
  END;
${extractProcedure(sql, 'reconcile')}
BEGIN
  reconcile('storage-test', l_transfer_id);
END;`
          const invocation = connection.execute(reconcile, {
            mode: scenario.mode,
            file_id: fileId,
            transfer_id: transferId,
          })
          if (scenario.mode === 'corrupt') {
            await expect(invocation).rejects.toThrow('STORAGE_OBJECT_INTEGRITY_FAILED')
          } else if (scenario.mode === 'timeout') {
            await expect(invocation).rejects.toThrow('simulated GET timeout')
          } else if (
            scenario.mode === 'lost' ||
            scenario.mode === 'lost-valid' ||
            scenario.mode === 'late'
          ) {
            await expect(invocation).rejects.toThrow('STORAGE_TRANSFER_CLAIM_LOST')
          } else {
            await invocation
          }
          const state = await connection.execute<{
            transfer: string
            file: string
            backend: string
            content: number
            deletes: number
            confirmed_token: string | null
          }>(
            `SELECT t.status AS "transfer", f.status AS "file", f.backend AS "backend",
            CASE WHEN f.content IS NOT NULL THEN 1 ELSE 0 END AS "content",
            (SELECT COUNT(*) FROM odb_storage_transfers d
             WHERE d.storage_id = f.id AND d.operation = 'DELETE') AS "deletes",
            t.writer_quiesced_token AS "confirmed_token"
           FROM odb_storage_transfers t JOIN odb_storage_files f ON f.id = t.storage_id
           WHERE t.id = :id`,
            { id: transferId },
          )
          expect(state.rows?.[0]).toEqual({
            transfer: scenario.transfer,
            file: scenario.file,
            backend: scenario.backend,
            content: scenario.content,
            deletes: scenario.deletes,
            confirmed_token: ['valid', 'missing', 'deleting', 'missing-deleting'].includes(
              scenario.mode,
            )
              ? null
              : writerToken,
          })
        } finally {
          await connection.rollback()
          await connection.execute(
            `BEGIN
  DELETE FROM odb_storage_transfers WHERE storage_id = :file_id;
  DELETE FROM odb_storage_files WHERE id = :file_id;
  DELETE FROM odb_storage_s3_endpoints WHERE id = :endpoint;
END;`,
            { file_id: fileId, endpoint: endpointId },
          )
          await connection.commit()
        }
      },
      60_000,
    )

    it.skipIf(process.env.ODB_TEST_STORAGE_LIVE !== '1')(
      'moves, reads and deletes a file through a configured S3 endpoint',
      async () => {
        const endpointName = process.env.ODB_TEST_STORAGE_ENDPOINT_NAME
        if (!endpointName) throw new Error('ODB_TEST_STORAGE_ENDPOINT_NAME is required')
        const owner = `storage-live-${randomBytes(8).toString('hex')}`
        const created = await connection.execute<{ file_id: string }>(
          `DECLARE
  l_content BLOB;
  l_id CHAR(32);
  l_endpoint CHAR(32);
  l_prefix VARCHAR2(1024);
  l_enabled NUMBER;
  l_data RAW(100) := UTL_RAW.CAST_TO_RAW('live storage lifecycle test');
BEGIN
  SELECT COUNT(*) INTO l_enabled FROM odb_settings_store
    WHERE id = 'S3_ENABLED' AND DBMS_LOB.COMPARE(value, 'Y') = 0;
  IF l_enabled != 1 THEN RAISE_APPLICATION_ERROR(-20000, 'S3_ENABLED must be Y'); END IF;
  SELECT id, prefix INTO l_endpoint, l_prefix FROM odb_storage_s3_endpoints WHERE name = :endpoint;
  DBMS_LOB.CREATETEMPORARY(l_content, TRUE);
  DBMS_LOB.WRITEAPPEND(l_content, UTL_RAW.LENGTH(l_data), l_data);
  odb_storage.write(:owner, 'lifecycle.txt', 'text/plain', l_content, NULL, l_id);
  UPDATE odb_storage_transfers SET s3_endpoint_id = l_endpoint,
    object_key = CASE WHEN l_prefix IS NULL THEN l_id ELSE l_prefix || '/' || l_id END,
    next_attempt_at = SYS_EXTRACT_UTC(SYSTIMESTAMP)
    WHERE storage_id = l_id AND operation = 'MOVE';
  :file_id := l_id;
  DBMS_LOB.FREETEMPORARY(l_content);
  COMMIT;
END;`,
          {
            endpoint: endpointName,
            owner,
            file_id: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 32 },
          },
        )
        const fileId = created.outBinds?.file_id
        if (!fileId) throw new Error(`Live storage write did not return an ID for ${owner}`)
        await connection.execute('BEGIN odb_storage.sync; END;')
        const migrated = await connection.execute<{
          backend: string
          file: string
          transfer: string
          error: string | null
        }>(
          `SELECT f.backend AS "backend", f.status AS "file", t.status AS "transfer", t.error AS "error"
           FROM odb_storage_files f JOIN odb_storage_transfers t ON t.storage_id = f.id
           WHERE f.id = :id AND t.operation = 'MOVE'`,
          { id: fileId },
        )
        expect(migrated.rows?.[0], `Live storage file ${fileId}`).toEqual({
          backend: 'S3',
          file: 'ACTIVE',
          transfer: 'COMPLETE',
          error: null,
        })
        await connection.execute(
          `DECLARE
  l_name VARCHAR2(255); l_mime VARCHAR2(200); l_size NUMBER; l_content BLOB; l_meta CLOB;
BEGIN
  odb_storage.read(:owner, :id, l_name, l_mime, l_size, l_content, l_meta);
  IF l_name != 'lifecycle.txt' OR l_mime != 'text/plain' OR l_size != 27
     OR UTL_RAW.CAST_TO_VARCHAR2(DBMS_LOB.SUBSTR(l_content, 27, 1)) != 'live storage lifecycle test' THEN
    RAISE_APPLICATION_ERROR(-20000, 'Live storage retrieval differs from uploaded content');
  END IF;
  odb_storage.remove(:owner, :id);
  COMMIT;
END;`,
          { owner, id: fileId },
        )
        await connection.execute('BEGIN odb_storage.sync; END;')
        const remaining = await connection.execute<{ count: number }>(
          'SELECT COUNT(*) AS "count" FROM odb_storage_files WHERE id = :id',
          { id: fileId },
        )
        expect(remaining.rows?.[0]?.count, `Live storage file ${fileId}`).toBe(0)
        await connection.execute('DELETE FROM odb_storage_transfers WHERE storage_id = :id', {
          id: fileId,
        })
        await connection.commit()
      },
      120_000,
    )
  },
)
