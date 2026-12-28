import { defineService, odbHealth, odbQuery, odbType, type Package } from '@odbvue/odb'
import { dashboard } from '../../app/statistics.js'

export function registerDashboard(pkg: Pick<Package, 'proc'>) {
  const health = pkg.proc(
    'read_health',
    { out: { status: odbType.string(16), components: odbType.json() } },
    ({ params, body }) => body.call(odbHealth.readSummary(params.status, params.components)),
  )
  defineService(health, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/health',
    summary: 'Read the latest health status of each component',
    response: { status: health.parameters.status, components: health.parameters.components },
  })

  const healthComponent = pkg.proc(
    'read_health_component',
    {
      in: { component: odbType.string(32) },
      out: {
        status: odbType.string(16),
        lastRun: { ...odbType.string(24), nullable: true },
        detail: odbType.string(1000),
      },
    },
    ({ params, body }) =>
      body.call(
        odbHealth.readComponent(params.component, params.status, params.lastRun, params.detail),
      ),
  )
  defineService(healthComponent, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/health/:component',
    summary: 'Read a component health status and diagnostic',
    uri: { component: healthComponent.parameters.component },
    response: {
      status: healthComponent.parameters.status,
      lastRun: healthComponent.parameters.lastRun,
      detail: healthComponent.parameters.detail,
    },
  })

  const statistics = pkg.proc(
    'read_statistics',
    { out: { items: odbType.resultset() } },
    ({ params: { items }, body }) => {
      body.openFor(
        items,
        odbQuery()
          .selectFrom(dashboard)
          .select([
            dashboard.metric,
            dashboard.period,
            dashboard.bucketStart,
            dashboard.bucketEnd,
            dashboard.total,
            dashboard.coverage,
          ])
          .orderBy(dashboard.metric)
          .orderBy(dashboard.period)
          .orderBy(dashboard.bucketStart),
      )
    },
  )
  defineService(statistics, {
    auth: { roles: ['admin'] },
    module: 'admin',
    basePath: '/admin',
    method: 'GET',
    path: '/statistics',
    summary: 'Read UTC dashboard intervals with coverage and nullable event counts',
    response: { items: statistics.parameters.items },
  })
}
