import { describe, expect, it } from 'vitest'
import { odbAIModels } from '../../../src/capabilities/ai-models/index.js'

describe('Hugging Face model installation', () => {
  it('bounds repository metadata reads and restores HTTP resources on failure', () => {
    const sql = odbAIModels.toSQLUp()
    const start = sql.indexOf('PROCEDURE huggingface_metadata', sql.indexOf('PACKAGE BODY'))
    const request = sql.slice(start, sql.indexOf('END huggingface_metadata;', start))

    expect(start).toBeGreaterThan(-1)
    expect(request).toContain('UTL_HTTP.SET_FOLLOW_REDIRECT(l_request, 0)')
    expect(request).toContain('l_size > 4194304')
    expect(request).toContain('UTL_HTTP.SET_TRANSFER_TIMEOUT(l_timeout)')
    expect(request).toContain('UTL_HTTP.SET_RESPONSE_ERROR_CHECK(l_error_check)')
    expect(request).toContain('UTL_HTTP.END_RESPONSE(l_response)')
    expect(request).toContain('UTL_HTTP.DESTROY_REQUEST_CONTEXT(l_context)')
    expect(request).toContain('Hugging Face metadata cleanup failed:')
    expect(sql).not.toContain('DBMS_CLOUD.SEND_REQUEST')
  })

  it('resolves each public repository independently and verifies the two pinned downloads', () => {
    const sql = odbAIModels.toSQLUp()
    const start = sql.indexOf('PROCEDURE install_huggingface_from', sql.indexOf('PACKAGE BODY'))
    const procedure = sql.slice(start, sql.indexOf('END install_huggingface_from;', start))

    expect(start).toBeGreaterThan(-1)
    expect(procedure).toContain("p_repository_id || '/revision/' || p_revision")
    expect(procedure).toContain(
      "p_vocabulary_repository_id || '/revision/' || p_vocabulary_revision",
    )
    expect(procedure).toContain("p_resolved_revision || '/' || p_artifact_path")
    expect(procedure).toContain(
      "p_resolved_vocabulary_revision || '/' || p_vocabulary_artifact_path",
    )
    expect(procedure).toContain('p_vocabulary_expected_sha256 IS NULL')
    expect(procedure).toContain('p_resolved_vocabulary_revision != p_resolved_revision')
    expect(procedure).toContain('p_vocabulary_sha256 != LOWER(p_vocabulary_expected_sha256)')
    expect(procedure).toContain('p_vocabulary_integrity_verified := TRUE')
    expect(procedure).toContain('UTL_HTTP.READ_RAW')
    expect(procedure).toContain('DBMS_CRYPTO.HASH')
    expect(procedure).toContain('DBMS_VECTOR.LOAD_ONNX_MODEL')
    expect(sql).toContain('DBMS_VECTOR_CHAIN.UTL_TO_EMBEDDING')
    expect(procedure.toLowerCase()).toContain('embed(')
    expect(procedure).toContain('all-zero embedding')
    expect(procedure).toContain('us[.]aws[.]cdn[.]hf[.]co')
    expect(procedure).toContain('cdn-lfs[.]huggingface[.]co')
    expect(procedure).toContain('DBMS_LOB.FREETEMPORARY')
    expect(procedure).toContain('DBMS_VECTOR.DROP_ONNX_MODEL')
    expect(procedure).toContain('Hugging Face installation and cleanup failed:')
    expect(procedure.indexOf('l_installed := TRUE')).toBeGreaterThan(
      procedure.indexOf('DBMS_VECTOR.LOAD_ONNX_MODEL'),
    )
  })

  it('keeps the original same-repository entry point', () => {
    const sql = odbAIModels.toSQLUp()
    const start = sql.indexOf('PROCEDURE install_huggingface(', sql.indexOf('PACKAGE BODY'))
    const procedure = sql.slice(start, sql.indexOf('END install_huggingface;', start))
    expect(procedure).toContain(
      "install_huggingface_from(p_model_name, p_repository_id, p_revision, p_artifact_path, p_repository_id, p_revision, 'vocab.txt', NULL",
    )
    expect(procedure).toContain("p_vocabulary_path := 'vocab.txt'")
  })

  it('bounds and closes each artifact download independently', () => {
    const sql = odbAIModels.toSQLUp()
    const start = sql.indexOf('PROCEDURE install_huggingface_from', sql.indexOf('PACKAGE BODY'))
    const procedure = sql.slice(start, sql.indexOf('END install_huggingface_from;', start))

    for (const [label, size] of [
      ['artifact', 'p_artifact_size'],
      ['vocabulary', 'p_vocabulary_size'],
    ]) {
      expect(procedure).toContain(`l_bytes > ${size}`)
      expect(procedure).toContain(`Hugging Face ${label} exceeded its declared size`)
      expect(procedure).toContain(`Hugging Face ${label} redirect host is not approved`)
    }
    expect(procedure.match(/UTL_HTTP\.END_RESPONSE\(l_http_response\)/g)).toHaveLength(3)
    expect(procedure).toContain('UTL_HTTP.SET_TRANSFER_TIMEOUT(l_timeout)')
    expect(procedure).toContain('UTL_HTTP.DESTROY_REQUEST_CONTEXT(l_context)')
  })

  it('allows an ONNX artifact without an external vocabulary or LFS checksum', () => {
    const sql = odbAIModels.toSQLUp()
    const start = sql.indexOf('PROCEDURE install_huggingface_from', sql.indexOf('PACKAGE BODY'))
    const procedure = sql.slice(start, sql.indexOf('END install_huggingface_from;', start))

    expect(procedure).toContain('p_vocabulary_repository_id IS NULL')
    expect(procedure).toContain('p_vocabulary_repository_id IS NOT NULL')
    expect(procedure).toContain('l_expected_artifact_sha256 IS NOT NULL')
    expect(procedure).toContain('Hugging Face LFS artifact is missing its SHA-256')
    expect(procedure).toContain('p_artifact_sha256 := LOWER(RAWTOHEX(DBMS_CRYPTO.HASH')
    expect(procedure.indexOf('IF p_vocabulary_repository_id IS NULL THEN')).toBeGreaterThan(
      procedure.indexOf('DBMS_VECTOR.LOAD_ONNX_MODEL'),
    )
    expect(procedure.indexOf('IF p_vocabulary_repository_id IS NULL THEN')).toBeLessThan(
      procedure.indexOf("'/resolve/' || p_resolved_vocabulary_revision"),
    )
  })

  it('discovers pinned collection artifacts without a custom manifest', () => {
    const sql = odbAIModels.toSQLUp()
    const body = sql.slice(sql.indexOf('PACKAGE BODY'))
    expect(body).not.toContain('filter=odbvue-oracle')
    expect(body).not.toContain('/odbvue-model.json')
    expect(body).toContain('/models/models.json')
    expect(body).toContain("'pipeline_tag'")
    expect(body).toContain("'sentence-similarity'")
    expect(body).toContain('query:|passage:|prefix|prompt|instruction')
    expect(body).toContain("'modelPath'")
    expect(body).toContain('1610612736')
    expect(body).toContain('Hugging Face collection changed; restart search')
  })

  it('re-resolves the selected artifact at its immutable revision', () => {
    const sql = odbAIModels.toSQLUp()
    const start = sql.indexOf('PROCEDURE resolve_huggingface(', sql.indexOf('PACKAGE BODY'))
    const procedure = sql.slice(start, sql.indexOf('END resolve_huggingface;', start))
    expect(procedure).toContain('huggingface_collection(p_repository, p_revision')
    expect(procedure).toContain('l_entry_path = p_path')
    expect(procedure).toContain('huggingface_candidate(')
  })

  it('refreshes all discovery pages transactionally and publishes only after completion', () => {
    const sql = odbAIModels.toSQLUp()
    const start = sql.indexOf('PROCEDURE refresh_huggingface(', sql.indexOf('PACKAGE BODY'))
    const refresh = sql.slice(start, sql.indexOf('END refresh_huggingface;', start))
    expect(start).toBeGreaterThan(-1)
    expect(refresh).toContain("FROM odb_ai_hf_state WHERE id = 'catalog' FOR UPDATE")
    expect(refresh).toContain('DELETE FROM odb_ai_hf_models')
    expect(refresh).toContain('search_huggingface(p_repositories, NULL, l_cursor, 25, l_page)')
    expect(refresh).toContain('INSERT INTO odb_ai_hf_models')
    expect(refresh).toContain('Invalid catalog cursor')
    expect(refresh.indexOf('UPDATE odb_ai_hf_state')).toBeGreaterThan(
      refresh.indexOf('INSERT INTO odb_ai_hf_models'),
    )
    expect(refresh).toContain('DBMS_LOB.FREETEMPORARY(l_page)')
    expect(refresh).toContain('ROLLBACK TO ai_huggingface_refresh')
    expect(refresh).toContain('RAISE;')
    expect(refresh).not.toContain('COMMIT;')
  })
})
