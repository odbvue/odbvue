import { odbPackage, type Package } from '@odbvue/odb'
import { registerGoogle } from './google.js'
import { registerSessions } from './sessions.js'
import { registerAccount } from './account.js'

export const appPackage: Package<Record<never, never>> = odbPackage('pck_app', (pkg) => {
  registerGoogle(pkg)
  registerSessions(pkg)
  registerAccount(pkg)
  return {}
})
