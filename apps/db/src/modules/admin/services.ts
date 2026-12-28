import { odbPackage, type Package, type ProcedureDefinition } from '@odbvue/odb'
import { registerSchedulerCollector, registerSchedulerServices } from './scheduler.js'
import { registerEmails } from './emails.js'
import { registerStorage } from './storage.js'
import { registerUsers } from './users.js'
import { registerRoles } from './roles.js'
import { registerSettings } from './settings.js'
import { registerAudit } from './audit.js'
import { registerDashboard } from './dashboard.js'

export type AdminProcedure = Pick<ProcedureDefinition<{}>, 'invoke'>

export const adminPackage: Package<Record<never, never>> = odbPackage('pck_admin', (pkg) => {
  registerSchedulerCollector(pkg)
  registerEmails(pkg)
  registerStorage(pkg)
  const { protectLastAdmin } = registerUsers(pkg)
  registerRoles(pkg, protectLastAdmin)
  registerSettings(pkg)
  registerAudit(pkg)
  registerSchedulerServices(pkg)
  registerDashboard(pkg)
  return {}
})
