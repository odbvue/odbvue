import { cond, defineService, odbAuth, odbGoogle, odbType, type Package } from '@odbvue/odb'
import { refreshCookie } from './cookies.js'

export function registerSessions(pkg: Pick<Package, 'proc'>) {
  const login = pkg.proc(
    'login',
    {
      in: { username: odbAuth.types.username, password: odbAuth.types.password },
      out: {
        accessToken: odbAuth.types.accessToken,
        setCookie: odbType.string(),
        challenge: odbType.string(64),
        setupSecret: odbType.string(32),
        cacheControl: odbType.string(32),
      },
    },
    ({
      params: { username, password, accessToken, setCookie, challenge, setupSecret, cacheControl },
      body,
    }) => {
      const { refreshToken } = body.variables({ refreshToken: odbAuth.types.refreshToken })
      body.call(
        odbAuth.beginLogin(username, password, accessToken, refreshToken, challenge, setupSecret),
      )
      body.ifThen(cond.isNotNull(refreshToken), (authenticated) =>
        authenticated.set(setCookie, refreshCookie.set(refreshToken)),
      )
      body.set(cacheControl, 'no-store')
    },
  )
  defineService(login, {
    auth: 'anonymous',
    method: 'POST',
    path: '/login',
    module: 'auth',
    basePath: '/auth',
    summary: 'Authenticate using username and password',
    body: { username: login.parameters.username, password: login.parameters.password },
    response: {
      accessToken: login.parameters.accessToken,
      challenge: login.parameters.challenge,
      setupSecret: login.parameters.setupSecret,
    },
    headers: {
      'Set-Cookie': login.parameters.setCookie,
      'Cache-Control': login.parameters.cacheControl,
    },
  })

  const verifyTwoFactor = pkg.proc(
    'verify_two_factor',
    {
      in: { challenge: odbType.string(64), code: odbType.string(128) },
      out: {
        accessToken: odbAuth.types.accessToken,
        setCookie: odbType.string(),
        recoveryCodes: odbType.json(),
        cacheControl: odbType.string(32),
        nextChallenge: odbType.string(64),
        setupSecret: odbType.string(32),
      },
    },
    ({
      params: {
        challenge,
        code,
        accessToken,
        setCookie,
        recoveryCodes,
        cacheControl,
        nextChallenge,
        setupSecret,
      },
      body,
    }) => {
      const { refreshToken } = body.variables({ refreshToken: odbAuth.types.refreshToken })
      body.call(
        odbAuth.twoFactor.verify(
          challenge,
          code,
          accessToken,
          refreshToken,
          recoveryCodes,
          nextChallenge,
          setupSecret,
        ),
      )
      body.ifThen(cond.isNotNull(refreshToken), (authenticated) =>
        authenticated.set(setCookie, refreshCookie.set(refreshToken)),
      )
      body.set(cacheControl, 'no-store')
    },
  )
  defineService(verifyTwoFactor, {
    auth: 'anonymous',
    method: 'POST',
    path: '/two-factor/verify',
    module: 'auth',
    basePath: '/auth',
    summary: 'Complete authenticator enrollment or verify a TOTP or single-use recovery code',
    body: {
      challenge: verifyTwoFactor.parameters.challenge,
      code: verifyTwoFactor.parameters.code,
    },
    response: {
      accessToken: verifyTwoFactor.parameters.accessToken,
      recoveryCodes: verifyTwoFactor.parameters.recoveryCodes,
      challenge: verifyTwoFactor.parameters.nextChallenge,
      setupSecret: verifyTwoFactor.parameters.setupSecret,
    },
    headers: {
      'Set-Cookie': verifyTwoFactor.parameters.setCookie,
      'Cache-Control': verifyTwoFactor.parameters.cacheControl,
    },
  })

  const refresh = pkg.proc(
    'refresh',
    {
      in: { cookie: odbType.string(4000) },
      out: { accessToken: odbAuth.types.accessToken, setCookie: odbType.string() },
    },
    ({ params: { cookie, accessToken, setCookie }, body }) => {
      const { nextRefreshToken } = body.variables({ nextRefreshToken: odbAuth.types.refreshToken })
      body.call(odbAuth.refresh(refreshCookie.read(cookie), accessToken, nextRefreshToken))
      body.set(setCookie, refreshCookie.set(nextRefreshToken))
    },
  )
  defineService(refresh, {
    auth: 'anonymous',
    method: 'POST',
    path: '/refresh',
    module: 'auth',
    basePath: '/auth',
    summary: 'Rotate a refresh token and issue an access token',
    headers: { Cookie: refresh.parameters.cookie, 'Set-Cookie': refresh.parameters.setCookie },
    response: { accessToken: refresh.parameters.accessToken },
  })

  const logout = pkg.proc(
    'logout',
    { in: { cookie: odbType.string(4000) }, out: { setCookie: odbType.string() } },
    ({ params: { cookie, setCookie }, body }) => {
      body.call(odbAuth.logout(refreshCookie.read(cookie)))
      body.set(setCookie, refreshCookie.expire())
    },
  )
  defineService(logout, {
    auth: 'anonymous',
    method: 'POST',
    path: '/logout',
    module: 'auth',
    basePath: '/auth',
    summary: 'Revoke an authentication session',
    headers: { Cookie: logout.parameters.cookie, 'Set-Cookie': logout.parameters.setCookie },
  })

  const getConfig = pkg.proc(
    'get_config',
    {
      out: {
        password: odbType.json(),
        google: odbType.json(),
        ldap: odbType.json(),
        signup: odbType.json(),
        twoFactor: odbType.json(),
        cacheControl: odbType.string(32),
      },
    },
    ({ params: { password, google, ldap, signup, twoFactor, cacheControl }, body }) => {
      body.set(cacheControl, 'no-store')
      body.ifThen(
        cond.eq(odbAuth.enabled('ldap'), true),
        (yes) => yes.set(ldap, 'true'),
        (no) => no.set(ldap, 'false'),
      )
      body.ifThen(
        cond.eq(odbAuth.enabled('password'), true),
        (yes) => yes.set(password, 'true'),
        (no) => no.set(password, 'false'),
      )
      body.ifThen(
        cond.and([
          cond.eq(odbAuth.enabled('signup'), true),
          cond.eq(odbAuth.enabled('password'), true),
        ]),
        (yes) => yes.set(signup, 'true'),
        (no) => no.set(signup, 'false'),
      )
      body.ifThen(
        cond.eq(odbAuth.enabled('twoFactor'), true),
        (yes) => yes.set(twoFactor, 'true'),
        (no) => no.set(twoFactor, 'false'),
      )
      body.ifThen(
        cond.eq(odbGoogle.enabled(), true),
        (yes) => yes.set(google, 'true'),
        (no) => no.set(google, 'false'),
      )
    },
  )
  defineService(getConfig, {
    auth: 'anonymous',
    method: 'GET',
    path: '/config',
    module: 'auth',
    basePath: '/auth',
    summary: 'Return public deployment authentication configuration',
    responseMediaType: 'application/json',
    headers: { 'Cache-Control': getConfig.parameters.cacheControl },
    response: {
      password: getConfig.parameters.password,
      google: getConfig.parameters.google,
      ldap: getConfig.parameters.ldap,
      signup: getConfig.parameters.signup,
      twoFactor: getConfig.parameters.twoFactor,
    },
  })
}
