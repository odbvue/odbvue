import { authConfig } from '../../auth-state'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp } from 'vue'
import {
  createMemoryHistory,
  createRouter,
  routeLocationKey,
  routerKey,
  type RouteRecordRaw,
} from 'vue-router'
import {
  createPageManifest,
  createAuthGuard,
  registerPageManifest,
  updatePageTitle,
  useRouting,
} from '@/capabilities/routing'
import { createAuth } from '@/capabilities/auth'
import { useHttp } from '@/capabilities/http'
import { useUi } from '@/capabilities/ui'
import { type AppConfig } from '@/capabilities/config'

const component = { template: '<div />' }
const routes: RouteRecordRaw[] = [
  { path: '/', component, meta: { access: 'public', navigation: true } },
  {
    path: '/login',
    component,
    meta: { title: 'Login', access: 'anonymous', navigation: false },
  },
  {
    path: '/private',
    component,
    meta: { title: 'Private', access: 'authenticated', navigation: true },
  },
  { path: '/admin', component, meta: { access: ['admin'], navigation: true } },
  { path: '/blocked', component, meta: { access: ['blocked'], navigation: true } },
  { path: '/anonymous', component, meta: { access: 'anonymous', navigation: true } },
  {
    path: '/parent',
    component,
    meta: { access: ['admin'], navigation: true },
    children: [
      { path: 'child', component, meta: { title: 'Child', access: 'public', navigation: true } },
    ],
  },
]

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function setup(config: AppConfig = {}, pageRoutes = routes, installRouter = true) {
  const app = createApp({})
  const router = createRouter({ history: createMemoryHistory(), routes: pageRoutes })
  const fetch = vi.fn<typeof globalThis.fetch>()
  fetch.mockResolvedValueOnce(json(authConfig())).mockResolvedValueOnce(json({}, 401))
  const auth = createAuth({ http: useHttp({ fetch }) })
  const ui = useUi()
  ui.clear()
  registerPageManifest(router, createPageManifest(pageRoutes))
  const removeGuard = router.beforeEach(
    createAuthGuard(router, auth, config, () => ui.error('auth.forbidden')),
  )
  const removeTitle = router.afterEach((to, _from, failure) => {
    if (!failure) updatePageTitle(to.meta)
  })
  if (installRouter) app.use(router)
  else {
    app.provide(routerKey, router)
    app.provide(routeLocationKey, router.currentRoute.value)
  }
  const routing = app.runWithContext(() => useRouting(auth))
  const dispose = () => {
    removeGuard()
    removeTitle()
  }
  return { app, router, auth, fetch, ui, routing, dispose }
}

async function login(context: ReturnType<typeof setup>, roles: string[] = []) {
  await context.auth.restore()
  context.fetch
    .mockResolvedValueOnce(json({ accessToken: 'token' }))
    .mockResolvedValueOnce(json({ userId: 7, username: 'ada', roles }))
  await context.auth.login({ username: 'ada', password: 'password' })
}

describe('application router guards', () => {
  afterEach(() => vi.restoreAllMocks())

  it('waits for restoration before deciding access and restores only once', async () => {
    let finish!: () => void
    const restored = new Promise<boolean>((resolve) => {
      finish = () => resolve(false)
    })
    const context = setup()
    const start = vi.spyOn(context.auth, 'restore').mockReturnValue(restored)
    let navigated = false
    const navigation = context.router.push('/private?tab=1#section').then(() => {
      navigated = true
    })
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce())
    expect(navigated).toBe(false)
    finish()
    await navigation
    expect(context.router.currentRoute.value.path).toBe('/login')
    expect(context.router.currentRoute.value.query.redirect).toBe('/private?tab=1#section')
    expect(context.fetch).not.toHaveBeenCalled()
    context.dispose()
  })

  it('uses the same access policy for guards and reactive navigation', async () => {
    const context = setup()
    await context.auth.restore()
    expect(context.routing.pages.value.map((page) => page.path)).toEqual(['/', '/anonymous'])
    await login(context)
    expect(context.routing.pages.value.map((page) => page.path)).toEqual(['/', '/private'])
    await context.router.push('/admin')
    expect(context.router.currentRoute.value.path).toBe('/')
    expect(context.ui.notification.value?.message).toBe('auth.forbidden')
    await context.router.push('/parent/child')
    expect(context.router.currentRoute.value.path).toBe('/')
    await context.router.push('/private')
    expect(context.router.currentRoute.value.path).toBe('/private')
    context.fetch.mockResolvedValueOnce(new Response(null, { status: 204 }))
    await context.auth.logout()
    expect(context.routing.pages.value.map((page) => page.path)).toEqual(['/', '/anonymous'])
    context.dispose()
  })

  it('authorizes restored identities before the first protected navigation', async () => {
    const context = setup()
    context.fetch.mockReset()
    context.fetch
      .mockResolvedValueOnce(json(authConfig()))
      .mockResolvedValueOnce(json({ accessToken: 'restored-token' }))
      .mockResolvedValueOnce(json({ userId: 7, username: 'ada', roles: ['admin'] }))
    await context.router.push('/admin')
    expect(context.router.currentRoute.value.path).toBe('/admin')
    expect(context.fetch).toHaveBeenCalledTimes(3)
    expect(context.auth.ready.value).toBe(true)
    expect(context.routing.pages.value.some((page) => page.path === '/admin')).toBe(true)
    context.dispose()
  })

  it('can navigate to login after logging out of a failed avatar restoration', async () => {
    const context = setup({}, routes, false)
    context.fetch.mockReset()
    context.fetch
      .mockResolvedValueOnce(json(authConfig()))
      .mockResolvedValueOnce(json({ accessToken: 'restored-token' }))
      .mockResolvedValueOnce(
        json({
          userId: 7,
          username: 'ada',
          avatarUploaded: 1,
          avatarId: 'a'.repeat(32).padEnd(32767),
        }),
      )
    await expect(context.auth.restore()).rejects.toThrow('Invalid avatar storage key')
    context.fetch.mockResolvedValueOnce(new Response(null, { status: 204 }))
    await context.auth.logout()
    await context.router.push('/login')
    expect(context.router.currentRoute.value.path).toBe('/login')
    expect(context.fetch).toHaveBeenCalledTimes(4)
    expect(context.auth.authenticated.value).toBe(false)
    context.dispose()
  })

  it.each(['/admin', '/parent/child', '/settings?tab=1#permissions'])(
    'redirects role and permission requirements at %s to login',
    async (path) => {
      const context = setup({}, [
        ...routes,
        {
          path: '/settings',
          component,
          meta: { access: 'authenticated', permissions: ['settings.read'], navigation: true },
        },
      ])
      await context.router.push(path)
      expect(context.router.currentRoute.value.path).toBe('/login')
      expect(context.router.currentRoute.value.query.redirect).toBe(path)
      expect(context.ui.notification.value).toBeUndefined()
      context.dispose()
    },
  )

  it('applies permission requirements to guards, navigation, and breadcrumbs reactively', async () => {
    const context = setup({}, [
      ...routes,
      {
        path: '/settings',
        component,
        meta: {
          title: 'Settings',
          access: 'authenticated',
          permissions: ['settings.read'],
          navigation: true,
        },
        children: [
          {
            path: 'details',
            component,
            meta: { title: 'Details', access: 'public', navigation: true },
          },
        ],
      },
    ])
    await login(context)
    await context.router.push('/settings/details')
    expect(context.router.currentRoute.value.path).toBe('/')
    expect(context.routing.pages.value.some((page) => page.path === '/settings')).toBe(false)
    context.fetch.mockResolvedValueOnce(
      json({ userId: 7, username: 'ada', permissions: ['settings.read'] }),
    )
    await context.auth.refreshUser()
    await context.router.push('/settings/details')
    expect(context.router.currentRoute.value.path).toBe('/settings/details')
    expect(context.routing.pages.value.some((page) => page.path === '/settings')).toBe(true)
    expect(context.routing.breadcrumbs.value.map((item) => item.href)).toEqual([
      '/',
      '/settings',
      '/settings/details',
    ])
    context.fetch.mockResolvedValueOnce(json({ userId: 7, username: 'ada', permissions: [] }))
    await context.auth.refreshUser()
    expect(context.routing.pages.value.some((page) => page.path === '/settings')).toBe(false)
    expect(context.routing.breadcrumbs.value.map((item) => item.href)).toEqual(['/'])
    context.dispose()
  })

  it('redirects authenticated login requests safely', async () => {
    const context = setup()
    await login(context)
    await context.router.push('/login?redirect=/private%3Ftab=1%23section')
    expect(context.router.currentRoute.value.fullPath).toBe('/private?tab=1#section')
    await context.router.push('/login?redirect=//example.com')
    expect(context.router.currentRoute.value.path).toBe('/')
    context.dispose()
  })

  it('honors configured login, authenticated, and forbidden destinations', async () => {
    const pageRoutes: RouteRecordRaw[] = [
      ...routes.filter((route) => route.path !== '/login'),
      { path: '/sign-in', component, meta: { access: 'anonymous', navigation: false } },
      { path: '/home', component, meta: { access: 'public', navigation: true } },
      { path: '/denied', component, meta: { access: 'public', navigation: false } },
    ]
    const context = setup(
      { auth: { routes: { login: '/sign-in', authenticated: '/home', forbidden: '/denied' } } },
      pageRoutes,
    )
    await context.router.push('/private')
    expect(context.router.currentRoute.value.path).toBe('/sign-in')
    await login(context)
    await context.router.push('/sign-in?redirect=/sign-in')
    expect(context.router.currentRoute.value.path).toBe('/home')
    await context.router.push('/admin')
    expect(context.router.currentRoute.value.path).toBe('/denied')
    context.dispose()
  })

  it('cancels denial at the fallback instead of looping', async () => {
    const context = setup(
      {},
      routes.map((route) =>
        route.path === '/' ? { ...route, meta: { access: ['blocked'], navigation: true } } : route,
      ),
    )
    await login(context)
    await context.router.push('/blocked')
    expect(context.router.currentRoute.value.matched).toHaveLength(0)
    expect(context.ui.notification.value?.message).toBe('auth.forbidden')
    context.dispose()
  })

  it('updates the document title only after successful navigation', async () => {
    const context = setup()
    await context.router.push('/login')
    expect(document.title).toBe('OdbVue - Login')
    await context.router.push('/')
    expect(document.title).toBe('OdbVue')
    const remove = context.router.beforeEach((to) => to.path !== '/login')
    await context.router.push('/login')
    expect(document.title).toBe('OdbVue')
    remove()
    context.dispose()
  })

  it('propagates failed restoration to navigation rather than hanging', async () => {
    const error = new Error('Restore failed')
    const context = setup()
    vi.spyOn(context.auth, 'restore').mockRejectedValue(error)
    const onError = vi.fn<Parameters<typeof context.router.onError>[0]>()
    context.router.onError(onError)
    await expect(context.router.push('/private')).rejects.toBe(error)
    expect(onError).toHaveBeenCalledWith(error, expect.anything(), expect.anything())
    context.dispose()
  })
})
