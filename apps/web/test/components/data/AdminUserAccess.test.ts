import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import UserAccessTable from '@/modules/admin/components/UserAccessTable.vue'
import VOvTable from '@/components/data/VOvTable.vue'
import VOvDialog from '@/components/overlays/VOvDialog.vue'
import type { HttpClient } from '@/capabilities/http'
import type { OvTableFetchRequest } from '@/components/api'
import en from '@/modules/admin/i18n/en.json'
import de from '@/modules/admin/i18n/de.json'
import fr from '@/modules/admin/i18n/fr.json'
import shared from '@/app/i18n/en.json'
import sharedDe from '@/app/i18n/de.json'
import sharedFr from '@/app/i18n/fr.json'

const { get, remove } = vi.hoisted(() => ({
  get: vi.fn<HttpClient['get']>(),
  remove: vi.fn<HttpClient['delete']>(),
}))
vi.mock('@/capabilities/client', () => ({ http: { get, delete: remove } }))
vi.mock('@/capabilities/http', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/capabilities/http')>()),
  useHttp: () => ({ get, delete: remove }),
}))

beforeEach(() => {
  get.mockReset()
  remove.mockReset()
  sessionStorage.clear()
})

describe('admin authentication access', () => {
  it('renders translated identity status and search text in all supported locales', async () => {
    get.mockResolvedValue({
      data: {
        items: [
          {
            id: 'identity',
            provider: 'password',
            subject: 'person',
            linkStatus: 'linked',
            createdAt: '2026-01-01T00:00:00Z',
          },
        ],
      },
      error: null,
      status: 200,
      headers: null,
    })
    const missing = vi.fn<(locale: string, key: string) => void>()
    const i18n = createI18n({
      legacy: false,
      locale: 'en',
      messages: {
        en: { ...shared, ...en },
        de: { ...sharedDe, ...de },
        fr: { ...sharedFr, ...fr },
      },
      missing,
    })
    const wrapper = mount(UserAccessTable, {
      props: { userId: 'user', kind: 'identities' },
      global: { plugins: [i18n], components: { VOvTable, VOvDialog }, stubs: { VIcon: true } },
    })
    try {
      for (const [locale, messages] of [
        ['en', en],
        ['de', de],
        ['fr', fr],
      ] as const) {
        i18n.global.locale.value = locale
        await flushPromises()
        expect(wrapper.get('input[placeholder]').attributes('placeholder')).toBe(
          messages['admin.searchIdentities'],
        )
        expect(wrapper.text()).toContain(messages['admin.identityPassword'])
        expect(wrapper.text()).toContain(messages['admin.identityLinked'])
        expect(missing.mock.calls.map(([, key]) => key)).not.toContain(
          messages['admin.searchIdentities'],
        )
      }
    } finally {
      wrapper.unmount()
    }
  })

  it('passes opaque paging parameters and confirms before revoking a session', async () => {
    const page = { items: [{ id: 'session' }], nextCursor: 'opaque-next' }
    get.mockResolvedValue({ data: page, error: null, status: 200, headers: null })
    remove.mockResolvedValue({ data: null, error: null, status: 204, headers: null })
    const wrapper = mount(UserAccessTable, {
      props: { userId: 'user', kind: 'sessions' },
      global: {
        plugins: [
          createI18n({ legacy: false, locale: 'en', messages: { en: { ...shared, ...en } } }),
        ],
        components: { VOvTable, VOvDialog },
        stubs: { VIcon: true },
      },
    })
    try {
      await flushPromises()
      const table = wrapper.getComponent(VOvTable)
      const complete = vi.fn<OvTableFetchRequest['complete']>()
      table.vm.$emit('fetch', {
        cursor: 'opaque-cursor',
        limit: 5,
        search: 'device',
        signal: new AbortController().signal,
        complete,
      })
      await flushPromises()
      expect(get).toHaveBeenLastCalledWith(
        '/admin/users/user/sessions',
        expect.objectContaining({
          query: { cursor: 'opaque-cursor', limit: 5, search: 'device' },
        }),
      )
      expect(complete).toHaveBeenCalledWith(page)
      table.vm.$emit('action', 'admin.revokeSession', [], { id: 'session' })
      await flushPromises()
      expect(remove).not.toHaveBeenCalled()
      const dialog = wrapper.findAllComponents(VOvDialog).at(-1)!
      expect(dialog.props('modelValue')).toBe(true)
      dialog.vm.$emit('submit')
      await flushPromises()
      expect(remove).toHaveBeenCalledWith('/admin/users/user/sessions/session')
    } finally {
      wrapper.unmount()
    }
  })

  it('does not refresh the identity table when unlinking the last method fails', async () => {
    get.mockResolvedValue({
      data: {
        items: [{ id: 'identity', provider: 'password', subject: 'person', linkStatus: 'linked' }],
      },
      error: null,
      status: 200,
      headers: null,
    })
    const error = Object.assign(new Error('Conflict'), {
      status: 409,
      request: '/admin/users/user/identities/identity',
      problem: { code: 'AUTH_LAST_IDENTITY' },
    })
    remove.mockResolvedValue({ data: null, error, status: 409, headers: null })
    const wrapper = mount(UserAccessTable, {
      props: { userId: 'user', kind: 'identities' },
      global: {
        plugins: [
          createI18n({ legacy: false, locale: 'en', messages: { en: { ...shared, ...en } } }),
        ],
        components: { VOvTable, VOvDialog },
        stubs: { VIcon: true },
      },
    })
    try {
      await flushPromises()
      const calls = get.mock.calls.length
      wrapper
        .getComponent(VOvTable)
        .vm.$emit('action', 'admin.unlinkIdentity', [], { id: 'identity' })
      await flushPromises()
      const dialog = wrapper.findAllComponents(VOvDialog).at(-1)!
      expect(dialog.props('modelValue')).toBe(true)
      expect(remove).not.toHaveBeenCalled()
      dialog.vm.$emit('submit')
      await flushPromises()
      expect(remove).toHaveBeenCalledWith('/admin/users/user/identities/identity')
      expect(get).toHaveBeenCalledTimes(calls)
    } finally {
      wrapper.unmount()
    }
  })
})
