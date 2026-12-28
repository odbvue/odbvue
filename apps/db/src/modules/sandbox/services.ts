import { odbPackage, type Package } from '@odbvue/odb'
import { registerScheduler } from './scheduler.js'
import { registerAuth } from './auth.js'
import { registerSettings } from './settings.js'
import { registerAudit } from './audit.js'
import { registerStorage } from './storage.js'
import { registerEmails } from './emails.js'
import { registerAcl } from './acl.js'

export const sandboxPackage: Package<Record<never, never>> = odbPackage('pck_sandbox', (pkg) => {
  registerScheduler(pkg)
  registerAuth(pkg)
  registerSettings(pkg)
  registerAudit(pkg)
  registerStorage(pkg)
  registerEmails(pkg)
  registerAcl(pkg)
  return {}
})
