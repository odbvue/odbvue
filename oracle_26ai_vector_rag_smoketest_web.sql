-- Oracle AI Database 26ai: local ONNX / vector retrieval smoke test.
-- Run in SQLcl or SQL*Plus as an ordinary application schema.
-- If DOC_MODEL is absent, downloads a prebuilt Oracle-compatible ONNX model
-- from Oracle Object Storage using DBMS_VECTOR.LOAD_ONNX_MODEL_CLOUD.
-- You must supply a direct .onnx Object Storage URL, not a .zip URL.
-- Requires CREATE MINING MODEL and network access to OCI Object Storage.
-- The model is dropped after the test only if created by this run.
-- It creates and then drops only its own uniquely named table.
-- If a table with that name already exists, it aborts without dropping it.
-- This is retrieval + grounded context assembly, NOT generative LLM inference.

SET SERVEROUTPUT ON SIZE UNLIMITED
SET VERIFY OFF
-- Direct URL of an Oracle-compatible augmented .onnx file in OCI Object Storage.
-- Oracle documents this public bucket path; if its PAR has expired, replace it
-- with a fresh direct .onnx pre-authenticated URL (NOT the .zip download).
DEFINE MODEL_ONNX_URI = "https://adwc4pm.objectstorage.us-ashburn-1.oci.customer-oci.com/p/eLddQappgBJ7jNi6Guz9m9LOtYe2u8LWY19GfgU8flFK4N9YgP4kTlrE9Px3pE12/n/adwc4pm/b/OML-Resources/o/all_MiniLM_L12_v2.onnx"

DECLARE
  c_model CONSTANT VARCHAR2(128) := 'DOC_MODEL';
  c_table CONSTANT VARCHAR2(30) := 'ODBVEC_SMOKE_26AI';
  l_exists NUMBER;
  l_created BOOLEAN := FALSE;
  l_model_created BOOLEAN := FALSE;
  l_model VARCHAR2(128);
  l_docs SYS.ODCIVARCHAR2LIST := SYS.ODCIVARCHAR2LIST(
    'Oracle AI Database supports a VECTOR data type and similarity search. Text embeddings represent semantic meaning. Vector distance ranks documents by similarity.',
    'An employee can request annual leave from the HR portal. The manager approves or rejects the leave request. The leave balance is updated after approval.',
    'A customer may return a purchased product within thirty days. Refunds are issued to the original payment method after the return is inspected.'
  );
  l_doc CLOB;
  l_vec VECTOR;
  l_query VARCHAR2(4000) := 'How does an employee get vacation approved?';
  l_query_vec VECTOR;
  l_cursor SYS_REFCURSOR;
  l_id NUMBER;
  l_title VARCHAR2(100);
  l_text VARCHAR2(4000);
  l_distance NUMBER;
  l_rank NUMBER := 0;
  l_context CLOB := EMPTY_CLOB();
  l_prompt CLOB;
  l_chunks VECTOR_ARRAY_T;
  l_error VARCHAR2(4000);

  PROCEDURE cleanup IS
  BEGIN
    IF l_created THEN
      EXECUTE IMMEDIATE 'DROP TABLE ' || c_table || ' PURGE';
      l_created := FALSE;
      DBMS_OUTPUT.PUT_LINE('CLEANUP: dropped ' || c_table);
    END IF;
    IF l_model_created THEN
      DBMS_VECTOR.DROP_ONNX_MODEL(model_name => c_model);
      l_model_created := FALSE;
      DBMS_OUTPUT.PUT_LINE('CLEANUP: dropped model ' || c_model);
    END IF;
  END;

  FUNCTION embed(p_text VARCHAR2) RETURN VECTOR IS
    v VECTOR;
  BEGIN
    -- Explicit provider=database guarantees in-database ONNX inference;
    -- no network model provider is configured here.
    v := DBMS_VECTOR_CHAIN.UTL_TO_EMBEDDING(
      TO_CLOB(p_text),
      JSON('{"provider":"database","model":"' || l_model || '"}'));
    RETURN v;
  END;
BEGIN
  DBMS_OUTPUT.PUT_LINE('=== Oracle AI Vector Search smoke test ===');
  DBMS_OUTPUT.PUT_LINE('Database: ' || DBMS_DB_VERSION.VERSION || '.' || DBMS_DB_VERSION.RELEASE);

  SELECT COUNT(*) INTO l_exists
  FROM USER_OBJECTS WHERE OBJECT_NAME = c_table;
  IF l_exists > 0 THEN
    RAISE_APPLICATION_ERROR(-20001, 'Refusing to overwrite existing object ' || c_table);
  END IF;

  SELECT COUNT(*) INTO l_exists
  FROM USER_MINING_MODELS
  WHERE MODEL_NAME = UPPER(c_model) AND ALGORITHM = 'ONNX';
  IF l_exists = 0 THEN
    DBMS_OUTPUT.PUT_LINE('Downloading Oracle-compatible ONNX model from OCI Object Storage...');
    -- Oracle-provided pre-authenticated Object Storage URL. No credential needed.
    -- Change the DEFINE variable MODEL_ONNX_URI below if Oracle rotates its PAR.
    DBMS_VECTOR.LOAD_ONNX_MODEL_CLOUD(
      model_name => c_model,
      credential => NULL,
      uri        => '&MODEL_ONNX_URI');
    l_model_created := TRUE;
  END IF;
  l_model := DBMS_ASSERT.SIMPLE_SQL_NAME(UPPER(c_model));
  DBMS_OUTPUT.PUT_LINE('ONNX model found: ' || l_model);

  -- VECTOR column proves native vector storage is available.
  EXECUTE IMMEDIATE 'CREATE TABLE ' || c_table || ' (' ||
    'id NUMBER PRIMARY KEY, title VARCHAR2(100), body CLOB, embedding VECTOR)';
  l_created := TRUE;
  DBMS_OUTPUT.PUT_LINE('VECTOR table created');

  FOR i IN 1 .. 3 LOOP
    l_doc := TO_CLOB(l_docs(i));
    -- Exercise the native document chunking API. These short examples
    -- intentionally produce a single or very small number of chunks.
    l_chunks := DBMS_VECTOR_CHAIN.UTL_TO_CHUNKS(
      l_doc, JSON('{"by":"words","max":200,"overlap":0}'));
    DBMS_OUTPUT.PUT_LINE('Document ' || i || ': chunks=' || l_chunks.COUNT);
    l_vec := embed(DBMS_LOB.SUBSTR(l_doc, 4000, 1));
    EXECUTE IMMEDIATE 'INSERT INTO ' || c_table ||
      ' (id,title,body,embedding) VALUES (:1,:2,:3,:4)'
      USING i, CASE i WHEN 1 THEN 'Oracle vectors'
                      WHEN 2 THEN 'HR leave approval'
                      ELSE 'Customer returns' END,
            l_doc, l_vec;
    DBMS_OUTPUT.PUT_LINE('Document ' || i || ': embedding stored');
  END LOOP;

  l_query_vec := embed(l_query);
  DBMS_OUTPUT.PUT_LINE(CHR(10) || 'QUERY: ' || l_query);
  DBMS_OUTPUT.PUT_LINE('RESULTS (lower cosine distance is better):');

  OPEN l_cursor FOR
    'SELECT id, title, DBMS_LOB.SUBSTR(body, 4000, 1), ' ||
    'VECTOR_DISTANCE(embedding, :q, COSINE) AS distance ' ||
    'FROM ' || c_table || ' ORDER BY distance FETCH FIRST 3 ROWS ONLY'
    USING l_query_vec;
  LOOP
    FETCH l_cursor INTO l_id, l_title, l_text, l_distance;
    EXIT WHEN l_cursor%NOTFOUND;
    l_rank := l_rank + 1;
    DBMS_OUTPUT.PUT_LINE('  #' || l_rank || ' [' || l_id || '] ' || l_title ||
      ' distance=' || TO_CHAR(l_distance, '0.000000'));
    IF l_rank <= 2 THEN
      l_context := l_context || CHR(10) || '[' || l_id || '] ' || l_text;
    END IF;
    IF l_rank = 1 AND l_id <> 2 THEN
      DBMS_OUTPUT.PUT_LINE('WARNING: HR document did not rank first. Check model quality.');
    END IF;
  END LOOP;
  CLOSE l_cursor;

  l_prompt := 'Answer ONLY from the cited passages. Question: ' || l_query ||
              CHR(10) || 'Sources:' || l_context;
  DBMS_OUTPUT.PUT_LINE(CHR(10) || 'GROUNDED RAG PROMPT (no generation performed):');
  DBMS_OUTPUT.PUT_LINE(DBMS_LOB.SUBSTR(l_prompt, 32000, 1));

  cleanup;
  DBMS_OUTPUT.PUT_LINE(CHR(10) || 'PASS: local ONNX inference, chunking, VECTOR storage, cosine retrieval, context assembly, cleanup.');
EXCEPTION
  WHEN OTHERS THEN
    l_error := SQLERRM;
    IF l_cursor%ISOPEN THEN CLOSE l_cursor; END IF;
    BEGIN
      cleanup;
    EXCEPTION WHEN OTHERS THEN
      DBMS_OUTPUT.PUT_LINE('CLEANUP ERROR: ' || SQLERRM || ' (manual check required)');
    END;
    DBMS_OUTPUT.PUT_LINE('FAILED: ' || l_error);
    RAISE;
END;
/
