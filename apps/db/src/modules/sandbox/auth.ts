import { cond, defineService, odbAuth, odbHttp, odbType, type Package } from '@odbvue/odb'

const refreshCookie = odbHttp.defineCookie({
  name: '__Host-odb_refresh',
  path: '/',
  httpOnly: true,
  secure: true,
  sameSite: 'Lax',
  maxAge: odbAuth.refreshTokenMaxAge,
})

export function registerAuth(pkg: Pick<Package, 'proc'>) {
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
    module: 'sandbox_auth',
    basePath: '/sandbox/auth',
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
    module: 'sandbox_auth',
    basePath: '/sandbox/auth',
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
    module: 'sandbox_auth',
    basePath: '/sandbox/auth',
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
    module: 'sandbox_auth',
    basePath: '/sandbox/auth',
    summary: 'Revoke an authentication session',
    headers: { Cookie: logout.parameters.cookie, 'Set-Cookie': logout.parameters.setCookie },
  })

  const me = pkg.proc(
    'me',
    {
      in: { subject: odbAuth.types.userId },
      out: {
        userId: odbAuth.types.userId,
        username: odbAuth.types.username,
        displayName: odbAuth.types.displayName,
        roles: odbType.json(),
        permissions: odbType.json(),
      },
    },
    ({ params: { subject, userId, username, displayName, roles, permissions }, body }) => {
      body.set(userId, subject)
      body.call(odbAuth.readUser(userId, username, displayName))
      body.call(odbAuth.readAuthorization(userId, roles, permissions))
    },
  )
  defineService(me, {
    auth: 'authenticated',
    method: 'GET',
    path: '/me',
    module: 'sandbox_auth',
    basePath: '/sandbox/auth',
    summary: 'Return the authenticated user',
    context: { userId: me.parameters.subject },
    response: {
      userId: me.parameters.userId,
      username: me.parameters.username,
      displayName: me.parameters.displayName,
      roles: me.parameters.roles,
      permissions: me.parameters.permissions,
    },
  })
}
