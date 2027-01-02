import {
  cond,
  defineService,
  aiModelCatalog,
  odbLiteral,
  odbOracle,
  odbQuery,
  odbSettings,
  odbType,
  type Package,
} from '@odbvue/odb'
import { knbJobs } from '../schema.js'
import type { registerIndexActions } from '../indexing.js'
import { registerModelCatalog, registerHuggingFaceInstall } from './catalog.js'
import { registerModelInstallQueue, registerModelInstallWorker } from './installation.js'
import type { registerModelHelpers } from './metadata.js'

export function registerModelServices(
  pkg: Pick<Package, 'proc'>,
  helpers: ReturnType<typeof registerModelHelpers>,
  indexing: ReturnType<typeof registerIndexActions>,
) {
  const { incompleteModelInstall } = helpers
  const { reindex } = indexing
  const { listModels, searchHuggingFace } = registerModelCatalog(pkg)
  defineService(listModels, {
    auth: { match: 'any', roles: ['knowledge-admin', 'admin'] },
    method: 'GET',
    path: '/models',
    module: 'knoba',
    basePath: '/knoba',
    query: { cursor: listModels.parameters.after, limit: listModels.parameters.limit },
    response: {
      items: listModels.parameters.items,
      activeModel: listModels.parameters.activeModel,
    },
  })

  defineService(searchHuggingFace, {
    auth: { match: 'any', roles: ['knowledge-admin', 'admin'] },
    method: 'GET',
    path: '/models/huggingface',
    module: 'knoba',
    basePath: '/knoba',
    query: {
      search: searchHuggingFace.parameters.search,
      cursor: searchHuggingFace.parameters.after,
      limit: searchHuggingFace.parameters.limit,
    },
    response: {
      items: searchHuggingFace.parameters.items,
      refreshedAt: searchHuggingFace.parameters.refreshedAt,
    },
  })

  const { listModelInstalls, queueModelInstall } = registerModelInstallQueue(pkg)
  defineService(listModelInstalls, {
    auth: { match: 'any', roles: ['knowledge-admin', 'admin'] },
    method: 'GET',
    path: '/models/installs',
    module: 'knoba',
    basePath: '/knoba',
    query: {
      cursor: listModelInstalls.parameters.after,
      limit: listModelInstalls.parameters.limit,
    },
    response: { items: listModelInstalls.parameters.items },
  })

  const installHuggingFace = registerHuggingFaceInstall(pkg, queueModelInstall)
  defineService(installHuggingFace, {
    auth: { match: 'any', roles: ['knowledge-admin', 'admin'] },
    method: 'POST',
    path: '/models/huggingface',
    module: 'knoba',
    basePath: '/knoba',
    body: {
      repository: installHuggingFace.parameters.repository,
      revision: installHuggingFace.parameters.revision,
      path: installHuggingFace.parameters.path,
      reindexAfterInstall: installHuggingFace.parameters.reindexAfterInstall,
    },
  })

  const selectModel = pkg.proc(
    'select_model',
    {
      in: { modelName: odbType.string(128) },
      out: { jobId: odbType.guid() },
    },
    ({ params: { modelName, jobId }, body }) => {
      const { count } = body.variables({ count: odbType.integer() })
      body.call(reindex.invoke(jobId, count))
      body.query(
        odbQuery()
          .selectFrom(aiModelCatalog)
          .select(odbOracle.count())
          .into(count)
          .where(cond.eq(aiModelCatalog.modelName, odbOracle.upper(modelName)))
          .where(cond.eq(aiModelCatalog.algorithm, 'ONNX'))
          .where(
            cond.not(incompleteModelInstall(aiModelCatalog.as('user_mining_models').modelName)),
          ),
      )
      body.ifThen(cond.ne(count, 1), (missing) =>
        missing.raiseApplicationError(-20001, odbLiteral('Installed ONNX model not found')),
      )
      body.query(
        odbQuery()
          .updateTable(knbJobs)
          .set({ modelName: odbOracle.upper(modelName) })
          .where(cond.eq(knbJobs.id, jobId)),
      )
      body.call(
        odbSettings.updateValue(odbLiteral('KNOBA_ACTIVE_MODEL'), odbOracle.upper(modelName)),
      )
    },
  )
  defineService(selectModel, {
    auth: { match: 'any', roles: ['knowledge-admin', 'admin'] },
    method: 'PUT',
    path: '/models/active',
    module: 'knoba',
    basePath: '/knoba',
    body: { modelName: selectModel.parameters.modelName },
    response: { jobId: selectModel.parameters.jobId },
  })

  registerModelInstallWorker(pkg, helpers, selectModel)
}
