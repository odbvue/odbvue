import { defineMigration, odbEnv, odbOracleText } from '@odbvue/odb'

export const migration = defineMigration('00000000000005_knoba_text_grant', {
  schema: odbEnv.schemaUsername,
}).install(odbOracleText.grantExecute())
