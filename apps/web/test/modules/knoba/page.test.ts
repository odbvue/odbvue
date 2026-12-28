import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, ref } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import type { OvTableFetchRequest } from '@/components/api'
import type { HttpClient } from '@/capabilities/http'
import Knoba from '@/modules/knoba/pages/index.vue'
import ModelsTab from '@/modules/knoba/components/ModelsTab.vue'
import SourcesTab from '@/modules/knoba/components/SourcesTab.vue'
import CollectionsSection from '@/modules/knoba/components/CollectionsSection.vue'
import en from '@/modules/knoba/i18n/en.json'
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
  template: `<div>{{ options.search ? $t(options.search.placeholder) : "" }}
    <span v-for="action in (options.actions || [])" :key="action.name">{{ $t(action.title || action.name) }}</span>
    <span v-for="action in (options.columns.find((column) => column.name === 'actions')?.actions || [])"
      :key="action.name">{{ $t(action.title || action.name) }}</span></div>`,
})
const tabs = defineComponent({
  emits: ['update:modelValue'],
  template: '<div><slot /></div>',
})
const container = { template: '<div><slot /></div>' }
const wrappers: ReturnType<typeof mount>[] = []
afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount()
  vi.clearAllMocks()
})

async function setup(tab: 'sources' | 'models', locale: 'en' | 'de' | 'fr' = 'en') {
  get.mockResolvedValue({
    data: { readyCount: 1, unindexedCount: 0, reindexing: 0, indexingCount: 0 },
    error: null,
    status: 200,
    headers: null,
  })
  const wrapper = mount(Knoba, {
    global: {
      plugins: [createI18n({ legacy: false, locale, messages: { en, de, fr } })],
      stubs: {
        VOvTable: table,
        VOvDialog: true,
        VContainer: container,
        VTabs: tabs,
        VTab: container,
        VWindow: container,
        VWindowItem: container,
        VCard: container,
        VCardText: container,
        VCardTitle: container,
        VCardSubtitle: container,
        VCardActions: container,
        VAlert: container,
        VTextarea: true,
        VBtn: container,
        VFileInput: true,
        VFileUpload: true,
        VTextField: true,
        VSwitch: true,
      },
    },
  })
  wrappers.push(wrapper)
  await flushPromises()
  wrapper.findComponent(tabs).vm.$emit('update:modelValue', tab)
  await flushPromises()
  return wrapper
}

describe('Knoba tables', () => {
  it.each([
    ['en', 'Search documents'],
    ['de', 'Dokumente suchen'],
    ['fr', 'Rechercher des documents'],
  ] as const)('renders the search placeholder in %s', async (locale, expected) => {
    expect((await setup('sources', locale)).findComponent(table).text()).toContain(expected)
  })

  it.each([
    ['en', 'Manage collections', 'Document collections'],
    ['de', 'Sammlungen verwalten', 'Dokumentsammlungen'],
    ['fr', 'Gérer les collections', 'Collections du document'],
  ] as const)('renders source collection actions in %s', async (locale, manage, memberships) => {
    const wrapper = await setup('sources', locale)
    expect(wrapper.text()).toContain(manage)
    expect(wrapper.getComponent(SourcesTab).getComponent(table).text()).toContain(memberships)
  })

  it('does not place collections in the models tab', async () => {
    const wrapper = await setup('models')
    expect(wrapper.findComponent(CollectionsSection).exists()).toBe(false)
  })

  it.each([
    ['sources', '/knoba/documents', true],
    ['models', '/knoba/models', false],
  ] as const)(
    'forwards opaque cursors and completes %s table fetches',
    async (tab, url, searchable) => {
      const wrapper = await setup(tab)
      const page = { items: [], nextCursor: 'opaque-next-token', activeModel: 'DOC_MODEL' }
      get.mockResolvedValueOnce({ data: page, error: null, status: 200, headers: null })
      const signal = new AbortController().signal
      const complete = vi.fn<OvTableFetchRequest['complete']>()
      const tabComponent =
        tab === 'models' ? wrapper.getComponent(ModelsTab) : wrapper.getComponent(SourcesTab)
      tabComponent.getComponent(table).vm.$emit('fetch', {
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
      expect(complete).toHaveBeenCalledExactlyOnceWith(page)
    },
  )

  it('completes aborted and failed requests without replacing table data', async () => {
    const wrapper = await setup('sources')
    const complete = vi.fn<OvTableFetchRequest['complete']>()
    const controller = new AbortController()
    controller.abort()
    const error = Object.assign(new Error('failed'), { status: null, request: '/knoba/documents' })
    get.mockResolvedValue({ data: null, error, status: null, headers: null })
    for (const signal of [controller.signal, new AbortController().signal]) {
      wrapper.findComponent(table).vm.$emit('fetch', { limit: 5, signal, complete })
      await flushPromises()
    }
    expect(complete).toHaveBeenCalledTimes(2)
    expect(complete).toHaveBeenNthCalledWith(1, undefined)
    expect(complete).toHaveBeenNthCalledWith(2, undefined)
  })
})
