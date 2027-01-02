import { cond, odbLiteral, plsqlExpr } from '../../../schema/attribute.js'
import {
  odbType,
  type PackageImpl,
  type Procedure,
  type ProcedureBody,
  type ProcedureBuildContext,
} from '../../../schema/package.js'
import { odbDbmsLob, odbDbmsVector, odbJson, odbOracle, odbUtlHttp } from '../../../oracle/index.js'
import { validateInstallation, resolveInstallationMetadata } from './metadata.js'
import {
  downloadModelArtifact,
  downloadVocabularyArtifact,
  finishArtifactDownload,
} from './http.js'
import { verifyModelArtifact, verifyVocabularyArtifact } from './integrity.js'

const installationParameters = {
  in: {
    modelName: odbType.string(123),
    repositoryId: odbType.string(255),
    revision: odbType.string(128),
    artifactPath: odbType.string(1000),
    vocabularyRepositoryId: odbType.string(255),
    vocabularyRevision: odbType.string(128),
    vocabularyArtifactPath: odbType.string(1000),
    vocabularyExpectedSha256: odbType.string(64),
  },
  out: {
    metadata: odbType.clob(),
    resolvedRevision: odbType.string(40),
    artifactSize: odbType.number(),
    artifactSha256: odbType.string(64),
    resolvedVocabularyRevision: odbType.string(40),
    vocabularySize: odbType.number(),
    vocabularySha256: odbType.string(64),
    vocabularyIntegrityVerified: odbType.boolean(),
    embeddingDimensions: odbType.integer(),
  },
}

function createInstallationContext(
  body: ProcedureBody,
  params: ProcedureBuildContext<typeof installationParameters>['params'],
  huggingFaceMetadata: Pick<Procedure, 'invoke'>,
  embed: Pick<Procedure, 'invoke'>,
) {
  const variables = body.variables({
    document: odbJson.object,
    siblings: odbJson.array,
    sibling: odbJson.object,
    lfs: odbJson.object,
    request: odbUtlHttp.request,
    httpResponse: odbUtlHttp.response,
    context: odbUtlHttp.context,
    timeout: odbType.integer(),
    timeoutChanged: odbType.boolean(),
    responseOpen: odbType.boolean(),
    currentUrl: odbType.string(4000),
    location: odbType.string(4000),
    blob: odbType.blob(),
    piece: odbType.raw(8192),
    bytes: odbType.number(),
    status: odbType.number(),
    found: odbType.boolean(),
    vocabularyFound: odbType.boolean(),
    installed: odbType.boolean(),
    attempts: odbType.integer(),
    finished: odbType.boolean(),
    embedding: odbType.clob(),
    embeddingValues: odbJson.array,
    embeddingValue: odbJson.element,
    sumSquares: odbType.number(),
    expectedArtifactSha256: odbType.string(64),
    expectedVocabularySha256: odbType.string(64),
    vocabularyMetadata: odbType.clob(),
    metadataLink: odbType.string(4000),
    cleanupFailed: odbType.boolean(),
    originalError: odbType.string(2000),
  })
  const fail = (target: ProcedureBody, message: string) =>
    target.raiseApplicationError(-20001, odbLiteral(message))
  return { body, ...params, ...variables, huggingFaceMetadata, embed, fail }
}

export type InstallationContext = ReturnType<typeof createInstallationContext>

function importModel(state: InstallationContext) {
  const {
    body,
    embed,
    fail,
    modelName,
    vocabularyRepositoryId,
    embeddingDimensions,
    context,
    timeout,
    timeoutChanged,
    blob,
    installed,
    embedding,
    embeddingValues,
    embeddingValue,
    sumSquares,
  } = state
  body.call(odbDbmsVector.loadModel(odbOracle.upper(modelName), blob))
  body.set(installed, true)
  body.call(
    embed.invoke(
      odbOracle.upper(modelName),
      odbLiteral('OdbVue Hugging Face embedding smoke test'),
      embedding,
    ),
  )
  body.ifThen(cond.isNull(embedding), (invalid) =>
    fail(invalid, 'Installed model did not produce an embedding'),
  )
  body.set(embeddingValues, odbJson.parseArray(embedding))
  body.set(embeddingDimensions, plsqlExpr.cast<'PLS_INTEGER'>(odbJson.getSize(embeddingValues)))
  body.ifThen(cond.lte(embeddingDimensions, 0), (invalid) =>
    fail(invalid, 'Installed model returned an empty embedding'),
  )
  body.set(sumSquares, 0)
  body.forRange(
    'embedding_index',
    0,
    plsqlExpr.subtract(embeddingDimensions, 1),
    (position, each) => {
      each.set(embeddingValue, odbJson.get(embeddingValues, position))
      each.ifThen(cond.eq(odbJson.isNumber(embeddingValue), false), (invalid) =>
        fail(invalid, 'Installed model returned a non-numeric embedding'),
      )
      each.set(
        sumSquares,
        plsqlExpr.add(
          sumSquares,
          plsqlExpr.multiply(
            odbJson.getNumber(embeddingValues, position),
            odbJson.getNumber(embeddingValues, position),
          ),
        ),
      )
    },
  )
  body.ifThen(cond.lte(sumSquares, 0), (invalid) =>
    fail(invalid, 'Installed model returned an all-zero embedding'),
  )
  body.ifThen(cond.eq(odbDbmsLob.isTemporary(embedding), 1), (temporary) =>
    temporary.call(odbDbmsLob.freeTemporary(embedding)),
  )
  body.call(odbDbmsLob.freeTemporary(blob))
  body.set(blob, null)
  body.ifThen(cond.isNull(vocabularyRepositoryId), (noVocabulary) => {
    noVocabulary.call(odbUtlHttp.setTransferTimeout(timeout))
    noVocabulary.set(timeoutChanged, false)
    noVocabulary.call(odbUtlHttp.destroyRequestContext(context))
    noVocabulary.set(context, null)
    noVocabulary.return()
  })
}

function cleanupInstallation(state: InstallationContext) {
  const {
    body,
    modelName,
    metadata,
    httpResponse,
    context,
    timeout,
    timeoutChanged,
    responseOpen,
    blob,
    installed,
    embedding,
    vocabularyMetadata,
    cleanupFailed,
    originalError,
  } = state
  body.whenOthers((handler) => {
    handler.set(originalError, odbOracle.substr(odbOracle.sqlerrm(), 1, 1500))
    handler.set(cleanupFailed, false)
    for (const [condition, statement] of [
      [cond.eq(responseOpen, true), odbUtlHttp.endResponse(httpResponse)],
      [cond.isNotNull(context), odbUtlHttp.destroyRequestContext(context)],
      [cond.eq(timeoutChanged, true), odbUtlHttp.setTransferTimeout(timeout)],
      [
        cond.eq(odbDbmsLob.isTemporary(vocabularyMetadata), 1),
        odbDbmsLob.freeTemporary(vocabularyMetadata),
      ],
      [cond.eq(odbDbmsLob.isTemporary(metadata), 1), odbDbmsLob.freeTemporary(metadata)],
      [cond.eq(odbDbmsLob.isTemporary(embedding), 1), odbDbmsLob.freeTemporary(embedding)],
      [cond.eq(odbDbmsLob.isTemporary(blob), 1), odbDbmsLob.freeTemporary(blob)],
      [cond.eq(installed, true), odbDbmsVector.dropModel(odbOracle.upper(modelName))],
    ] as const) {
      handler.ifThen(condition, (then) =>
        then.block((cleanup) => {
          cleanup.call(statement)
          cleanup.whenOthers((failed) => failed.set(cleanupFailed, true))
        }),
      )
    }
    handler.ifThen(cond.eq(cleanupFailed, true), (failed) =>
      failed.raiseApplicationError(
        -20001,
        plsqlExpr.concat('Hugging Face installation and cleanup failed: ', originalError),
      ),
    )
    handler.raise()
  })
}

export function defineHuggingFaceInstallation(
  pkg: PackageImpl,
  huggingFaceMetadata: Pick<Procedure, 'invoke'>,
  embed: Pick<Procedure, 'invoke'>,
) {
  const installHuggingFaceFrom = pkg.proc(
    'install_huggingface_from',
    installationParameters,
    ({ params, body }) => {
      const context = createInstallationContext(body, params, huggingFaceMetadata, embed)
      validateInstallation(context)
      resolveInstallationMetadata(context)
      downloadModelArtifact(context)
      verifyModelArtifact(context)
      importModel(context)
      downloadVocabularyArtifact(context)
      verifyVocabularyArtifact(context)
      finishArtifactDownload(context)
      cleanupInstallation(context)
    },
  )

  const installHuggingFace = pkg.proc(
    'install_huggingface',
    {
      in: {
        modelName: odbType.string(123),
        repositoryId: odbType.string(255),
        revision: odbType.string(128),
        artifactPath: odbType.string(1000),
      },
      out: {
        metadata: odbType.clob(),
        resolvedRevision: odbType.string(40),
        artifactSize: odbType.number(),
        artifactSha256: odbType.string(64),
        vocabularyPath: odbType.string(1000),
        vocabularySize: odbType.number(),
        vocabularySha256: odbType.string(64),
        vocabularyIntegrityVerified: odbType.boolean(),
        embeddingDimensions: odbType.integer(),
      },
    },
    ({ params, body }) => {
      const { resolvedVocabularyRevision } = body.variables({
        resolvedVocabularyRevision: odbType.string(40),
      })
      body.call(
        installHuggingFaceFrom.invoke(
          params.modelName,
          params.repositoryId,
          params.revision,
          params.artifactPath,
          params.repositoryId,
          params.revision,
          odbLiteral('vocab.txt'),
          odbOracle.null(),
          params.metadata,
          params.resolvedRevision,
          params.artifactSize,
          params.artifactSha256,
          resolvedVocabularyRevision,
          params.vocabularySize,
          params.vocabularySha256,
          params.vocabularyIntegrityVerified,
          params.embeddingDimensions,
        ),
      )
      body.set(params.vocabularyPath, odbLiteral('vocab.txt'))
    },
  )

  return { installHuggingFace, installHuggingFaceFrom }
}
