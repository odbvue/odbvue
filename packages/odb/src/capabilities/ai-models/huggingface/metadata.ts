import { cond, odbLiteral, plsqlExpr } from '../../../schema/attribute.js'
import { odbDbmsLob, odbJson, odbOracle } from '../../../oracle/index.js'
import { odbQuery } from '../../../query/index.js'
import { aiModelCatalog } from '../tables.js'
import type { InstallationContext } from './installation.js'

export function validateInstallation(state: InstallationContext) {
  const {
    body,
    modelName,
    repositoryId,
    revision,
    artifactPath,
    vocabularyRepositoryId,
    vocabularyRevision,
    vocabularyArtifactPath,
    vocabularyExpectedSha256,
    artifactSha256,
    resolvedVocabularyRevision,
    vocabularySize,
    vocabularySha256,
    vocabularyIntegrityVerified,
    embeddingDimensions,
    timeoutChanged,
    responseOpen,
    bytes,
    status,
    installed,
    attempts,
    finished,
    expectedArtifactSha256,
  } = state
  body.set(timeoutChanged, false)
  body.set(responseOpen, false)
  body.set(installed, false)
  body.set(bytes, 0)
  body.set(attempts, 0)
  body.set(finished, false)
  body.set(artifactSha256, null)
  body.set(expectedArtifactSha256, null)
  body.set(resolvedVocabularyRevision, null)
  body.set(vocabularySize, null)
  body.set(vocabularySha256, null)
  body.set(vocabularyIntegrityVerified, false)
  body.set(embeddingDimensions, null)
  body.ifThen(
    cond.or([
      cond.isNull(modelName),
      cond.not(cond.regexpLike(modelName, '^[A-Za-z][A-Za-z0-9_$#]{0,122}$', 'c')),
      cond.isNull(repositoryId),
      cond.not(
        cond.regexpLike(
          repositoryId,
          '^[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._-]*$',
          'c',
        ),
      ),
      cond.regexpLike(repositoryId, '(^|/)[.][.](/|$)', 'c'),
      cond.isNull(revision),
      cond.not(cond.regexpLike(revision, '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$', 'c')),
      cond.regexpLike(revision, '[.][.]', 'c'),
      cond.isNull(artifactPath),
      cond.not(cond.regexpLike(artifactPath, '^([A-Za-z0-9_.-]+/)*[A-Za-z0-9_.-]+[.]onnx$', 'i')),
      cond.regexpLike(artifactPath, '(^|/)[.][.](/|$)', 'c'),
      cond.and([
        cond.isNull(vocabularyRepositoryId),
        cond.or([
          cond.isNotNull(vocabularyRevision),
          cond.isNotNull(vocabularyArtifactPath),
          cond.isNotNull(vocabularyExpectedSha256),
        ]),
      ]),
      cond.and([
        cond.isNotNull(vocabularyRepositoryId),
        cond.or([
          cond.not(
            cond.regexpLike(
              vocabularyRepositoryId,
              '^[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._-]*$',
              'c',
            ),
          ),
          cond.regexpLike(vocabularyRepositoryId, '(^|/)[.][.](/|$)', 'c'),
          cond.isNull(vocabularyRevision),
          cond.not(cond.regexpLike(vocabularyRevision, '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$', 'c')),
          cond.regexpLike(vocabularyRevision, '[.][.]', 'c'),
          cond.isNull(vocabularyArtifactPath),
          cond.not(
            cond.regexpLike(
              vocabularyArtifactPath,
              '^([A-Za-z0-9_.-]+/)*[A-Za-z0-9_.-]+[.]txt$',
              'i',
            ),
          ),
          cond.regexpLike(vocabularyArtifactPath, '(^|/)[.][.](/|$)', 'c'),
        ]),
      ]),
      cond.and([
        cond.isNotNull(vocabularyExpectedSha256),
        cond.not(cond.regexpLike(vocabularyExpectedSha256, '^[A-Fa-f0-9]{64}$', 'c')),
      ]),
      cond.and([
        cond.isNotNull(vocabularyRepositoryId),
        cond.or([
          cond.ne(vocabularyRepositoryId, repositoryId),
          cond.ne(vocabularyRevision, revision),
        ]),
        cond.isNull(vocabularyExpectedSha256),
      ]),
    ]),
    (invalid) => invalid.invalid('AI_HUGGINGFACE_REQUEST_INVALID'),
  )
  body.query(
    odbQuery()
      .selectFrom(aiModelCatalog)
      .select(odbOracle.count())
      .into(status)
      .where(cond.eq(aiModelCatalog.modelName, odbOracle.upper(modelName))),
  )
  body.ifThen(cond.gt(status, 0), (exists) => exists.conflict('AI_MODEL_ALREADY_EXISTS'))
}

export function resolveInstallationMetadata(state: InstallationContext) {
  const {
    body,
    huggingFaceMetadata,
    fail,
    repositoryId,
    revision,
    artifactPath,
    vocabularyRepositoryId,
    vocabularyRevision,
    vocabularyArtifactPath,
    metadata,
    resolvedRevision,
    artifactSize,
    resolvedVocabularyRevision,
    vocabularySize,
    document,
    siblings,
    sibling,
    lfs,
    currentUrl,
    status,
    found,
    vocabularyFound,
    expectedArtifactSha256,
    expectedVocabularySha256,
    vocabularyMetadata,
    metadataLink,
  } = state
  body.set(
    currentUrl,
    plsqlExpr.concat(
      'https://huggingface.co/api/models/',
      repositoryId,
      '/revision/',
      revision,
      '?blobs=true',
    ),
  )
  body.call(huggingFaceMetadata.invoke(currentUrl, metadata, metadataLink, status))
  body.ifThen(cond.ne(status, 200), (failed) =>
    fail(failed, 'Hugging Face repository metadata request failed'),
  )
  body.set(document, odbJson.parse(metadata))
  body.call(odbJson.onError(document, odbLiteral(1)))
  body.ifThen(
    cond.or([
      cond.isNull(odbJson.getString(document, odbLiteral('id'))),
      cond.ne(odbJson.getString(document, odbLiteral('id')), repositoryId),
      cond.eq(odbJson.getBoolean(document, odbLiteral('private')), true),
      cond.eq(odbJson.isString(odbJson.get(document, odbLiteral('gated'))), true),
      cond.and([
        cond.eq(odbJson.isBoolean(odbJson.get(document, odbLiteral('gated'))), true),
        cond.eq(odbJson.getBoolean(document, odbLiteral('gated')), true),
      ]),
      cond.eq(odbJson.getBoolean(document, odbLiteral('disabled')), true),
    ]),
    (invalid) => fail(invalid, 'Hugging Face repository is private, gated, disabled, or invalid'),
  )
  body.set(resolvedRevision, odbJson.getString(document, odbLiteral('sha')))
  body.ifThen(
    cond.or([
      cond.isNull(resolvedRevision),
      cond.not(cond.regexpLike(resolvedRevision, '^[0-9a-f]{40}$', 'c')),
      cond.and([
        cond.regexpLike(revision, '^[0-9a-f]{40}$', 'c'),
        cond.ne(revision, resolvedRevision),
      ]),
    ]),
    (invalid) => fail(invalid, 'Hugging Face did not resolve an immutable commit revision'),
  )
  body.set(siblings, odbJson.getArray(document, odbLiteral('siblings')))
  body.set(found, false)
  body.set(vocabularyFound, false)
  body.set(artifactSize, null)
  body.forRange(
    'sibling_index',
    0,
    plsqlExpr.subtract(odbJson.getSize(siblings), 1),
    (position, each) => {
      each.set(sibling, odbJson.asObject(odbJson.get(siblings, position)))
      each.ifThen(
        cond.eq(odbJson.getString(sibling, odbLiteral('rfilename')), artifactPath),
        (artifact) => {
          artifact.set(found, true)
          artifact.ifThen(cond.eq(odbJson.has(sibling, odbLiteral('lfs')), true), (largeFile) => {
            largeFile.set(lfs, odbJson.asObject(odbJson.get(sibling, odbLiteral('lfs'))))
            largeFile.set(expectedArtifactSha256, odbJson.getString(lfs, odbLiteral('sha256')))
            largeFile.ifThen(cond.isNull(expectedArtifactSha256), (invalid) =>
              fail(invalid, 'Hugging Face LFS artifact is missing its SHA-256'),
            )
          })
          artifact.set(artifactSize, odbJson.getNumber(sibling, odbLiteral('size')))
        },
      )
    },
  )
  body.ifThen(
    cond.or([
      cond.eq(found, false),
      cond.and([
        cond.isNotNull(expectedArtifactSha256),
        cond.not(cond.regexpLike(expectedArtifactSha256, '^[0-9a-f]{64}$', 'c')),
      ]),
      cond.isNull(artifactSize),
      cond.lte(artifactSize, 0),
      cond.gt(artifactSize, 1610612736),
    ]),
    (invalid) => fail(invalid, 'Repository lacks a bounded ONNX artifact with valid metadata'),
  )
  body.ifThen(cond.isNotNull(vocabularyRepositoryId), (withVocabulary) => {
    withVocabulary.set(
      currentUrl,
      plsqlExpr.concat(
        'https://huggingface.co/api/models/',
        vocabularyRepositoryId,
        '/revision/',
        vocabularyRevision,
        '?blobs=true',
      ),
    )
    withVocabulary.call(
      huggingFaceMetadata.invoke(currentUrl, vocabularyMetadata, metadataLink, status),
    )
    withVocabulary.ifThen(cond.ne(status, 200), (failed) =>
      fail(failed, 'Hugging Face vocabulary repository metadata request failed'),
    )
    withVocabulary.set(document, odbJson.parse(vocabularyMetadata))
    withVocabulary.call(odbJson.onError(document, odbLiteral(1)))
    withVocabulary.ifThen(
      cond.or([
        cond.isNull(odbJson.getString(document, odbLiteral('id'))),
        cond.ne(odbJson.getString(document, odbLiteral('id')), vocabularyRepositoryId),
        cond.eq(odbJson.getBoolean(document, odbLiteral('private')), true),
        cond.eq(odbJson.isString(odbJson.get(document, odbLiteral('gated'))), true),
        cond.and([
          cond.eq(odbJson.isBoolean(odbJson.get(document, odbLiteral('gated'))), true),
          cond.eq(odbJson.getBoolean(document, odbLiteral('gated')), true),
        ]),
        cond.eq(odbJson.getBoolean(document, odbLiteral('disabled')), true),
      ]),
      (invalid) =>
        fail(invalid, 'Hugging Face vocabulary repository is private, gated, disabled, or invalid'),
    )
    withVocabulary.set(resolvedVocabularyRevision, odbJson.getString(document, odbLiteral('sha')))
    withVocabulary.ifThen(
      cond.or([
        cond.isNull(resolvedVocabularyRevision),
        cond.not(cond.regexpLike(resolvedVocabularyRevision, '^[0-9a-f]{40}$', 'c')),
        cond.and([
          cond.regexpLike(vocabularyRevision, '^[0-9a-f]{40}$', 'c'),
          cond.ne(vocabularyRevision, resolvedVocabularyRevision),
        ]),
        cond.and([
          cond.eq(vocabularyRepositoryId, repositoryId),
          cond.eq(vocabularyRevision, revision),
          cond.ne(resolvedVocabularyRevision, resolvedRevision),
        ]),
      ]),
      (invalid) => fail(invalid, 'Hugging Face did not resolve the vocabulary revision'),
    )
    withVocabulary.set(siblings, odbJson.getArray(document, odbLiteral('siblings')))
    withVocabulary.forRange(
      'vocabulary_sibling_index',
      0,
      plsqlExpr.subtract(odbJson.getSize(siblings), 1),
      (position, each) => {
        each.set(sibling, odbJson.asObject(odbJson.get(siblings, position)))
        each.ifThen(
          cond.eq(odbJson.getString(sibling, odbLiteral('rfilename')), vocabularyArtifactPath),
          (vocabulary) => {
            vocabulary.set(vocabularyFound, true)
            vocabulary.set(vocabularySize, odbJson.getNumber(sibling, odbLiteral('size')))
            vocabulary.ifThen(
              cond.eq(odbJson.has(sibling, odbLiteral('lfs')), true),
              (largeFile) => {
                largeFile.set(lfs, odbJson.asObject(odbJson.get(sibling, odbLiteral('lfs'))))
                largeFile.set(
                  expectedVocabularySha256,
                  odbOracle.lower(odbJson.getString(lfs, odbLiteral('sha256'))),
                )
              },
            )
          },
        )
      },
    )
    withVocabulary.ifThen(cond.eq(odbDbmsLob.isTemporary(vocabularyMetadata), 1), (temporary) =>
      temporary.call(odbDbmsLob.freeTemporary(vocabularyMetadata)),
    )
    withVocabulary.set(vocabularyMetadata, null)
    withVocabulary.ifThen(
      cond.or([
        cond.eq(vocabularyFound, false),
        cond.isNull(vocabularySize),
        cond.lte(vocabularySize, 0),
        cond.gt(vocabularySize, 33554432),
        cond.and([
          cond.isNotNull(expectedVocabularySha256),
          cond.not(cond.regexpLike(expectedVocabularySha256, '^[0-9a-f]{64}$', 'c')),
        ]),
      ]),
      (invalid) => fail(invalid, 'Repository lacks a bounded vocabulary with valid metadata'),
    )
  })
}
