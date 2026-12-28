import { odbPackage, type Package, type ProcedureDefinition } from '@odbvue/odb'
import { registerModelHelpers, registerModelServices } from './models.js'
import { registerIndexWorkers, registerIndexActions } from './indexing.js'
import { registerCollections } from './collections.js'
import { registerDocuments } from './documents.js'
import { registerRetrieval } from './retrieval.js'

export type KnobaProcedure = Pick<ProcedureDefinition<{}>, 'invoke'>

export const knobaPackage: Package<Record<never, never>> = odbPackage('pck_knoba', (pkg) => {
  const helpers = registerModelHelpers(pkg)
  const workers = registerIndexWorkers(pkg, helpers)
  registerCollections(pkg)
  registerDocuments(pkg, helpers, workers)
  const indexing = registerIndexActions(pkg)
  registerModelServices(pkg, helpers, indexing)
  registerRetrieval(pkg, helpers)
  return {}
})
