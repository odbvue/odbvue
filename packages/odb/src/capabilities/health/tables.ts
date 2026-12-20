import { odbTable } from '../../schema/table.js'
import { storageS3Endpoints } from '../storage/tables.js'

export const healthChecks = odbTable('odb_health_checks', (table) => ({
  component: table.string(32).primaryKey(),
  status: table.string(16).notNull(),
  lastRun: table.timestamp(),
  detail: table.string(1000).notNull(),
}))
  .check('odb_health_status_ck', "status IN ('healthy', 'warning', 'critical', 'unknown')")
  .check(
    'odb_health_component_ck',
    "component IN ('database', 'scheduler', 'email', 'storage', 'configuration')",
  )

export const healthProbes = odbTable('odb_health_probes', (table) => ({
  id: table.string(16).primaryKey(),
  endpointId: table.guid().notNull(),
  token: table.guid().notNull(),
}))
  .check('odb_health_probe_id_ck', "id = 'storage'")
  .foreignKey(
    'odb_health_probe_endpoint_fk',
    (columns) => [columns.endpointId],
    storageS3Endpoints,
    (columns) => [columns.id],
  )
