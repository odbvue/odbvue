import { cond, odbLiteral, plsqlExpr, type PlsqlReference } from '../../schema/attribute.js'
import { odbPackage, odbType, type ProcedureBody } from '../../schema/package.js'
import { odbQuery } from '../../query/index.js'
import {
  odbDbmsCloud,
  odbDbmsCrypto,
  odbDbmsLob,
  odbDbmsVector,
  odbJson,
  odbOracle,
  odbUtlHttp,
  odbUtlRaw,
  odbZip,
} from '../../oracle/index.js'
import { aiModelCatalog, aiModels } from './tables.js'
import { defineHuggingFaceMetadataRequest } from './huggingface-http.js'
import { defineHuggingFaceDiscovery } from './huggingface-discovery.js'

/** Validate an Oracle model name and a credential-free Object Storage artifact URL. */
export function validateModelInstallRequest(
  body: ProcedureBody,
  modelName: PlsqlReference,
  uri: PlsqlReference,
  extension: 'onnx' | 'zip',
) {
  body.ifThen(
    cond.or([
      cond.isNull(modelName),
      cond.not(cond.regexpLike(modelName, '^[A-Za-z][A-Za-z0-9_$#]{0,122}$', 'c')),
    ]),
    (invalid) => invalid.invalid('AI_MODEL_NAME_INVALID', 'modelName'),
  )
  body.ifThen(
    cond.or([
      cond.isNull(uri),
      cond.not(
        cond.regexpLike(
          uri,
          `^https://([a-z0-9-]+[.])*objectstorage[.][a-z0-9-]+[.](oraclecloud[.]com|oci[.]customer-oci[.]com)/[^[:space:]?#]*[.]${extension}$`,
          'i',
        ),
      ),
    ]),
    (invalid) => invalid.invalid('AI_MODEL_URI_INVALID', 'uri'),
  )
}

export const odbAIModels = odbPackage('pck_ai_models', (pkg) => {
  const huggingFaceMetadata = defineHuggingFaceMetadataRequest(pkg)
  const huggingFace = defineHuggingFaceDiscovery(pkg, huggingFaceMetadata)
  const listCatalog = pkg.proc(
    'list_catalog',
    {
      in: { after: odbType.json(), limit: odbType.integer() },
      out: { items: odbType.resultset() },
    },
    ({ params: { after, limit, items }, body }) => {
      body.openFor(
        items,
        odbQuery()
          .selectFrom(aiModelCatalog)
          .select([
            aiModelCatalog.modelName,
            aiModelCatalog.algorithm,
            aiModelCatalog.miningFunction,
          ])
          .where(cond.eq(aiModelCatalog.algorithm, odbLiteral('ONNX')))
          .orderBy(aiModelCatalog.modelName, 'asc')
          .paginate({ cursor: after, limit }),
      )
    },
  )

  pkg.proc(
    'list_registered',
    {
      in: { after: odbType.json(), limit: odbType.integer() },
      out: { items: odbType.resultset() },
    },
    ({ params: { after: _after, limit, items }, body }) => {
      body.openFor(
        items,
        odbQuery()
          .selectFrom(aiModels)
          .select([
            aiModels.id,
            aiModels.modelLabel,
            aiModels.modelName,
            aiModels.sourceUri,
            aiModels.status,
            aiModels.dimensions,
            aiModels.createdAt,
            aiModels.updatedAt,
          ])
          .orderBy(aiModels.modelLabel, 'asc')
          .orderBy(aiModels.id, 'asc')
          .limit(limit),
      )
    },
  )

  pkg.proc(
    'register_model',
    {
      in: {
        name: odbType.string(128),
        modelName: odbType.string(128),
        sourceUri: odbType.string(4000),
      },
      out: { id: odbType.guid() },
    },
    ({ params: { name, modelName, sourceUri, id }, body }) => {
      body.set(id, odbOracle.lower(odbOracle.rawToHex(odbOracle.sysGuid())))
      body.insertInto(aiModels, {
        id,
        modelLabel: name,
        modelName,
        sourceUri,
        status: 'AVAILABLE',
      })
    },
  )

  const install = pkg.proc(
    'install_model',
    { in: { modelName: odbType.string(123), uri: odbType.string(4000) } },
    ({ params: { modelName, uri }, body }) => {
      validateModelInstallRequest(body, modelName, uri, 'onnx')
      body.block((load) => {
        load.call(odbDbmsVector.loadCloudModel(odbOracle.upper(modelName), uri))
        load.whenOthers((failed) =>
          failed.raiseApplicationError(
            -20001,
            odbLiteral(
              'ONNX model installation failed; check the model, database grants and network access',
            ),
          ),
        )
      })
    },
  )

  const installZip = pkg.proc(
    'install_zip',
    {
      in: {
        modelName: odbType.string(123),
        uri: odbType.string(4000),
        entryName: odbType.string(255),
      },
    },
    ({ params: { modelName, uri, entryName }, body }) => {
      const { archive, model, entries } = body.variables({
        archive: odbType.blob(),
        model: odbType.blob(),
        entries: odbZip.entriesType,
      })
      const maxBytes = 1610612736
      validateModelInstallRequest(body, modelName, uri, 'zip')
      body.ifThen(
        cond.or([
          cond.isNull(entryName),
          cond.not(cond.regexpLike(entryName, '^[A-Za-z0-9_.-]+[.]onnx$', 'i')),
        ]),
        (invalid) => invalid.invalid('AI_MODEL_ENTRY_INVALID'),
      )
      body.block((load) => {
        load.set(archive, odbDbmsCloud.getObject(uri, maxBytes))
        load.ifThen(
          cond.or([cond.isNull(archive), cond.gt(odbDbmsLob.getLength(archive), maxBytes)]),
          (invalid) => invalid.invalid('AI_MODEL_ARCHIVE_TOO_LARGE'),
        )
        load.set(entries, odbZip.entries(archive))
        load.ifThen(cond.eq(odbZip.contains(entries, entryName), false), (missing) =>
          missing.invalid('AI_MODEL_ARCHIVE_ENTRY_MISSING'),
        )
        load.ifThen(
          cond.or([
            cond.lte(odbZip.uncompressedLength(entries, entryName), 0),
            cond.gt(odbZip.uncompressedLength(entries, entryName), maxBytes),
          ]),
          (invalid) => invalid.invalid('AI_MODEL_TOO_LARGE'),
        )
        load.set(model, odbZip.file(archive, entries, entryName))
        load.ifThen(
          cond.or([
            cond.isNull(model),
            cond.ne(odbDbmsLob.getLength(model), odbZip.uncompressedLength(entries, entryName)),
          ]),
          (invalid) => invalid.invalid('AI_MODEL_ARCHIVE_INVALID'),
        )
        load.call(odbDbmsVector.loadModel(odbOracle.upper(modelName), model))
        for (const lob of [model, archive]) {
          load.ifThen(cond.eq(odbDbmsLob.isTemporary(lob), 1), (temporary) =>
            temporary.call(odbDbmsLob.freeTemporary(lob)),
          )
        }
        load.whenOthers((failed) =>
          failed.raiseApplicationError(
            -20001,
            odbLiteral(
              'ONNX archive installation failed; check the model, database grants and network access',
            ),
          ),
        )
      })
    },
  )

  const embed = pkg.proc(
    'embed',
    {
      in: { modelName: odbType.string(123), text: odbType.clob() },
      out: { embedding: odbType.clob() },
    },
    ({ params: { modelName, text, embedding }, body }) => {
      body.raw(`SELECT FROM_VECTOR(
        DBMS_VECTOR_CHAIN.UTL_TO_EMBEDDING(
          ${text.toSQL()}, JSON_OBJECT('provider' VALUE 'database', 'model' VALUE ${modelName.toSQL()} RETURNING JSON)
        ) RETURNING CLOB
      ) INTO ${embedding.toSQL()} FROM dual;`)
    },
  )

  const installHuggingFaceFrom = pkg.proc(
    'install_huggingface_from',
    {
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
    },
    ({ params, body }) => {
      const {
        modelName,
        repositoryId,
        revision,
        artifactPath,
        vocabularyRepositoryId,
        vocabularyRevision,
        vocabularyArtifactPath,
        vocabularyExpectedSha256,
        metadata,
        resolvedRevision,
        artifactSize,
        artifactSha256,
        resolvedVocabularyRevision,
        vocabularySize,
        vocabularySha256,
        vocabularyIntegrityVerified,
        embeddingDimensions,
      } = params
      const {
        document,
        siblings,
        sibling,
        lfs,
        request,
        httpResponse,
        context,
        timeout,
        timeoutChanged,
        responseOpen,
        currentUrl,
        location,
        blob,
        piece,
        bytes,
        status,
        found,
        vocabularyFound,
        installed,
        attempts,
        finished,
        embedding,
        embeddingValues,
        embeddingValue,
        sumSquares,
        expectedArtifactSha256,
        expectedVocabularySha256,
        vocabularyMetadata,
        metadataLink,
        cleanupFailed,
        originalError,
      } = body.variables({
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
          cond.not(
            cond.regexpLike(artifactPath, '^([A-Za-z0-9_.-]+/)*[A-Za-z0-9_.-]+[.]onnx$', 'i'),
          ),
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
              cond.not(
                cond.regexpLike(vocabularyRevision, '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$', 'c'),
              ),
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
        (invalid) =>
          fail(invalid, 'Hugging Face repository is private, gated, disabled, or invalid'),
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
              artifact.ifThen(
                cond.eq(odbJson.has(sibling, odbLiteral('lfs')), true),
                (largeFile) => {
                  largeFile.set(lfs, odbJson.asObject(odbJson.get(sibling, odbLiteral('lfs'))))
                  largeFile.set(
                    expectedArtifactSha256,
                    odbJson.getString(lfs, odbLiteral('sha256')),
                  )
                  largeFile.ifThen(cond.isNull(expectedArtifactSha256), (invalid) =>
                    fail(invalid, 'Hugging Face LFS artifact is missing its SHA-256'),
                  )
                },
              )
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
            fail(
              invalid,
              'Hugging Face vocabulary repository is private, gated, disabled, or invalid',
            ),
        )
        withVocabulary.set(
          resolvedVocabularyRevision,
          odbJson.getString(document, odbLiteral('sha')),
        )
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
      body.set(
        currentUrl,
        plsqlExpr.concat(
          'https://huggingface.co/',
          repositoryId,
          '/resolve/',
          resolvedRevision,
          '/',
          artifactPath,
        ),
      )
      body.call(odbDbmsLob.createTemporary(blob, true, odbDbmsLob.CALL))
      body.set(context, odbUtlHttp.createRequestContext(false))
      body.call(odbUtlHttp.getTransferTimeout(timeout))
      body.call(odbUtlHttp.setTransferTimeout(odbLiteral(60)))
      body.set(timeoutChanged, true)
      body.while(cond.and([cond.eq(finished, false), cond.lt(attempts, 6)]), (download) => {
        download.set(attempts, plsqlExpr.add(attempts, 1))
        download.set(
          request,
          odbUtlHttp.beginRequest(currentUrl, odbLiteral('GET'), odbLiteral('HTTP/1.1'), context),
        )
        download.call(odbUtlHttp.setFollowRedirect(request, odbLiteral(0)))
        download.set(httpResponse, odbUtlHttp.getResponse(request))
        download.set(responseOpen, true)
        download.set(status, httpResponse.field('status_code', 'NUMBER'))
        download.ifThen(
          cond.eq(status, 200),
          (ok) => {
            ok.block((read) => {
              read.while(cond.eq(odbLiteral(1), 1), (part) => {
                part.call(odbUtlHttp.readRaw(httpResponse, piece, odbLiteral(8192)))
                part.set(bytes, plsqlExpr.add(bytes, odbUtlRaw.length(piece)))
                part.ifThen(cond.gt(bytes, artifactSize), (tooLarge) =>
                  fail(tooLarge, 'Hugging Face artifact exceeded its declared size'),
                )
                part.call(odbDbmsLob.writeAppend(blob, odbUtlRaw.length(piece), piece))
              })
              read.when(odbUtlHttp.END_OF_BODY, (done) => done.null())
            })
            ok.set(finished, true)
          },
          (redirect) => {
            redirect.ifThen(
              cond.not(
                cond.or([
                  cond.eq(status, 301),
                  cond.eq(status, 302),
                  cond.eq(status, 303),
                  cond.eq(status, 307),
                  cond.eq(status, 308),
                ]),
              ),
              (failed) => fail(failed, 'Hugging Face artifact download failed'),
            )
            redirect.call(
              odbUtlHttp.getHeaderByName(httpResponse, odbLiteral('Location'), location),
            )
            redirect.ifThen(
              cond.regexpLike(location, '^/[^/]', 'c'),
              (relative) =>
                relative.set(currentUrl, plsqlExpr.concat('https://huggingface.co', location)),
              (absolute) => {
                absolute.ifThen(
                  cond.not(
                    cond.regexpLike(
                      location,
                      '^https://(huggingface[.]co|us[.]aws[.]cdn[.]hf[.]co|cdn-lfs[.]huggingface[.]co)/[^[:space:]#]+$',
                      'i',
                    ),
                  ),
                  (invalid) => fail(invalid, 'Hugging Face artifact redirect host is not approved'),
                )
                absolute.set(currentUrl, location)
              },
            )
          },
        )
        download.call(odbUtlHttp.endResponse(httpResponse))
        download.set(responseOpen, false)
      })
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
      body.set(bytes, 0)
      body.set(attempts, 0)
      body.set(finished, false)
      body.set(
        currentUrl,
        plsqlExpr.concat(
          'https://huggingface.co/',
          vocabularyRepositoryId,
          '/resolve/',
          resolvedVocabularyRevision,
          '/',
          vocabularyArtifactPath,
        ),
      )
      body.call(odbDbmsLob.createTemporary(blob, true, odbDbmsLob.CALL))
      body.while(cond.and([cond.eq(finished, false), cond.lt(attempts, 6)]), (download) => {
        download.set(attempts, plsqlExpr.add(attempts, 1))
        download.set(
          request,
          odbUtlHttp.beginRequest(currentUrl, odbLiteral('GET'), odbLiteral('HTTP/1.1'), context),
        )
        download.call(odbUtlHttp.setFollowRedirect(request, odbLiteral(0)))
        download.set(httpResponse, odbUtlHttp.getResponse(request))
        download.set(responseOpen, true)
        download.set(status, httpResponse.field('status_code', 'NUMBER'))
        download.ifThen(
          cond.eq(status, 200),
          (ok) => {
            ok.block((read) => {
              read.while(cond.eq(odbLiteral(1), 1), (part) => {
                part.call(odbUtlHttp.readRaw(httpResponse, piece, odbLiteral(8192)))
                part.set(bytes, plsqlExpr.add(bytes, odbUtlRaw.length(piece)))
                part.ifThen(cond.gt(bytes, vocabularySize), (tooLarge) =>
                  fail(tooLarge, 'Hugging Face vocabulary exceeded its declared size'),
                )
                part.call(odbDbmsLob.writeAppend(blob, odbUtlRaw.length(piece), piece))
              })
              read.when(odbUtlHttp.END_OF_BODY, (done) => done.null())
            })
            ok.set(finished, true)
          },
          (redirect) => {
            redirect.ifThen(
              cond.not(
                cond.or([
                  cond.eq(status, 301),
                  cond.eq(status, 302),
                  cond.eq(status, 303),
                  cond.eq(status, 307),
                  cond.eq(status, 308),
                ]),
              ),
              (failed) => fail(failed, 'Hugging Face vocabulary download failed'),
            )
            redirect.call(
              odbUtlHttp.getHeaderByName(httpResponse, odbLiteral('Location'), location),
            )
            redirect.ifThen(
              cond.regexpLike(location, '^/[^/]', 'c'),
              (relative) =>
                relative.set(currentUrl, plsqlExpr.concat('https://huggingface.co', location)),
              (absolute) => {
                absolute.ifThen(
                  cond.not(
                    cond.regexpLike(
                      location,
                      '^https://(huggingface[.]co|us[.]aws[.]cdn[.]hf[.]co|cdn-lfs[.]huggingface[.]co)/[^[:space:]#]+$',
                      'i',
                    ),
                  ),
                  (invalid) =>
                    fail(invalid, 'Hugging Face vocabulary redirect host is not approved'),
                )
                absolute.set(currentUrl, location)
              },
            )
          },
        )
        download.call(odbUtlHttp.endResponse(httpResponse))
        download.set(responseOpen, false)
      })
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
      body.call(odbDbmsLob.freeTemporary(blob))
      body.set(blob, null)
      body.call(odbUtlHttp.setTransferTimeout(timeout))
      body.set(timeoutChanged, false)
      body.call(odbUtlHttp.destroyRequestContext(context))
      body.set(context, null)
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

  return {
    listCatalog,
    install,
    installZip,
    installHuggingFace,
    installHuggingFaceFrom,
    resolveHuggingFace: huggingFace.resolve,
    searchHuggingFace: huggingFace.search,
    refreshHuggingFace: huggingFace.refresh,
    embed,
  }
})
