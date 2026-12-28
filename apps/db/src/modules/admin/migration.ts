import { defineMigration, odbEnv, odbBlock, odbLiteral, odbScheduler, plsqlCall } from '@odbvue/odb'
import { dashboardView, schedulerCollection } from '../../app/statistics.js'
import { adminPackage } from './services.js'

export const migration = defineMigration('00000000000003_admin', {
  schema: odbEnv.schemaUsername,
})
  .install(dashboardView)
  .install(schedulerCollection)
  .install(adminPackage)
  .install(
    odbScheduler.seed({
      name: 'ADMIN_SCHEDULER_FAILURES_JOB',
      action: 'PCK_ADMIN.COLLECT_SCHEDULER_FAILURES',
      schedule: 'FREQ=MINUTELY;INTERVAL=5',
      description: 'Retain observed failed Scheduler runs',
    }),
  )
  .upRaw(`INSERT INTO ${odbEnv.schemaUsername}.app_scheduler_collection (id) VALUES (1);`)
  .upRaw(
    odbBlock((body) =>
      body.call(
        plsqlCall(
          `${odbEnv.schemaUsername}.odb_scheduler.enable_job`,
          odbLiteral('ADMIN_SCHEDULER_FAILURES_JOB'),
        ),
      ),
    ),
  )
