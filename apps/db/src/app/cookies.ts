import { odbAuth, odbHttp } from '@odbvue/odb'

export const refreshCookie = odbHttp.defineCookie({
  name: '__Host-odb_refresh',
  path: '/',
  httpOnly: true,
  secure: true,
  sameSite: 'Lax',
  maxAge: odbAuth.refreshTokenMaxAge,
})

export const googleCookie = odbHttp.defineCookie({
  name: '__Host-odb_google',
  path: '/',
  httpOnly: true,
  secure: true,
  sameSite: 'Lax',
  maxAge: 300,
})
