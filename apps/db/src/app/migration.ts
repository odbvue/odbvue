import { defineMigration, odbEnv } from '@odbvue/odb'
import { appPackage } from './services.js'

const schemaName = odbEnv.schemaUsername

export const migration = defineMigration('00000000000001_app', {
  schema: schemaName,
}).install(appPackage)
