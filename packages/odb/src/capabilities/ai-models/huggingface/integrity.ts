import { cond } from '../../../schema/attribute.js'
import { odbDbmsCrypto, odbOracle } from '../../../oracle/index.js'
import type { InstallationContext } from './installation.js'

export function verifyModelArtifact(state: InstallationContext) {
  const {
    body,
    fail,
    artifactSize,
    artifactSha256,
    blob,
    bytes,
    finished,
    expectedArtifactSha256,
  } = state
  body.set(
    artifactSha256,
    odbOracle.lower(odbOracle.rawToHex(odbDbmsCrypto.hash(blob, odbDbmsCrypto.HASH_SH256))),
  )
  body.ifThen(
    cond.or([
      cond.eq(finished, false),
      cond.ne(bytes, artifactSize),
      cond.and([
        cond.isNotNull(expectedArtifactSha256),
        cond.ne(artifactSha256, expectedArtifactSha256),
      ]),
    ]),
    (invalid) => fail(invalid, 'Hugging Face artifact size or SHA-256 verification failed'),
  )
}

export function verifyVocabularyArtifact(state: InstallationContext) {
  const {
    body,
    fail,
    vocabularyExpectedSha256,
    vocabularySize,
    vocabularySha256,
    vocabularyIntegrityVerified,
    blob,
    bytes,
    finished,
    expectedVocabularySha256,
  } = state
  body.ifThen(cond.or([cond.eq(finished, false), cond.ne(bytes, vocabularySize)]), (invalid) =>
    fail(invalid, 'Hugging Face vocabulary size verification failed'),
  )
  body.set(
    vocabularySha256,
    odbOracle.lower(odbOracle.rawToHex(odbDbmsCrypto.hash(blob, odbDbmsCrypto.HASH_SH256))),
  )
  body.ifThen(cond.isNotNull(expectedVocabularySha256), (published) => {
    published.ifThen(cond.ne(vocabularySha256, expectedVocabularySha256), (invalid) =>
      fail(invalid, 'Hugging Face vocabulary SHA-256 verification failed'),
    )
    published.set(vocabularyIntegrityVerified, true)
  })
  body.ifThen(cond.isNotNull(vocabularyExpectedSha256), (expected) => {
    expected.ifThen(
      cond.ne(vocabularySha256, odbOracle.lower(vocabularyExpectedSha256)),
      (invalid) => fail(invalid, 'Vocabulary does not match the expected SHA-256'),
    )
    expected.set(vocabularyIntegrityVerified, true)
  })
}
