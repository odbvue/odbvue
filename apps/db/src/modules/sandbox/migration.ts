import { defineMigration, odbEnv, odbSettings, odbScheduler } from '@odbvue/odb'
import { sandboxPackage } from './services.js'

export const migration = defineMigration('00000000000002_sandbox', {
  schema: odbEnv.schemaUsername,
})
  .install(odbSettings.seed({ id: 'SANDBOX_DEMO', value: 'Demo setting' }))
  .install(sandboxPackage)
  .install(
    odbScheduler.seed({
      name: 'SANDBOX_AUDIT_JOB',
      action: 'PCK_SANDBOX.SCHEDULER_TICK',
      schedule: 'FREQ=MINUTELY;INTERVAL=1',
      description: 'Sandbox audit demonstration',
    }),
  )
