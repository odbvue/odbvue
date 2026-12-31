import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, ref } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import { createMemoryHistory, createRouter } from 'vue-router'
import type { OvTableFetchRequest } from '@/components/api'
import type { HttpClient } from '@/capabilities/http'
import Knoba from '@/modules/knoba/pages/_parent.vue'
import KnobaSearch from '@/modules/knoba/pages/index.vue'
import KnobaSources from '@/modules/knoba/pages/sources.vue'
import KnobaModels from '@/modules/knoba/pages/models.vue'
import ModelsTab from '@/modules/knoba/components/ModelsTab.vue'
import SourcesTab from '@/modules/knoba/components/SourcesTab.vue'
import CollectionsSection from '@/modules/knoba/components/CollectionsSection.vue'
import en from '@/modules/knoba/i18n/en.json'
import de from '@/modules/knoba/i18n/de.json'
import fr from '@/modules/knoba/i18n/fr.json'

const { get, post, action } = vi.hoisted(() => ({
  get: vi.fn<HttpClient['get']>(),
  post: vi.fn<HttpClient['post']>(),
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
vi.mock('@/capabilities/http', () => ({ useHttp: () => ({ get, post }) }))
vi.mock('@/capabilities/ui', () => ({
  useUi: () => ({ action, success: () => {}, error: () => {} }),
}))

const table = defineComponent({
  name: 'VOvTable',
  props: ['options'],
  emits: ['fetch', 'action'],
  setup(_props, { expose }) {
    expose({ fetch: vi.fn<() => Promise<void>>() })
  },
  template: `<div>{{ options.search ? $t(options.search.placeholder) : "" }}
    <span v-for="action in (options.actions || [])" :key="action.name">{{ $t(action.title || action.name) }}</span>
    <span v-for="action in (options.columns.find((column) => column.name === 'actions')?.actions || [])"
      :key="action.name">{{ $t(action.title || action.name) }}</span></div>`,
})
const dialog = defineComponent({
  name: 'VOvDialog',
  props: ['modelValue', 'title', 'content'],
  emits: ['submit', 'update:modelValue'],
  template: '<div v-if="modelValue"><slot name="content" /></div>',
})
const tabs = defineComponent({
  props: ['modelValue'],
  template: '<div><slot /></div>',
})
const tabStub = defineComponent({
  props: ['to'],
  template: '<button @click="$router.push(to)"><slot /></button>',
})
const container = { template: '<div><slot /></div>' }
const wrappers: ReturnType<typeof mount>[] = []
afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount()
  vi.clearAllMocks()
})

async function setup(
  tab: 'sources' | 'settings',
  locale: 'en' | 'de' | 'fr' = 'en',
  initial = `/knoba/${tab === 'settings' ? 'models' : tab}`,
) {
  get.mockResolvedValue({
    data: { readyCount: 1, unindexedCount: 0, reindexing: 0, indexingCount: 0 },
    error: null,
    status: 200,
    headers: null,
  })
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      {
        path: '/knoba',
        component: Knoba,
        children: [
          { path: '', name: '/knoba/', alias: '/knoba/search', component: KnobaSearch },
          { path: 'sources', name: '/knoba/sources', component: KnobaSources },
          { path: 'models', name: '/knoba/models', component: KnobaModels },
        ],
      },
    ],
  })
  await router.push(initial)
  const wrapper = mount(
    { template: '<RouterView />' },
    {
      global: {
        plugins: [router, createI18n({ legacy: false, locale, messages: { en, de, fr } })],
        stubs: {
          VOvTable: table,
          VOvDialog: true,
          VContainer: container,
          VTabs: tabs,
          VTab: tabStub,
          VWindow: container,
          VWindowItem: container,
          VCard: container,
          VCardText: container,
          VCardTitle: container,
          VCardSubtitle: container,
          VCardActions: container,
          VSpacer: true,
          VAlert: container,
          VProgressCircular: true,
          VTextarea: true,
          VBtn: container,
          VFileInput: true,
          VFileUpload: true,
          VTextField: true,
          VSwitch: true,
        },
      },
    },
  )
  wrappers.push(wrapper)
  await flushPromises()
  return wrapper
}

describe('Knoba tables', () => {
  it('restores tab links and preserves unrelated route state when navigating', async () => {
    const wrapper = await setup('sources', 'en', '/knoba/sources?filter=recent#section')
    const router = wrapper.vm.$router
    expect(wrapper.getComponent(tabs).props('modelValue')).toBe('sources')
    await wrapper
      .findAll('button')
      .find((button) => button.text() === en['knoba.settings'])!
      .trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe('/knoba/models?filter=recent#section')
    expect(wrapper.getComponent(tabs).props('modelValue')).toBe('models')

    const restored = await setup('settings', 'en', router.currentRoute.value.fullPath)
    expect(restored.getComponent(tabs).props('modelValue')).toBe('models')

    const navigated = new Promise<void>((resolve) => {
      const remove = router.afterEach(() => {
        remove()
        resolve()
      })
    })
    router.back()
    await navigated
    await flushPromises()
    expect(wrapper.getComponent(tabs).props('modelValue')).toBe('sources')
  })

  it('opens search from its route', async () => {
    const wrapper = await setup('sources', 'en', '/knoba/search')
    expect(wrapper.getComponent(tabs).props('modelValue')).toBe('search')
  })

  it.each([
    ['en', 'Search'],
    ['de', 'Suche'],
    ['fr', 'Recherche'],
  ] as const)('renders the Search tab in %s', async (locale, label) => {
    const wrapper = await setup('sources', locale)
    expect(wrapper.getComponent(tabs).text()).toContain(label)
  })

  it.each([
    ['en', 'Settings'],
    ['de', 'Einstellungen'],
    ['fr', 'Paramètres'],
  ] as const)('renders the Settings tab in %s', async (locale, label) => {
    const wrapper = await setup('settings', locale)
    expect(wrapper.getComponent(tabs).text()).toContain(label)
  })

  it('confirms reindexing before queuing a pinned Hugging Face model', async () => {
    post.mockResolvedValue({ data: null, error: null, status: 204, headers: null })
    const wrapper = mount(ModelsTab, {
      props: {
        status: {
          readyCount: 0,
          queuedCount: 0,
          indexingCount: 0,
          failedCount: 0,
          unindexedCount: 0,
          reindexing: 0,
        },
        statusLoading: false,
      },
      global: {
        plugins: [createI18n({ legacy: false, locale: 'en', messages: { en, de, fr } })],
        stubs: { VOvTable: table, VOvDialog: dialog, VBtn: container },
      },
    })
    wrappers.push(wrapper)
    wrapper.getComponent(table).vm.$emit('action', 'knoba.installModel', [])
    await flushPromises()
    wrapper.findAllComponents(table)[1]!.vm.$emit('action', 'knoba.installAndReindex', [], {
      id: 'publisher/model',
      repository: 'publisher/model',
      revision: 'a'.repeat(40),
      modelPath: 'models/mini.onnx',
    })
    await flushPromises()
    const confirm = wrapper
      .findAllComponents(dialog)
      .find((item) => item.props('title') === en['knoba.installAndReindex'])!
    expect(confirm.props('modelValue')).toBe(true)
    expect(post).not.toHaveBeenCalled()
    confirm.vm.$emit('submit')
    await flushPromises()
    expect(post).toHaveBeenCalledExactlyOnceWith('/knoba/models/huggingface', {
      repository: 'publisher/model',
      revision: 'a'.repeat(40),
      path: 'models/mini.onnx',
      reindexAfterInstall: true,
    })
  })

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
    const wrapper = await setup('settings')
    expect(wrapper.findComponent(CollectionsSection).exists()).toBe(false)
  })

  it.each([
    ['sources', '/knoba/documents', true],
    ['settings', '/knoba/models', false],
  ] as const)(
    'forwards opaque cursors and completes %s table fetches',
    async (tab, url, searchable) => {
      const wrapper = await setup(tab)
      const page = { items: [], nextCursor: 'opaque-next-token', activeModel: 'DOC_MODEL' }
      get.mockResolvedValueOnce({ data: page, error: null, status: 200, headers: null })
      const signal = new AbortController().signal
      const complete = vi.fn<OvTableFetchRequest['complete']>()
      const tabComponent =
        tab === 'settings' ? wrapper.getComponent(ModelsTab) : wrapper.getComponent(SourcesTab)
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
