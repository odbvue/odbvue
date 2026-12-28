import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { connect } from '../src/execution/oracle.js'

const connectString = process.env.ODB_TEST_CONNECT_STRING

describe.skipIf(!connectString)(
  'Knoba installation worker on Oracle with isolated fixtures',
  () => {
    const suffix = randomBytes(5).toString('hex').toUpperCase()
    const installs = `OVT_INSTALL_${suffix}`
    const catalog = `OVT_CATALOG_${suffix}`
    const models = `OVT_MODELS_${suffix}`
    const created: string[] = []
    let connection: Awaited<ReturnType<typeof connect>>
    let worker: string

    beforeAll(async () => {
      vi.stubEnv('ODBVUE_ADB_SCHEMA_USERNAME', process.env.ODB_TEST_USER || 'ODB_TEST')
      vi.stubEnv('ODBVUE_ADB_SCHEMA_PASSWORD', 'test-password')
      vi.stubEnv('ODBVUE_APP_ADMIN_USERNAME', 'owner@example.test')
      vi.stubEnv('ODBVUE_APP_ADMIN_PASSWORD', 'CustomSecure123!')
      const { knobaPackage } =
        await import('../../../apps/db/src/migrations/00000000000004-knoba.js')
      const sql = knobaPackage.toSQLUp()
      const start = sql.indexOf('PROCEDURE install_model_job IS')
      const end = sql.indexOf('END install_model_job;', start)
      if (start < 0 || end < 0) throw new Error('Model installation worker SQL not found')
      worker = sql
        .slice(start, end + 'END install_model_job;'.length)
        .replaceAll('knb_model_installs', installs)
        .replaceAll('knb_model_catalog', catalog)
        .replaceAll('user_mining_models', models)
        .replace(/DBMS_LOCK.ALLOCATE_UNIQUE\([^;]+;/, 'allocate_lock(l_handle);')
        .replace(/DBMS_LOCK.REQUEST\([^;]+;/, 'request_lock(l_handle);')
        .replaceAll('DBMS_LOCK.RELEASE(l_handle)', 'release_lock(l_handle)')
        .replaceAll('odb_settings.read(', 'read_source(')
        .replaceAll('odb_settings.remove(', 'remove_source(')
        .replaceAll('pck_ai_models.install_model(', 'load_model(')
        .replaceAll('pck_ai_models.install_zip(', 'load_zip(')
        .replaceAll('pck_ai_models.embed(', 'embed_model(')
        .replaceAll('DBMS_LOB.FREETEMPORARY(l_embedding)', 'free_embedding(l_embedding)')
        .replaceAll(
          'DBMS_VECTOR.DROP_ONNX_MODEL(model_name => installation.model_name, force => FALSE)',
          'drop_model(installation.model_name)',
        )
      if (
        /DBMS_LOCK\.|DBMS_VECTOR\.|user_mining_models|odb_settings\.|pck_ai_models\./.test(worker)
      ) {
        throw new Error('Worker fixture still references application dependencies')
      }
      connection = await connect({
        connectString,
        user: process.env.ODB_TEST_USER,
        password: process.env.ODB_TEST_PASSWORD,
        configDir: process.env.ODB_TEST_WALLET_DIR,
        walletLocation: process.env.ODB_TEST_WALLET_DIR,
        walletPassword: process.env.ODB_TEST_WALLET_PASSWORD,
      })
      for (const [name, columns] of [
        [
          installs,
          `model_name VARCHAR2(123) PRIMARY KEY, setting_id VARCHAR2(128),
         entry_name VARCHAR2(255), temporary_source CHAR(1), status VARCHAR2(16),
         reindex_after_install CHAR(1) DEFAULT 'N' NOT NULL, dimensions NUMBER,
         error VARCHAR2(2000), created_at TIMESTAMP, updated_at TIMESTAMP`,
        ],
        [catalog, 'model_name VARCHAR2(123) PRIMARY KEY, dimensions NUMBER'],
        [models, 'model_name VARCHAR2(123) PRIMARY KEY, algorithm VARCHAR2(30)'],
      ]) {
        await connection.execute(`CREATE TABLE ${name} (${columns})`)
        created.push(name)
      }
    }, 60_000)

    afterAll(async () => {
      if (connection) {
        await connection.rollback()
        for (const name of created.toReversed()) await connection.execute(`DROP TABLE ${name}`)
        await connection.close()
      }
      vi.unstubAllEnvs()
    })

    it('drains a mixed queue, commits statuses, sanitizes errors, and cleans resources before aggregate failure', async () => {
      const names = [
        'A_LOAD_FAIL',
        'B_EMBED_FAIL',
        'C_MISMATCH',
        'D_NULL',
        'E_EMPTY',
        'F_MALFORMED',
        'G_MATCH',
        'H_CUSTOM',
        'I_EXISTING_BAD',
        'J_EXISTING_GOOD',
        'K_CLEANUP_FAIL',
        'L_PARTIAL_LOAD',
      ]
      for (const name of names) {
        await connection.execute(
          `INSERT INTO ${installs}
         (model_name, setting_id, temporary_source, status, created_at)
         VALUES (:name, :name, 'Y', 'QUEUED', TIMESTAMP '2026-01-01 00:00:00')`,
          { name },
        )
        if (name !== 'H_CUSTOM') {
          await connection.execute(`INSERT INTO ${catalog} VALUES (:name, 2)`, { name })
        }
      }
      for (const name of ['I_EXISTING_BAD', 'J_EXISTING_GOOD']) {
        await connection.execute(`INSERT INTO ${models} VALUES (:name, 'ONNX')`, { name })
      }
      await connection.commit()
      const routines = `DECLARE
  g_releases PLS_INTEGER := 0;
  g_created PLS_INTEGER := 0;
  g_freed PLS_INTEGER := 0;
  g_removed PLS_INTEGER := 0;
  g_loads PLS_INTEGER := 0;
  g_dropped PLS_INTEGER := 0;
  g_retry BOOLEAN := FALSE;
  g_busy BOOLEAN := FALSE;
  g_selected PLS_INTEGER := 0;
  PROCEDURE select_model(p_name VARCHAR2, p_job_id OUT VARCHAR2) IS
  BEGIN
    IF g_busy THEN
      raise_application_error(-20998, 'ODB_ERROR|CONFLICT|KNOBA_INDEXING_BUSY');
    END IF;
    g_selected := g_selected + 1;
    p_job_id := p_name;
  END;
  PROCEDURE allocate_lock(p_handle OUT VARCHAR2) IS
  BEGIN p_handle := 'fixture'; END;
  FUNCTION request_lock(p_handle VARCHAR2) RETURN NUMBER IS
  BEGIN RETURN 0; END;
  FUNCTION release_lock(p_handle VARCHAR2) RETURN NUMBER IS
  BEGIN g_releases := g_releases + 1; RETURN 0; END;
  PROCEDURE read_source(p_source VARCHAR2, p_uri IN OUT VARCHAR2, p_meta IN OUT CLOB) IS
  BEGIN
    IF p_uri IS NOT NULL OR p_meta IS NOT NULL THEN
      raise_application_error(-20000, 'Source variables were not reset');
    END IF;
    p_uri := 'fixture';
    p_meta := TO_CLOB('{}');
  END;
  PROCEDURE remove_source(p_source VARCHAR2) IS
  BEGIN g_removed := g_removed + 1; END;
  PROCEDURE load_model(p_name VARCHAR2, p_uri VARCHAR2) IS
  BEGIN
    g_loads := g_loads + 1;
    IF p_name = 'A_LOAD_FAIL' THEN
      raise_application_error(-20000, 'private URL must not appear in diagnostics');
    END IF;
    INSERT INTO ${models} VALUES (p_name, 'ONNX');
    COMMIT;
    IF p_name = 'L_PARTIAL_LOAD' THEN
      raise_application_error(-20000, 'Loader failed after model creation');
    END IF;
  END;
  PROCEDURE load_zip(p_name VARCHAR2, p_uri VARCHAR2, p_entry VARCHAR2) IS
  BEGIN load_model(p_name, p_uri); END;
  PROCEDURE drop_model(p_name VARCHAR2) IS
  BEGIN
    IF p_name IN ('I_EXISTING_BAD', 'J_EXISTING_GOOD', 'L_PARTIAL_LOAD') THEN
      raise_application_error(-20000, 'Attempted to drop an unowned model');
    END IF;
    IF p_name = 'K_CLEANUP_FAIL' THEN
      raise_application_error(-20000, 'Model removal failed');
    END IF;
    DELETE FROM ${models} WHERE model_name = p_name;
    COMMIT;
    g_dropped := g_dropped + 1;
  END;
  PROCEDURE embed_model(p_name VARCHAR2, p_text CLOB, p_embedding IN OUT CLOB) IS
    l_text VARCHAR2(100);
  BEGIN
    IF p_embedding IS NOT NULL THEN
      raise_application_error(-20000, 'Embedding variable was not reset');
    END IF;
    IF g_retry THEN l_text := '[1,2]';
    ELSIF p_name = 'B_EMBED_FAIL' THEN
      raise_application_error(-20000, 'private URL must not appear in diagnostics');
    ELSIF p_name = 'D_NULL' THEN
      p_embedding := NULL;
      RETURN;
    ELSIF p_name = 'E_EMPTY' THEN l_text := '[]';
    ELSIF p_name = 'F_MALFORMED' THEN l_text := '{invalid';
    ELSIF p_name IN ('C_MISMATCH', 'H_CUSTOM', 'I_EXISTING_BAD', 'K_CLEANUP_FAIL') THEN l_text := '[1,2,3]';
    ELSE l_text := '[1,2]';
    END IF;
    DBMS_LOB.CREATETEMPORARY(p_embedding, TRUE);
    DBMS_LOB.WRITEAPPEND(p_embedding, LENGTH(l_text), l_text);
    g_created := g_created + 1;
  END;
  PROCEDURE free_embedding(p_embedding IN OUT CLOB) IS
  BEGIN
    DBMS_LOB.FREETEMPORARY(p_embedding);
    g_freed := g_freed + 1;
  END;
  ${worker}`
      await connection.execute(`${routines}
BEGIN
  BEGIN
    install_model_job;
    raise_application_error(-20000, 'Expected aggregate installation failure');
  EXCEPTION WHEN OTHERS THEN
    IF SQLCODE != -20001 OR INSTR(SQLERRM, '9 model installation(s) failed') = 0 THEN
      RAISE;
    END IF;
  END;
  IF g_releases != 1 OR g_created != 8 OR g_freed != 8 OR g_removed != 12
     OR g_loads != 10 OR g_dropped != 5 THEN
    raise_application_error(-20000, 'Incorrect lock, LOB, or source cleanup');
  END IF;
  install_model_job;
  IF g_releases != 2 OR g_created != 8 OR g_removed != 12 OR g_loads != 10 THEN
    raise_application_error(-20000, 'Completed installations were retried');
  END IF;
END;`)
      await connection.rollback()
      const result = await connection.execute<{
        MODEL_NAME: string
        STATUS: string
        ERROR: string | null
      }>(`SELECT model_name, status, error FROM ${installs} ORDER BY model_name`)
      expect(result.rows).toEqual([
        {
          MODEL_NAME: 'A_LOAD_FAIL',
          STATUS: 'FAILED',
          ERROR: 'Installation failed. Check the model, database grants and network access.',
        },
        {
          MODEL_NAME: 'B_EMBED_FAIL',
          STATUS: 'FAILED',
          ERROR: 'Installed model could not generate a test embedding.',
        },
        {
          MODEL_NAME: 'C_MISMATCH',
          STATUS: 'FAILED',
          ERROR: 'Embedding dimensions mismatch. Expected 2; received 3.',
        },
        {
          MODEL_NAME: 'D_NULL',
          STATUS: 'FAILED',
          ERROR: 'Installed model returned no embedding.',
        },
        {
          MODEL_NAME: 'E_EMPTY',
          STATUS: 'FAILED',
          ERROR: 'Installed model returned an empty embedding.',
        },
        {
          MODEL_NAME: 'F_MALFORMED',
          STATUS: 'FAILED',
          ERROR: 'Installed model returned a malformed embedding.',
        },
        { MODEL_NAME: 'G_MATCH', STATUS: 'INSTALLED', ERROR: null },
        { MODEL_NAME: 'H_CUSTOM', STATUS: 'INSTALLED', ERROR: null },
        {
          MODEL_NAME: 'I_EXISTING_BAD',
          STATUS: 'FAILED',
          ERROR: 'Embedding dimensions mismatch. Expected 2; received 3.',
        },
        { MODEL_NAME: 'J_EXISTING_GOOD', STATUS: 'INSTALLED', ERROR: null },
        {
          MODEL_NAME: 'K_CLEANUP_FAIL',
          STATUS: 'FAILED',
          ERROR:
            'Embedding dimensions mismatch. Expected 2; received 3. Database model cleanup failed; retry will revalidate the retained model.',
        },
        {
          MODEL_NAME: 'L_PARTIAL_LOAD',
          STATUS: 'FAILED',
          ERROR: 'Installation failed. Check the model, database grants and network access.',
        },
      ])
      const retained = await connection.execute<{ MODEL_NAME: string }>(
        `SELECT model_name FROM ${models} ORDER BY model_name`,
      )
      expect(retained.rows?.map((row) => row.MODEL_NAME)).toEqual([
        'G_MATCH',
        'H_CUSTOM',
        'I_EXISTING_BAD',
        'J_EXISTING_GOOD',
        'K_CLEANUP_FAIL',
        'L_PARTIAL_LOAD',
      ])
      await connection.execute(`${routines}
BEGIN
  g_retry := TRUE;
  UPDATE ${installs} SET status = 'QUEUED'
    WHERE model_name IN ('B_EMBED_FAIL', 'I_EXISTING_BAD', 'K_CLEANUP_FAIL', 'L_PARTIAL_LOAD');
  COMMIT;
  install_model_job;
  IF g_releases != 1 OR g_loads != 1 OR g_created != 4 OR g_freed != 4
     OR g_dropped != 0 OR g_removed != 4 THEN
    raise_application_error(-20000, 'Retry did not reload absent models and retain existing models');
  END IF;
END;`)
      await connection.rollback()
      const retried = await connection.execute<{
        MODEL_NAME: string
        STATUS: string
        ERROR: string | null
      }>(
        `SELECT model_name, status, error FROM ${installs}
         WHERE model_name IN ('B_EMBED_FAIL', 'I_EXISTING_BAD', 'K_CLEANUP_FAIL', 'L_PARTIAL_LOAD')
         ORDER BY model_name`,
      )
      expect(retried.rows).toEqual(
        ['B_EMBED_FAIL', 'I_EXISTING_BAD', 'K_CLEANUP_FAIL', 'L_PARTIAL_LOAD'].map((name) => ({
          MODEL_NAME: name,
          STATUS: 'INSTALLED',
          ERROR: null,
        })),
      )
      await connection.execute(`${routines}
BEGIN
  UPDATE ${installs} SET reindex_after_install = 'Y'
    WHERE model_name IN ('G_MATCH', 'A_LOAD_FAIL');
  COMMIT;
  g_busy := TRUE;
  install_model_job;
  IF g_selected != 0 OR g_releases != 1 THEN
    raise_application_error(-20000, 'Busy reindex did not wait or release the lock');
  END IF;
  g_busy := FALSE;
  install_model_job;
  IF g_selected != 1 OR g_releases != 2 THEN
    raise_application_error(-20000, 'Expected exactly one successful reindex request');
  END IF;
  install_model_job;
  IF g_selected != 1 THEN
    raise_application_error(-20000, 'Completed reindex request was repeated');
  END IF;
END;`)
      const requested = await connection.execute<{
        MODEL_NAME: string
        REINDEX_AFTER_INSTALL: string
      }>(
        `SELECT model_name, reindex_after_install FROM ${installs}
         WHERE model_name IN ('G_MATCH', 'A_LOAD_FAIL') ORDER BY model_name`,
      )
      expect(requested.rows).toEqual([
        { MODEL_NAME: 'A_LOAD_FAIL', REINDEX_AFTER_INSTALL: 'Y' },
        { MODEL_NAME: 'G_MATCH', REINDEX_AFTER_INSTALL: 'N' },
      ])
    })
  },
)
