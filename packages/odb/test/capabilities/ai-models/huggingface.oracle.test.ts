import { randomBytes } from 'node:crypto'
import oracledb from 'oracledb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { connect } from '../../../src/execution/oracle.js'

const connectString = process.env.ODB_TEST_CONNECT_STRING
const modelRevision = 'e7d0a2fccea0a3d9ddbe9b889848c45f39a1bd73'
const vocabularyRevision = '1110a243fdf4706b3f48f1d95db1a4f5529b4d41'
const vocabularySha = '07eced375cec144d27c900241f3e339478dec958f92fddbc551f295c992038a3'

describe.skipIf(!connectString || process.env.ODB_TEST_HF_MODEL_SMOKE !== '1')(
  'Hugging Face model installation on an isolated Oracle test schema',
  () => {
    const modelName = `OVT_HF_${randomBytes(8).toString('hex').toUpperCase()}`
    let connection: Awaited<ReturnType<typeof connect>>
    let installed = false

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
      if (!connection) return
      try {
        if (installed) {
          await connection.execute(
            'BEGIN DBMS_VECTOR.DROP_ONNX_MODEL(model_name => :name, force => FALSE); END;',
            { name: modelName },
          )
        }
      } finally {
        await connection.close()
      }
    })

    it('imports the prepared model and validates its embedding and matching vocabulary', async () => {
      const result = await connection.execute(
        `DECLARE
  l_metadata CLOB;
  l_model_revision VARCHAR2(40);
  l_model_size NUMBER;
  l_model_sha VARCHAR2(64);
  l_vocabulary_revision VARCHAR2(40);
  l_vocabulary_size NUMBER;
  l_vocabulary_sha VARCHAR2(64);
  l_verified BOOLEAN;
  l_dimensions PLS_INTEGER;
BEGIN
  pck_ai_models.install_huggingface_from(
    :name, 'maxjahn/pretrained-for-oracle', :model_revision,
    'models/sentence-transformers_all-MiniLM-L6-v2.onnx',
    'sentence-transformers/all-MiniLM-L6-v2', :vocabulary_revision, 'vocab.txt',
    :expected_vocabulary_sha, l_metadata, l_model_revision, l_model_size, l_model_sha,
    l_vocabulary_revision, l_vocabulary_size, l_vocabulary_sha, l_verified, l_dimensions
  );
  :actual_model_revision := l_model_revision;
  :actual_vocabulary_revision := l_vocabulary_revision;
  :actual_vocabulary_sha := l_vocabulary_sha;
  :dimensions := l_dimensions;
  IF l_verified THEN :verified := 1; ELSE :verified := 0; END IF;
  IF DBMS_LOB.ISTEMPORARY(l_metadata) = 1 THEN DBMS_LOB.FREETEMPORARY(l_metadata); END IF;
END;`,
        {
          name: modelName,
          model_revision: modelRevision,
          vocabulary_revision: vocabularyRevision,
          expected_vocabulary_sha: vocabularySha,
          actual_model_revision: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 40 },
          actual_vocabulary_revision: {
            dir: oracledb.BIND_OUT,
            type: oracledb.STRING,
            maxSize: 40,
          },
          actual_vocabulary_sha: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 64 },
          dimensions: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
          verified: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER },
        },
      )
      installed = true
      expect(result.outBinds).toEqual({
        actual_model_revision: modelRevision,
        actual_vocabulary_revision: vocabularyRevision,
        actual_vocabulary_sha: vocabularySha,
        dimensions: 384,
        verified: 1,
      })
    }, 600_000)
  },
)
