import {
  cond,
  defineMigration,
  odbAIModels,
  aiModels,
  aiHuggingFaceModels,
  aiHuggingFaceState,
  odbAuth,
  odbEnv,
  odbLiteral,
  odbOracle,
  odbOracleText,
  odbQuery,
  odbScheduler,
} from '@odbvue/odb'
import {
  knbModelCatalog,
  knbVocabularyStage,
  knbModelInstalls,
  generalCollectionId,
  collectionPermissionPrefix,
  knbCollections,
  knbDocuments,
  knbDocumentCollections,
  knbChunks,
  knbSearchResults,
  knbJobs,
  knbVectorStorage,
  modelGrants,
} from './schema.js'
import { knbCatalogSetup } from './models.js'
import { knobaPackage } from './services.js'
import { knobaSettings } from './settings.js'

const queuedDocuments = knbDocuments.as('d')
const queuedJobs = knbJobs.as('j')

export const migration = defineMigration('00000000000004_knoba', {
  schema: odbEnv.schemaUsername,
})
  .install(modelGrants)
  .install(odbOracleText.grantExecute())
  .install(aiModels)
  .install(aiHuggingFaceModels)
  .install(aiHuggingFaceState)
  .upQuery(odbQuery().insertInto(aiHuggingFaceState).values({ id: 'catalog' }))
  .install(odbAIModels)
  .install(knbCollections)
  .upQuery(
    odbQuery().insertInto(knbCollections).values({
      id: generalCollectionId,
      collectionName: 'General',
      description: 'Default knowledge collection',
      active: true,
    }),
  )
  .install(knbDocuments)
  .install(knbDocumentCollections)
  .install(knbChunks)
  .install(odbOracleText.worldLexer('KNB_CHUNKS_LEXER'))
  .install(
    odbOracleText.contextIndex(
      'KNB_CHUNKS_TEXT_IDX',
      knbChunks,
      knbChunks.content,
      'KNB_CHUNKS_LEXER',
    ),
  )
  .install(knbJobs)
  .install(knbModelCatalog)
  .install(knbVocabularyStage)
  .install(knbModelInstalls)
  .install(knbCatalogSetup)
  .install(knbVectorStorage)
  .install(knbSearchResults)
  .install(knobaPackage)
  .install(
    odbAuth.role.seed({
      name: 'knowledge-search',
      description: 'Search knowledge',
    }),
  )
  .install(
    odbAuth.role.seed({
      name: 'knowledge-admin',
      description: 'Manage knowledge sources and models',
    }),
  )
  .install(odbAuth.role.seed({ name: 'knowledge-read-all', description: 'Search all knowledge' }))
  .install(
    odbAuth.role.seed({ name: 'knowledge-sources', description: 'Manage knowledge sources' }),
  )
  .install(
    odbAuth.role.seed({
      name: 'knowledge-settings',
      description: 'Manage knowledge models and indexing',
    }),
  )
  .install(knobaSettings())
  .install(
    odbScheduler.seed({
      name: 'KNOBA_INDEXING_JOB',
      action: 'pck_knoba.index_job',
      schedule: 'FREQ=MINUTELY;INTERVAL=1',
      description: 'Process queued Knoba document indexing jobs',
    }),
  )
  .install(
    odbScheduler.seed({
      name: 'KNOBA_MODEL_INSTALL_JOB',
      action: 'pck_knoba.install_model_job',
      schedule: 'FREQ=MINUTELY;INTERVAL=1',
      description: 'Install queued Knoba embedding models',
    }),
  )
  .install(
    odbScheduler.seed({
      name: 'KNOBA_TEXT_SYNC_JOB',
      action: 'pck_knoba.sync_text_index',
      schedule: 'FREQ=MINUTELY;INTERVAL=1',
      description: 'Synchronize committed Knoba text index changes',
    }),
  )
  .upCall(
    odbAuth.permission.grant(
      odbLiteral('knowledge-search'),
      odbLiteral(`${collectionPermissionPrefix}${generalCollectionId}`),
    ),
  )
  .upCall(odbScheduler.captureOutput(odbOracle.null()))
  .upCall(odbScheduler.enable(odbLiteral('KNOBA_INDEXING_JOB')))
  .upCall(odbScheduler.enable(odbLiteral('KNOBA_MODEL_INSTALL_JOB')))
  .upCall(odbScheduler.enable(odbLiteral('KNOBA_TEXT_SYNC_JOB')))
  .upQuery(
    odbQuery()
      .insertInto(knbJobs)
      .fromSelect(
        ['id', 'documentId', 'jobType', 'status', 'progress'],
        odbQuery()
          .selectFrom(queuedDocuments)
          .select([
            odbOracle.lower(odbOracle.rawToHex(odbOracle.sysGuid())),
            queuedDocuments.id,
            odbLiteral('INDEX'),
            odbLiteral('QUEUED'),
            odbLiteral(0),
          ])
          .where(cond.eq(queuedDocuments.status, 'QUEUED'))
          .where(
            cond.not(
              cond.exists(
                odbQuery()
                  .selectFrom(queuedJobs)
                  .resolveSchema(odbEnv.schemaUsername)
                  .select(queuedJobs.id)
                  .where(cond.eq(queuedJobs.documentId, queuedDocuments.id))
                  .where(
                    cond.or([
                      cond.eq(queuedJobs.status, 'QUEUED'),
                      cond.eq(queuedJobs.status, 'RUNNING'),
                    ]),
                  ),
              ),
            ),
          ),
      ),
  )
