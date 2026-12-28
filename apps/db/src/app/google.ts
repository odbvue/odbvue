import {
  cond,
  defineService,
  odbAuth,
  odbGoogle,
  odbSettings,
  odbLiteral,
  odbOracle,
  odbType,
  plsqlExpr,
  type Package,
  PlsqlExpression,
} from '@odbvue/odb'
import { googleCookie, refreshCookie } from './cookies.js'

export function registerGoogle(pkg: Pick<Package, 'proc'>) {
  const googleStart = pkg.proc(
    'google_start',
    {
      in: {
        redirect: odbType.string(2048),
        origin: odbType.string(2000),
        fetchSite: odbType.string(32),
      },
      out: {
        authorizationUrl: odbType.string(4000),
        setCookie: odbType.string(4000),
        cacheControl: odbType.string(32),
      },
    },
    ({
      params: { redirect, origin, fetchSite, authorizationUrl, setCookie, cacheControl },
      body,
    }) => {
      const { appUrl, browserToken } = body.variables({
        appUrl: odbSettings.types.value,
        browserToken: odbType.string(64),
      })
      body.set(appUrl, odbGoogle.publicUrl())
      body.ifThen(
        cond.or([
          cond.isNull(origin),
          cond.ne(
            odbOracle.lower(origin),
            odbOracle.lower(odbOracle.regexpSubstr(appUrl, odbLiteral('^https?://[^/]+'))),
          ),
          cond.eq(fetchSite, 'cross-site'),
        ]),
        (then) => then.forbidden('GOOGLE_ORIGIN_INVALID'),
      )
      body.call(odbGoogle.start(redirect, authorizationUrl, browserToken))
      body.set(setCookie, googleCookie.set(browserToken))
      body.set(cacheControl, 'no-store')
    },
  )
  defineService(googleStart, {
    auth: 'anonymous',
    method: 'POST',
    path: '/google/start',
    module: 'auth',
    basePath: '/auth',
    summary: 'Start a browser-bound Google authorization-code transaction',
    body: { redirect: googleStart.parameters.redirect },
    response: { authorizationUrl: googleStart.parameters.authorizationUrl },
    headers: {
      Origin: googleStart.parameters.origin,
      'Sec-Fetch-Site': googleStart.parameters.fetchSite,
      'Set-Cookie': googleStart.parameters.setCookie,
      'Cache-Control': googleStart.parameters.cacheControl,
    },
  })

  const googleCallback = pkg.proc(
    'google_callback',
    {
      in: {
        state: odbType.string(128),
        code: odbType.string(4000),
        error: odbType.string(256),
        cookie: odbType.string(4000),
      },
      out: {
        location: odbType.string(32767),
        setCookie: odbType.string(4000),
        cacheControl: odbType.string(32),
        referrerPolicy: odbType.string(32),
      },
    },
    ({
      params: { state, code, error, cookie, location, setCookie, cacheControl, referrerPolicy },
      body,
    }) => {
      const { appUrl, refreshToken, returnPath, outcome, purpose, callbackPath } = body.variables({
        appUrl: odbSettings.types.value,
        refreshToken: odbAuth.types.refreshToken,
        returnPath: odbType.string(32767),
        outcome: odbType.string(32),
        purpose: odbType.string(8),
        callbackPath: odbType.string(32),
      })
      body.set(appUrl, odbGoogle.publicUrl())
      body.call(
        odbGoogle.complete(
          state,
          code,
          googleCookie.read(cookie),
          error,
          refreshCookie.read(cookie),
          refreshToken,
          returnPath,
          outcome,
          purpose,
        ),
      )
      body.ifThen(
        cond.eq(purpose, 'link'),
        (link) => {
          link.set(callbackPath, '/settings/account?google=')
          link.set(returnPath, odbOracle.nvl(returnPath, odbLiteral('/settings/account')))
          link.ifThen(cond.eq(outcome, 'success'), (then) => then.set(outcome, 'linked'))
        },
        (login) => {
          login.set(callbackPath, '/login?google=')
          login.set(returnPath, odbOracle.nvl(returnPath, odbLiteral('/')))
          login.ifThen(cond.eq(outcome, 'conflict'), (then) => {
            then.set(
              returnPath,
              plsqlExpr.concat(
                '/settings/account?redirect=',
                plsqlExpr.call(
                  'VARCHAR2',
                  'UTL_URL.ESCAPE',
                  returnPath,
                  new PlsqlExpression('BOOLEAN', 'TRUE'),
                  odbLiteral('AL32UTF8'),
                ),
              ),
            )
          })
        },
      )
      body.ifThen(
        cond.and([cond.eq(purpose, 'login'), cond.eq(outcome, 'success')]),
        (then) => then.set(setCookie, refreshCookie.set(refreshToken)),
        (otherwise) => otherwise.set(setCookie, googleCookie.expire()),
      )
      body.set(
        location,
        plsqlExpr.concat(
          odbOracle.rtrim(appUrl, odbLiteral('/')),
          callbackPath,
          outcome,
          odbLiteral('&redirect='),
          plsqlExpr.call(
            'VARCHAR2',
            'UTL_URL.ESCAPE',
            odbOracle.nvl(returnPath, odbLiteral('/')),
            new PlsqlExpression('BOOLEAN', 'TRUE'),
            odbLiteral('AL32UTF8'),
          ),
        ),
      )
      body.set(cacheControl, 'no-store')
      body.set(referrerPolicy, 'no-referrer')
    },
  )
  defineService(googleCallback, {
    auth: 'anonymous',
    method: 'GET',
    path: '/google/callback',
    module: 'auth',
    basePath: '/auth',
    summary: 'Complete Google sign-in or linking using the stored transaction purpose',
    responseStatus: 303,
    query: {
      state: googleCallback.parameters.state,
      code: googleCallback.parameters.code,
      error: googleCallback.parameters.error,
    },
    headers: {
      Cookie: googleCallback.parameters.cookie,
      Location: googleCallback.parameters.location,
      'Set-Cookie': googleCallback.parameters.setCookie,
      'Cache-Control': googleCallback.parameters.cacheControl,
      'Referrer-Policy': googleCallback.parameters.referrerPolicy,
    },
  })

  const googleLinkStart = pkg.proc(
    'google_link_start',
    {
      in: {
        subject: odbAuth.types.userId,
        redirect: odbType.string(2048),
        password: odbAuth.types.password,
        cookie: odbType.string(4000),
        origin: odbType.string(2000),
        fetchSite: odbType.string(32),
      },
      out: {
        authorizationUrl: odbType.string(4000),
        setCookie: odbType.string(4000),
        cacheControl: odbType.string(32),
      },
    },
    ({ params: p, body }) => {
      const { appUrl, browserToken } = body.variables({
        appUrl: odbSettings.types.value,
        browserToken: odbType.string(64),
      })
      body.set(appUrl, odbGoogle.publicUrl())
      body.ifThen(
        cond.or([
          cond.isNull(p.origin),
          cond.ne(
            odbOracle.lower(p.origin),
            odbOracle.lower(odbOracle.regexpSubstr(appUrl, odbLiteral('^https?://[^/]+'))),
          ),
          cond.eq(p.fetchSite, 'cross-site'),
        ]),
        (then) => then.forbidden('GOOGLE_ORIGIN_INVALID'),
      )
      body.call(
        odbGoogle.startLink(
          p.redirect,
          p.subject,
          refreshCookie.read(p.cookie),
          p.password,
          p.authorizationUrl,
          browserToken,
        ),
      )
      body.set(p.setCookie, googleCookie.set(browserToken))
      body.set(p.cacheControl, 'no-store')
    },
  )
  defineService(googleLinkStart, {
    auth: 'authenticated',
    method: 'POST',
    path: '/google/link/start',
    module: 'auth',
    basePath: '/auth',
    summary: 'Reauthenticate and bind Google linking to the current user and browser session',
    context: { userId: googleLinkStart.parameters.subject },
    body: {
      redirect: googleLinkStart.parameters.redirect,
      password: googleLinkStart.parameters.password,
    },
    response: { authorizationUrl: googleLinkStart.parameters.authorizationUrl },
    headers: {
      Cookie: googleLinkStart.parameters.cookie,
      Origin: googleLinkStart.parameters.origin,
      'Sec-Fetch-Site': googleLinkStart.parameters.fetchSite,
      'Set-Cookie': googleLinkStart.parameters.setCookie,
      'Cache-Control': googleLinkStart.parameters.cacheControl,
    },
  })
}
