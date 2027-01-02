import {
  cond,
  odbAIModels,
  aiModelCatalog,
  odbDbmsLock,
  odbDbmsLob,
  odbDbmsOutput,
  odbDbmsVector,
  odbJson,
  odbLiteral,
  odbOracle,
  odbQuery,
  odbType,
  plsqlExpr,
  type Package,
  type ProcedureDefinition,
} from '@odbvue/odb'
import { knbModelCatalog, knbModelInstalls } from '../schema.js'
import type { KnobaProcedure } from '../services.js'
import type { registerModelHelpers } from './metadata.js'
import { knbCatalogSetup } from './vocabulary.js'

export function registerModelInstallQueue(pkg: Pick<Package, 'proc'>): {
  listModelInstalls: ProcedureDefinition<{
    in: { after: ReturnType<typeof odbType.json>; limit: ReturnType<typeof odbType.integer> }
    out: { items: ReturnType<typeof odbType.resultset> }
  }>
  queueModelInstall: KnobaProcedure
} {
  const listModelInstalls = pkg.proc(
    'list_model_installs',
    {
      in: { after: odbType.json(), limit: odbType.integer() },
      out: { items: odbType.resultset() },
    },
    ({ params: { after, limit, items }, body }) => {
      body.openFor(
        items,
        odbQuery()
          .selectFrom(knbModelInstalls)
          .select([
            knbModelInstalls.modelName,
            knbModelInstalls.status,
            knbModelInstalls.error,
            knbModelInstalls.updatedAt,
          ])
          .orderBy(knbModelInstalls.modelName)
          .paginate({ cursor: after, limit }),
      )
    },
  )
  const queueModelInstall = pkg.proc(
    'queue_model_install',
    { in: { catalogId: odbType.string(64), reindexAfterInstall: odbType.boolean() } },
    ({ params: { catalogId, reindexAfterInstall }, body }) => {
      const { name, reindexRequested, existingStatus, count } = body.variables({
        name: odbType.string(123),
        reindexRequested: odbType.string(1),
        existingStatus: odbType.string(16),
        count: odbType.integer(),
      })
      body.set(reindexRequested, odbLiteral('N'))
      body.ifThen(cond.eq(reindexAfterInstall, true), (requested) =>
        requested.set(reindexRequested, odbLiteral('Y')),
      )
      body.block((find) => {
        find.query(
          odbQuery()
            .selectFrom(knbModelCatalog)
            .select(knbModelCatalog.modelName)
            .into(name)
            .where(cond.eq(knbModelCatalog.id, catalogId))
            .where(cond.eq(knbModelCatalog.sourceKind, 'HUGGINGFACE'))
            .forUpdate(),
        )
        find.when('NO_DATA_FOUND', (missing) => missing.notFound('KNOBA_MODEL_UNAVAILABLE'))
      })
      body.block((queue) => {
        queue.block((existing) => {
          existing.query(
            odbQuery()
              .selectFrom(knbModelInstalls)
              .select(knbModelInstalls.status)
              .into(existingStatus)
              .where(cond.eq(knbModelInstalls.modelName, name))
              .forUpdate(),
          )
          existing.when('NO_DATA_FOUND', (missing) => missing.set(existingStatus, null))
        })
        queue.ifThen(
          cond.or([cond.eq(existingStatus, 'QUEUED'), cond.eq(existingStatus, 'RUNNING')]),
          (busy) => busy.conflict('KNOBA_MODEL_INSTALL_ACTIVE'),
        )
        queue.query(
          odbQuery()
            .selectFrom(aiModelCatalog)
            .select(odbOracle.count())
            .into(count)
            .where(cond.eq(aiModelCatalog.modelName, name)),
        )
        queue.ifThen(cond.gt(count, 0), (exists) => {
          exists.query(
            odbQuery()
              .selectFrom(aiModelCatalog)
              .select(odbOracle.count())
              .into(count)
              .where(cond.eq(aiModelCatalog.modelName, name))
              .where(cond.eq(aiModelCatalog.algorithm, 'ONNX')),
          )
          exists.ifThen(
            cond.or([
              cond.isNull(existingStatus),
              cond.ne(existingStatus, 'FAILED'),
              cond.eq(count, 0),
            ]),
            (conflict) => conflict.conflict('KNOBA_MODEL_ALREADY_INSTALLED'),
          )
        })
        queue.ifThen(
          cond.isNull(existingStatus),
          (first) =>
            first.insertInto(knbModelInstalls, {
              modelName: name,
              reindexAfterInstall: reindexRequested,
              status: 'QUEUED',
            }),
          (retry) =>
            retry.query(
              odbQuery()
                .updateTable(knbModelInstalls)
                .set({
                  reindexAfterInstall: reindexRequested,
                  status: 'QUEUED',
                  error: null,
                  updatedAt: odbOracle.utcNow(),
                })
                .where(cond.eq(knbModelInstalls.modelName, name)),
            ),
        )
        queue.when('DUP_VAL_ON_INDEX', (busy) => busy.conflict('KNOBA_MODEL_INSTALL_ACTIVE'))
      })
    },
  )
  return { listModelInstalls, queueModelInstall }
}

export function registerModelInstallWorker(
  pkg: Pick<Package, 'proc'>,
  helpers: ReturnType<typeof registerModelHelpers>,
  selectModel: KnobaProcedure,
) {
  const { modelInputLimit, modelPrefixes, validateEmbedding } = helpers
  pkg.proc('install_model_job', {}, ({ body }) => {
    const {
      handle,
      lockResult,
      lockHeld,
      embedding,
      embeddingArray,
      actualDimensions,
      error,
      output,
      failureCount,
      count,
      createdModel,
      jobId,
      sourceMetadata,
      sourceDocument,
      huggingFaceMetadata,
      resolvedRevision,
      artifactSize,
      artifactSha256,
      vocabularyRevision,
      vocabularySize,
      vocabularySha256,
      vocabularyVerified,
      huggingFaceDimensions,
      maxInputBytes,
      passagePrefix,
      queryPrefix,
      probeDimensions,
      probeValue,
      probeSum,
    } = body.variables({
      handle: odbType.string(128),
      lockResult: odbType.number(),
      lockHeld: odbType.boolean(),
      embedding: odbType.clob(),
      embeddingArray: odbJson.array,
      actualDimensions: odbType.number(),
      error: odbType.string(2000),
      output: odbType.string(4000),
      failureCount: odbType.integer(),
      count: odbType.integer(),
      createdModel: odbType.boolean(),
      jobId: odbType.guid(),
      sourceMetadata: odbJson.object,
      sourceDocument: odbJson.object,
      huggingFaceMetadata: odbType.clob(),
      resolvedRevision: odbType.string(40),
      artifactSize: odbType.number(),
      artifactSha256: odbType.string(64),
      vocabularyRevision: odbType.string(40),
      vocabularySize: odbType.number(),
      vocabularySha256: odbType.string(64),
      vocabularyVerified: odbType.boolean(),
      huggingFaceDimensions: odbType.integer(),
      maxInputBytes: odbType.number(),
      passagePrefix: odbType.string(64),
      queryPrefix: odbType.string(64),
      probeDimensions: odbType.number(),
      probeValue: odbJson.element,
      probeSum: odbType.number(),
    })
    body.set(lockHeld, false)
    body.set(failureCount, 0)
    body.set(output, null)
    body.call(
      odbDbmsLock.allocate(
        plsqlExpr.concat(
          'KNOBA_MODEL_INSTALL_',
          odbOracle.sysContext(odbLiteral('USERENV'), odbLiteral('CURRENT_SCHEMA')),
        ),
        handle,
      ),
    )
    body.set(lockResult, odbDbmsLock.request(handle))
    body.ifThen(cond.eq(lockResult, 1), (busy) => busy.return())
    body.ifThen(cond.ne(lockResult, 0), (failed) =>
      failed.raiseApplicationError(
        -20001,
        odbLiteral('Unable to acquire the model installation lock'),
      ),
    )
    body.set(lockHeld, true)
    body.query(
      odbQuery()
        .updateTable(knbModelInstalls)
        .set({ status: 'QUEUED', updatedAt: odbOracle.utcNow() })
        .where(cond.eq(knbModelInstalls.status, 'RUNNING')),
    )
    body.commit()
    const pending = knbModelInstalls.as('pending')
    const catalog = knbModelCatalog.as('catalog')
    body.forQuery(
      'installation',
      odbQuery()
        .selectFrom(pending)
        .leftJoin(catalog, cond.eq(catalog.modelName, pending.modelName))
        .select([
          pending.modelName,
          catalog.id,
          catalog.dimensions,
          catalog.sourceKind,
          catalog.sourceMetadata,
        ])
        .where(cond.eq(pending.status, 'QUEUED'))
        .orderBy(pending.createdAt)
        .orderBy(pending.modelName),
      (installation, loop) => {
        const name = installation.column('model_name')
        const expectedDimensions = installation.column('dimensions')
        const installationError = odbLiteral(
          'Installation failed. Check the model, database grants and network access.',
        )
        loop.set(embedding, null)
        loop.set(embeddingArray, null)
        loop.set(actualDimensions, null)
        loop.set(huggingFaceMetadata, null)
        loop.set(createdModel, false)
        loop.set(error, installationError)
        loop.query(
          odbQuery()
            .updateTable(knbModelInstalls)
            .set({ status: 'RUNNING', error: null, updatedAt: odbOracle.utcNow() })
            .where(cond.eq(knbModelInstalls.modelName, name)),
        )
        loop.commit()
        loop.block((work) => {
          work.query(
            odbQuery()
              .selectFrom(aiModelCatalog)
              .select(odbOracle.count())
              .into(count)
              .where(cond.eq(aiModelCatalog.modelName, name))
              .where(cond.eq(aiModelCatalog.algorithm, 'ONNX')),
          )
          work.ifThen(cond.eq(count, 0), (load) => {
            load.ifThen(
              cond.eq(installation.column('source_kind'), 'HUGGINGFACE'),
              (huggingFace) => {
                huggingFace.set(
                  sourceMetadata,
                  odbJson.parse(installation.column('source_metadata')),
                )
                huggingFace.set(
                  sourceDocument,
                  odbJson.asObject(odbJson.get(sourceMetadata, odbLiteral('manifest'))),
                )
                const str = (key: string) => odbJson.getString(sourceDocument, odbLiteral(key))
                huggingFace.call(
                  odbAIModels.installHuggingFaceFrom(
                    name,
                    str('modelRepository'),
                    str('modelRevision'),
                    str('modelPath'),
                    str('vocabularyRepository'),
                    str('vocabularyRevision'),
                    str('vocabularyPath'),
                    str('vocabularySha256'),
                    huggingFaceMetadata,
                    resolvedRevision,
                    artifactSize,
                    artifactSha256,
                    vocabularyRevision,
                    vocabularySize,
                    vocabularySha256,
                    vocabularyVerified,
                    huggingFaceDimensions,
                  ),
                )
                huggingFace.set(createdModel, true)
                huggingFace.ifThen(
                  cond.or([
                    cond.ne(resolvedRevision, str('modelRevision')),
                    cond.and([
                      cond.isNotNull(str('modelSha256')),
                      cond.ne(artifactSha256, str('modelSha256')),
                    ]),
                    cond.ne(
                      artifactSize,
                      odbJson.getNumber(sourceDocument, odbLiteral('modelSizeBytes')),
                    ),
                    cond.and([
                      cond.isNotNull(str('vocabularyRepository')),
                      cond.or([
                        cond.ne(vocabularyRevision, str('vocabularyRevision')),
                        cond.ne(vocabularySha256, str('vocabularySha256')),
                        cond.ne(vocabularyVerified, true),
                      ]),
                    ]),
                    cond.and([
                      cond.isNotNull(expectedDimensions),
                      cond.ne(huggingFaceDimensions, expectedDimensions),
                    ]),
                  ]),
                  (invalid) => {
                    invalid.set(
                      error,
                      odbLiteral('Installed model does not match its source metadata.'),
                    )
                    invalid.raiseApplicationError(-20001, error)
                  },
                )
                huggingFace.ifThen(
                  cond.eq(odbDbmsLob.isTemporary(huggingFaceMetadata), 1),
                  (temporaryLob) =>
                    temporaryLob.call(odbDbmsLob.freeTemporary(huggingFaceMetadata)),
                )
                huggingFace.set(huggingFaceMetadata, null)
                huggingFace.call(
                  odbJson.put(sourceDocument, odbLiteral('modelSha256'), artifactSha256),
                )
                huggingFace.call(
                  odbJson.put(sourceMetadata, odbLiteral('manifest'), sourceDocument),
                )
                huggingFace.set(huggingFaceMetadata, odbJson.toClob(sourceMetadata))
                huggingFace.query(
                  odbQuery()
                    .updateTable(knbModelCatalog)
                    .set({ sourceMetadata: huggingFaceMetadata })
                    .where(cond.eq(knbModelCatalog.id, installation.column('id'))),
                )
                huggingFace.call(odbDbmsLob.freeTemporary(huggingFaceMetadata))
                huggingFace.set(huggingFaceMetadata, null)
              },
              (invalid) =>
                invalid.raiseApplicationError(-20001, odbLiteral('Unsupported model source')),
            )
          })
          work.ifThen(
            cond.and([
              cond.gt(count, 0),
              cond.eq(installation.column('source_kind'), 'HUGGINGFACE'),
            ]),
            (retained) => {
              retained.set(
                error,
                odbLiteral(
                  'Cannot verify an existing Hugging Face model; remove it before retrying.',
                ),
              )
              retained.raiseApplicationError(-20001, error)
            },
          )
          work.set(error, odbLiteral('Installed model could not generate a test embedding.'))
          work.call(odbAIModels.embed(name, odbLiteral('model installation test'), embedding))
          work.ifThen(cond.isNull(embedding), (invalid) => {
            invalid.set(error, odbLiteral('Installed model returned no embedding.'))
            invalid.raiseApplicationError(-20001, error)
          })
          work.set(error, odbLiteral('Installed model returned a malformed embedding.'))
          work.set(embeddingArray, odbJson.parseArray(embedding))
          work.set(actualDimensions, odbJson.getSize(embeddingArray))
          work.ifThen(cond.lte(actualDimensions, 0), (invalid) => {
            invalid.set(error, odbLiteral('Installed model returned an empty embedding.'))
            invalid.raiseApplicationError(-20001, error)
          })
          work.ifThen(
            cond.and([
              cond.isNotNull(expectedDimensions),
              cond.ne(actualDimensions, expectedDimensions),
            ]),
            (invalid) => {
              invalid.set(
                error,
                plsqlExpr.concat(
                  'Embedding dimensions mismatch. Expected ',
                  odbOracle.toChar(expectedDimensions),
                  '; received ',
                  odbOracle.toChar(actualDimensions),
                  '.',
                ),
              )
              invalid.raiseApplicationError(-20001, error)
            },
          )
          work.ifThen(cond.eq(installation.column('source_kind'), 'HUGGINGFACE'), (probe) => {
            probe.call(modelInputLimit.invoke(name, maxInputBytes))
            probe.call(modelPrefixes.invoke(name, passagePrefix, queryPrefix))
            for (const [prefix, sample] of [
              [passagePrefix, 'sample '],
              [queryPrefix, '0123456789'],
            ] as const) {
              probe.ifThen(
                cond.gte(odbOracle.nvl(odbOracle.lengthb(prefix), odbLiteral(0)), maxInputBytes),
                (invalid) =>
                  invalid.raiseApplicationError(
                    -20001,
                    odbLiteral('Model prefix exceeds the input limit'),
                  ),
              )
              probe.ifThen(cond.eq(odbDbmsLob.isTemporary(embedding), 1), (temporaryLob) =>
                temporaryLob.call(odbDbmsLob.freeTemporary(embedding)),
              )
              probe.set(embedding, null)
              probe.set(error, odbLiteral('Installed model failed an input-limit embedding probe.'))
              probe.call(
                odbAIModels.embed(
                  name,
                  plsqlExpr.concat(
                    prefix,
                    odbOracle.rpad(
                      odbLiteral(sample),
                      plsqlExpr.subtract(
                        maxInputBytes,
                        odbOracle.nvl(odbOracle.lengthb(prefix), odbLiteral(0)),
                      ),
                      odbLiteral(sample),
                    ),
                  ),
                  embedding,
                ),
              )
              probe.call(
                validateEmbedding.invoke(name, embedding, actualDimensions, probeDimensions),
              )
              probe.set(embeddingArray, odbJson.parseArray(embedding))
              probe.set(probeSum, 0)
              probe.forRange(
                'probe_index',
                0,
                plsqlExpr.subtract(probeDimensions, 1),
                (i, element) => {
                  element.set(probeValue, odbJson.get(embeddingArray, i))
                  element.ifThen(cond.ne(odbJson.isNumber(probeValue), true), (invalid) =>
                    invalid.raiseApplicationError(
                      -20001,
                      odbLiteral('Model returned a non-numeric embedding'),
                    ),
                  )
                  element.set(
                    probeSum,
                    plsqlExpr.add(
                      probeSum,
                      plsqlExpr.multiply(
                        odbJson.getNumber(embeddingArray, i),
                        odbJson.getNumber(embeddingArray, i),
                      ),
                    ),
                  )
                },
              )
              probe.ifThen(cond.lte(probeSum, 0), (invalid) =>
                invalid.raiseApplicationError(
                  -20001,
                  odbLiteral('Model returned an all-zero embedding'),
                ),
              )
            }
            probe.query(
              odbQuery()
                .updateTable(knbModelCatalog)
                .set({ dimensions: actualDimensions })
                .where(cond.eq(knbModelCatalog.id, installation.column('id'))),
            )
          })
          work.ifThen(cond.isNotNull(installation.column('id')), (catalogModel) => {
            catalogModel.set(
              error,
              odbLiteral(
                'Tokenizer installation failed. Check its URL, checksum and network access.',
              ),
            )
            catalogModel.call(knbCatalogSetup.installVocabulary(installation.column('id')))
          })
          work.set(error, installationError)
          work.ifThen(cond.eq(odbDbmsLob.isTemporary(embedding), 1), (temporaryLob) =>
            temporaryLob.call(odbDbmsLob.freeTemporary(embedding)),
          )
          work.set(embedding, null)
          work.query(
            odbQuery()
              .updateTable(knbModelInstalls)
              .set({
                status: 'INSTALLED',
                dimensions: actualDimensions,
                error: null,
                updatedAt: odbOracle.utcNow(),
              })
              .where(cond.eq(knbModelInstalls.modelName, name)),
          )
          work.commit()
          work.whenOthers((failed) => {
            failed.rollback()
            failed.ifThen(cond.eq(odbDbmsLob.isTemporary(embedding), 1), (temporaryLob) =>
              temporaryLob.call(odbDbmsLob.freeTemporary(embedding)),
            )
            failed.ifThen(cond.eq(odbDbmsLob.isTemporary(huggingFaceMetadata), 1), (temporaryLob) =>
              temporaryLob.call(odbDbmsLob.freeTemporary(huggingFaceMetadata)),
            )
            failed.set(huggingFaceMetadata, null)
            failed.set(embedding, null)
            failed.ifThen(cond.eq(createdModel, true), (owned) =>
              owned.block((cleanup) => {
                cleanup.query(
                  odbQuery()
                    .selectFrom(aiModelCatalog)
                    .select(odbOracle.count())
                    .into(count)
                    .where(cond.eq(aiModelCatalog.modelName, name))
                    .where(cond.eq(aiModelCatalog.algorithm, 'ONNX')),
                )
                cleanup.ifThen(cond.gt(count, 0), (present) =>
                  present.call(odbDbmsVector.dropModel(name)),
                )
                cleanup.whenOthers((removeFailed) =>
                  removeFailed.set(
                    error,
                    odbOracle.substr(
                      plsqlExpr.concat(
                        error,
                        ' Database model cleanup failed; retry will revalidate the retained model.',
                      ),
                      1,
                      2000,
                    ),
                  ),
                )
              }),
            )
            failed.query(
              odbQuery()
                .updateTable(knbModelInstalls)
                .set({
                  status: 'FAILED',
                  error,
                  updatedAt: odbOracle.utcNow(),
                })
                .where(cond.eq(knbModelInstalls.modelName, name)),
            )
            failed.commit()
            failed.set(failureCount, plsqlExpr.add(failureCount, 1))
            failed.set(
              output,
              odbOracle.substrb(
                plsqlExpr.concat(output, name, ': ', error, odbOracle.chr(10)),
                -4000,
              ),
            )
          })
        })
      },
    )
    const ready = knbModelInstalls.as('ready')
    body.forQuery(
      'requested',
      odbQuery()
        .selectFrom(ready)
        .select([ready.modelName])
        .where(cond.eq(ready.status, 'INSTALLED'))
        .where(cond.eq(ready.reindexAfterInstall, 'Y'))
        .orderBy(ready.createdAt)
        .orderBy(ready.modelName),
      (requested, loop) => {
        const name = requested.column('model_name')
        loop.block((request) => {
          request.call(selectModel.invoke(name, jobId))
          request.query(
            odbQuery()
              .updateTable(knbModelInstalls)
              .set({ reindexAfterInstall: 'N', error: null, updatedAt: odbOracle.utcNow() })
              .where(cond.eq(knbModelInstalls.modelName, name)),
          )
          request.commit()
          request.whenOthers((failed) => {
            failed.rollback()
            failed.ifThen(
              cond.or([
                cond.gt(
                  odbOracle.instr(
                    odbOracle.sqlerrm(),
                    odbLiteral('ODB_ERROR|CONFLICT|KNOBA_INDEXING_BUSY'),
                  ),
                  0,
                ),
                cond.gt(
                  odbOracle.instr(
                    odbOracle.sqlerrm(),
                    odbLiteral('ODB_ERROR|CONFLICT|KNOBA_REINDEX_ACTIVE'),
                  ),
                  0,
                ),
              ]),
              (busy) => busy.set(jobId, null),
              (unexpected) => {
                unexpected.query(
                  odbQuery()
                    .updateTable(knbModelInstalls)
                    .set({
                      reindexAfterInstall: 'N',
                      error: 'Automatic reindex could not be started. Use Reindex to try again.',
                      updatedAt: odbOracle.utcNow(),
                    })
                    .where(cond.eq(knbModelInstalls.modelName, name)),
                )
                unexpected.commit()
                unexpected.raise()
              },
            )
          })
        })
      },
    )
    body.set(lockResult, odbDbmsLock.release(handle))
    body.ifThen(cond.ne(lockResult, 0), (failed) =>
      failed.raiseApplicationError(
        -20001,
        odbLiteral('Unable to release the model installation lock'),
      ),
    )
    body.set(lockHeld, false)
    body.ifThen(cond.gt(failureCount, 0), (failed) => {
      failed.call(odbDbmsOutput.putLine(output))
      failed.raiseApplicationError(
        -20001,
        plsqlExpr.concat(
          odbOracle.toChar(failureCount),
          ' model installation(s) failed. See installation statuses and job output.',
        ),
      )
    })
    body.whenOthers((failed) => {
      failed.rollback()
      failed.ifThen(cond.eq(lockHeld, true), (locked) => {
        locked.set(lockResult, odbDbmsLock.release(handle))
        locked.ifThen(cond.ne(lockResult, 0), (releaseFailed) =>
          releaseFailed.call(
            odbDbmsOutput.putLine(odbLiteral('Unable to release the model installation lock')),
          ),
        )
      })
      failed.raise()
    })
  })
}
