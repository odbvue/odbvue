import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, ref } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import type { OvTableFetchRequest } from '@/components/api'
import type { HttpClient } from '@/capabilities/http'
import Knoba from '@/modules/knoba/pages/index.vue'
import messages from '@/modules/knoba/i18n/en.json'
import de from '@/modules/knoba/i18n/de.json'
import fr from '@/modules/knoba/i18n/fr.json'

const { get, action } = vi.hoisted(() => ({
  get: vi.fn<HttpClient['get']>(),
  action: vi.fn<(key: string, operation: () => Promise<unknown>) => Promise<unknown>>(
    async (_key, operation) => {
      try {
        return { ok: true, data: await operation() }
      } catch (error) {
        return { ok: false, error }
      }
    },
  ),
}))

vi.stubGlobal('definePage', vi.fn<() => void>())

vi.mock('@/capabilities/auth', () => ({
  useAuth: () => ({ authenticated: ref(true), hasRole: (role: string) => role === 'admin' }),
}))
vi.mock('@/capabilities/http', () => ({ useHttp: () => ({ get }) }))
vi.mock('@/capabilities/ui', () => ({
  useUi: () => ({ action, success: () => {}, error: () => {} }),
}))

const table = defineComponent({
  name: 'VOvTable',
  props: ['options'],
  emits: ['fetch', 'action'],
  template: '<div>{{ options.search ? $t(options.search.placeholder) : "" }}</div>',
})
const container = { template: '<div><slot /></div>' }
const wrappers: ReturnType<typeof mount>[] = []

afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount()
  vi.clearAllMocks()
})

function setup(locale: 'en' | 'de' | 'fr' = 'en') {
  const wrapper = mount(Knoba, {
    global: {
      plugins: [createI18n({ legacy: false, locale, messages: { en: messages, de, fr } })],
      stubs: {
        VOvTable: table,
        VContainer: container,
        VTabs: container,
        VTab: container,
        VWindow: container,
        VWindowItem: container,
        VCard: container,
        VCardText: container,
        VCardTitle: container,
        VCardSubtitle: container,
        VAlert: container,
        VTextarea: true,
        VBtn: true,
        VFileInput: true,
        VTextField: true,
      },
    },
  })
  wrappers.push(wrapper)
  return wrapper
}

describe('Knoba tables', () => {
  it.each([
    ['en', 'Search documents'],
    ['de', 'Dokumente suchen'],
    ['fr', 'Rechercher des documents'],
  ] as const)('renders the search placeholder in %s', (locale, expected) => {
    expect(setup(locale).findAllComponents(table)[0]!.text()).toBe(expected)
  })

  it.each([
    [0, '/knoba/documents', true],
    [1, '/knoba/models', false],
    [2, '/knoba/jobs', false],
  ] as const)(
    'forwards opaque cursors and completes %s table fetches',
    async (index, url, searchable) => {
      const page = { items: [], nextCursor: 'opaque-next-token' }
      get.mockResolvedValue({ data: page, error: null, status: 200, headers: null })
      const wrapper = setup()
      const signal = new AbortController().signal
      const complete = vi.fn<OvTableFetchRequest['complete']>()
      wrapper.findAllComponents(table)[index]!.vm.$emit('fetch', {
        cursor: 'opaque-input-token',
        limit: 5,
        search: 'needle',
        signal,
        complete,
      } satisfies OvTableFetchRequest)
      await flushPromises()
      expect(get).toHaveBeenCalledWith(url, {
        query: searchable
          ? { cursor: 'opaque-input-token', limit: 5, search: 'needle' }
          : { cursor: 'opaque-input-token', limit: 5 },
        signal,
      })
      expect(complete).toHaveBeenCalledOnce()
      expect(complete).toHaveBeenCalledWith(page)
    },
  )

  it('completes failed or aborted requests without replacing table data', async () => {
    const wrapper = setup()
    const complete = vi.fn<OvTableFetchRequest['complete']>()
    const controller = new AbortController()
    controller.abort()
    get.mockResolvedValueOnce({
      data: null,
      error: Object.assign(new Error('aborted'), { status: null, request: '/knoba/documents' }),
      status: null,
      headers: null,
    })
    wrapper.findAllComponents(table)[0]!.vm.$emit('fetch', {
      limit: 5,
      signal: controller.signal,
      complete,
    } satisfies OvTableFetchRequest)
    await flushPromises()
    expect(complete).toHaveBeenCalledWith(undefined)

    get.mockResolvedValueOnce({
      data: null,
      error: Object.assign(new Error('failed'), { status: null, request: '/knoba/jobs' }),
      status: null,
      headers: null,
    })
    wrapper.findAllComponents(table)[2]!.vm.$emit('fetch', {
      limit: 5,
      signal: new AbortController().signal,
      complete,
    } satisfies OvTableFetchRequest)
    await flushPromises()
    expect(complete).toHaveBeenCalledTimes(2)
    expect(complete).toHaveBeenLastCalledWith(undefined)
  })
})
