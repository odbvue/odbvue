import { defineMigration, odbAuth, odbEnv, odbLiteral } from '@odbvue/odb'
import { knobaPackage } from '../modules/knoba/services.js'
import { roleUpgrade } from './00000000000005-knoba-search-role.js'

export const migration = defineMigration('00000000000006_knoba_search', {
  schema: odbEnv.schemaUsername,
})
  .install(knobaPackage)
  .upCall(roleUpgrade.move(odbLiteral('knowledge-chat'), odbLiteral('knowledge-search')))
  .downCall(
    odbAuth.role.define(odbLiteral('knowledge-chat'), odbLiteral('Ask and discover knowledge')),
  )
  .downCall(roleUpgrade.copy(odbLiteral('knowledge-search'), odbLiteral('knowledge-chat')))
