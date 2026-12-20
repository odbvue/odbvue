import { odbBlock } from '../../schema/package.js'
import { odbLiteral, plsqlCall } from '../../schema/attribute.js'
import { qualify } from '../../schema/ddl.js'
import { odbQuery } from '../../query/index.js'
import { odbScheduler } from '../scheduler/index.js'
import { odbHealthPackage } from './package.js'
import { healthChecks, healthProbes } from './tables.js'

export { odbHealthPackage } from './package.js'
export { healthChecks } from './tables.js'

const components = ['database', 'scheduler', 'email', 'storage', 'configuration'] as const
const jobs = components.map((component) => ({
  name: `ODB_HEALTH_${component.toUpperCase()}`,
  seed: odbScheduler.seed({
    name: `ODB_HEALTH_${component.toUpperCase()}`,
    action: `ODB_HEALTH.CHECK_${component.toUpperCase()}`,
    schedule: 'FREQ=MINUTELY;INTERVAL=1',
    description: `Collect ${component} health`,
  }),
}))

/** Health snapshots and independent one-minute collector jobs. Install after the dependencies. */
export const odbHealth = {
  readSummary: odbHealthPackage.summary,
  readComponent: odbHealthPackage.read,
  toSQLUp(options: { schema?: string } = {}): string {
    return [
      healthChecks.toSQLUp(options),
      healthProbes.toSQLUp(options),
      odbHealthPackage.toSQLUp(options),
      ...components.map((component) =>
        odbBlock((body) => {
          const query = odbQuery().insertInto(healthChecks).values({
            component,
            status: 'unknown',
            detail: 'No health check has completed.',
          })
          if (options.schema) query.resolveSchema(options.schema)
          body.query(query)
        }),
      ),
      ...jobs.flatMap(({ name, seed }) => [
        seed.toSQLUp(options),
        odbBlock((body) =>
          body.call(
            plsqlCall(qualify('odb_scheduler.enable_job', options.schema), odbLiteral(name)),
          ),
        ),
      ]),
    ].join('\n')
  },
  toSQLDown(options: { schema?: string } = {}): string {
    return [
      ...jobs.toReversed().map(({ seed }) => seed.toSQLDown(options)),
      odbHealthPackage.toSQLDown(options),
      healthProbes.toSQLDown(options),
      healthChecks.toSQLDown(options),
    ].join('\n')
  },
}
