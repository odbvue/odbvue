import { createHash, createHmac } from 'node:crypto'
import oracledb from 'oracledb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { connect } from '../../../src/execution/oracle.js'
import { odbStoragePackage } from '../../../src/capabilities/storage/index.js'

const connectString = process.env.ODB_TEST_CONNECT_STRING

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
})
