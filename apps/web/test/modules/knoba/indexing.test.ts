import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, onMounted, ref } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import { createMemoryHistory, createRouter } from 'vue-router'
import { createVuetify } from 'vuetify'
import { VBtn, VFileUpload, VSpacer, VTab, VTabs, VWindow, VWindowItem } from 'vuetify/components'
import Knoba from '@/modules/knoba/pages/_parent.vue'
import KnobaSearch from '@/modules/knoba/pages/index.vue'
import KnobaSources from '@/modules/knoba/pages/sources.vue'
import KnobaModels from '@/modules/knoba/pages/models.vue'
import CollectionPicker from '@/modules/knoba/components/CollectionPicker.vue'
import CollectionsSection from '@/modules/knoba/components/CollectionsSection.vue'
import SourcesTab from '@/modules/knoba/components/SourcesTab.vue'
import en from '@/modules/knoba/i18n/en.json'
import de from '@/modules/knoba/i18n/de.json'
import fr from '@/modules/knoba/i18n/fr.json'
import {
  OvActionFormat,
  OvFieldFormat,
  renderViewItem,
  type OvTableFetchRequest,
  type OvTableOptions,
} from '@/components/api'
import type { components } from '@/api/openapi.generated'
import type { HttpClient, HttpResponse } from '@/capabilities/http'

const { get, post, put, remove, download, notify, success, actionFinished, roles } = vi.hoisted(
  () => ({
    get: vi.fn<HttpClient['get']>(),
    post: vi.fn<HttpClient['post']>(),
    put: vi.fn<HttpClient['put']>(),
    remove: vi.fn<HttpClient['delete']>(),
    download: vi.fn<HttpClient['download']>(),
    notify: vi.fn<(error: unknown) => void>(),
    success: vi.fn<(message: string) => void>(),
    actionFinished: vi.fn<() => void>(),
    roles: new Set<string>(),
  }),
)
vi.mock('@/capabilities/auth', () => ({
  useAuth: () => ({ authenticated: ref(true), hasRole: (role: string) => roles.has(role) }),
}))
vi.mock('@/capabilities/http', () => ({
  useHttp: () => ({ get, post, put, download, delete: remove }),
}))
vi.mock('@/capabilities/ui', () => ({
  useUi: () => ({
    success,
    error: notify,
    action: async (_key: string, run: () => Promise<unknown>) => {
      try {
        const data = await run()
        actionFinished()
        return { ok: true, data }
      } catch (error) {
        notify(error)
        return { ok: false }
      }
    },
  }),
}))

type Status = components['schemas']['KnobaReadStatusResponse']
const ready: Status = {
  readyCount: 5,
  queuedCount: 0,
  indexingCount: 0,
  failedCount: 0,
  unindexedCount: 0,
  reindexing: 0,
}
const generalCollectionId = '00000000000000000000000000000000'
const response = <T>(data: T): HttpResponse<T> => ({
  data,
  error: null,
  status: 200,
  headers: null,
})
const refetch = vi.fn<() => Promise<boolean>>()
const table = defineComponent({
  props: { options: { type: Object, required: true } },
  emits: ['fetch', 'action'],
  setup(props, { expose, emit }) {
    expose({ fetch: refetch })
    const items = ref<{ fileName?: string }[]>([])
    onMounted(() => {
      if (
        props.options.columns.some((column: { actions?: { name: string }[] }) =>
          column.actions?.some((action) => action.name === 'knoba.matchingPassages'),
        )
      ) {
        emit('fetch', {
          limit: 5,
          signal: new AbortController().signal,
          complete: (page?: { items: { fileName?: string }[] }) => {
            if (page) items.value = page.items
          },
        })
      }
    })
    return { items }
  },
  template:
    '<div class="table"><span v-for="item in items" :key="item.fileName">{{ item.fileName }}</span></div>',
})
const tabs = defineComponent({
  template: `<div><button @click="$router.push('/knoba')">search-tab</button>
    <button @click="$router.push('/knoba/sources')">sources-tab</button>
    <button @click="$router.push('/knoba/models')">settings-tab</button><slot /></div>`,
})
const dialog = defineComponent({
  props: ['modelValue', 'content', 'title'],
  emits: ['submit', 'update:modelValue'],
  template:
    '<div v-if="modelValue" class="dialog">{{ title }} {{ content }}<slot name="content" /><button @click="$emit(\'submit\')">confirm</button></div>',
})
const textarea = defineComponent({
  props: ['modelValue'],
  emits: ['update:modelValue'],
  template:
    '<textarea :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
})
const container = { template: '<div><slot /></div>' }
const fileUpload = defineComponent({
  name: 'VFileUpload',
  emits: ['update:modelValue'],
  template: '<div><slot name="title" /></div>',
})
const messages = { en, de, fr }
const wrappers: ReturnType<typeof mount>[] = []
const routes = [
  {
    path: '/knoba',
    component: Knoba,
    children: [
      { path: '', name: '/knoba/', alias: '/knoba/search', component: KnobaSearch },
      { path: 'sources', name: '/knoba/sources', component: KnobaSources },
      { path: 'models', name: '/knoba/models', component: KnobaModels },
    ],
  },
]

async function setup(locale: keyof typeof messages = 'en', initial = '/knoba') {
  const router = createRouter({
    history: createMemoryHistory(),
    routes,
  })
  await router.push(initial)
  const wrapper = mount(
    { template: '<RouterView />' },
    {
      global: {
        plugins: [router, createI18n({ legacy: false, locale, messages })],
        stubs: {
          VContainer: container,
          VTabs: tabs,
          VTab: container,
          VWindow: container,
          VWindowItem: container,
          VCard: container,
          VCardTitle: container,
          VCardSubtitle: container,
          VCardText: container,
          VCardActions: container,
          VSpacer: true,
          VAlert: { template: '<div role="status"><slot /></div>' },
          VTextarea: textarea,
          VTextField: {
            props: ['modelValue', 'type'],
            emits: ['update:modelValue'],
            template:
              '<input :type="type || \'text\'" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
          },
          VFileUpload: fileUpload,
          VIcon: true,
          VProgressCircular: true,
          VBtn: {
            props: ['disabled', 'loading'],
            template: '<button :disabled="disabled"><slot /></button>',
          },
          VOvTable: table,
          VOvDialog: dialog,
          CollectionsSection: true,
        },
      },
    },
  )
  wrappers.push(wrapper)
  await flushPromises()
  return wrapper
}

async function click(wrapper: ReturnType<typeof mount>, text: string) {
  await wrapper
    .findAll('button')
    .find((button) => button.text() === text)!
    .trigger('click')
  await flushPromises()
}

function searchTable(wrapper: ReturnType<typeof mount>) {
  return wrapper.findAllComponents(table).find((component) => {
    const options = component.props('options') as OvTableOptions
    return options.columns.some((column) =>
      column.actions?.some(
        (action) => typeof action !== 'string' && action.name === 'knoba.matchingPassages',
      ),
    )
  })!
}

async function selectUploadCollection(wrapper: ReturnType<typeof mount>) {
  wrapper
    .findAllComponents(CollectionPicker)
    .find((picker) => picker.props('label') === en['knoba.collection'])!
    .vm.$emit('update:modelValue', { id: 'collection', collectionName: 'General' })
  await flushPromises()
}

async function enterReindexing(wrapper: ReturnType<typeof mount>) {
  await click(wrapper, 'settings-tab')
  const component = wrapper.findComponent(table)
  get.mockResolvedValueOnce(response({ items: [], activeModel: 'DOC_MODEL' }))
  component.vm.$emit('fetch', {
    limit: 5,
    signal: new AbortController().signal,
    complete: vi.fn<OvTableFetchRequest['complete']>(),
  })
  await flushPromises()
  return component
}

beforeEach(() => {
  vi.stubGlobal('definePage', vi.fn())
  roles.clear()
  roles.add('admin')
  get.mockReset().mockResolvedValue(response(ready))
  post.mockReset().mockResolvedValue(response({ id: 'batch', count: 1 }))
  put.mockReset().mockResolvedValue(response({ jobId: 'batch' }))
  remove.mockReset().mockResolvedValue(response(undefined))
  download.mockReset().mockResolvedValue()
  refetch.mockReset().mockResolvedValue(true)
  notify.mockReset()
  success.mockReset()
  actionFinished.mockReset()
})
afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount())
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Knoba indexing feedback', () => {
  it('does not expose administrator tabs through a direct route to search-only users', async () => {
    roles.clear()
    roles.add('knowledge-read-all')
    for (const tab of ['sources', 'models']) {
      const wrapper = await setup('en', `/knoba/${tab}`)
      expect(wrapper.findComponent(SourcesTab).exists()).toBe(false)
      expect(wrapper.findComponent({ name: 'ModelsTab' }).exists()).toBe(false)
      expect(wrapper.find('textarea').exists()).toBe(false)
    }
  })

  it('passes collection selector paging and search through unchanged', async () => {
    const wrapper = mount(CollectionPicker, {
      props: { label: 'Collection' },
      global: {
        plugins: [createI18n({ legacy: false, locale: 'en', messages })],
        stubs: {
          VOvDialog: dialog,
          VOvTable: table,
          VBtn: { template: '<button><slot /></button>' },
        },
      },
    })
    wrappers.push(wrapper)
    await click(wrapper, en['knoba.chooseCollection'])
    const complete = vi.fn<OvTableFetchRequest['complete']>()
    const signal = new AbortController().signal
    const page = { items: [], nextCursor: 'opaque-next' }
    get.mockResolvedValueOnce(response(page))
    wrapper
      .findComponent(table)
      .vm.$emit('fetch', { cursor: 'opaque-input', limit: 5, search: 'ops', signal, complete })
    await flushPromises()
    expect(get).toHaveBeenCalledWith('/knoba/collections', {
      query: { cursor: 'opaque-input', limit: 5, search: 'ops', activeOnly: 1 },
      signal,
    })
    expect(complete).toHaveBeenCalledWith(page)
  })

  it.each(['en', 'de', 'fr'] as const)(
    'keeps the upload destination inside the dropzone without opening the file browser in %s',
    async (locale) => {
      const wrapper = mount(SourcesTab, {
        props: { active: true },
        global: {
          plugins: [
            createI18n({ legacy: false, locale, messages }),
            createVuetify({ components: { VFileUpload } }),
          ],
          stubs: {
            VOvDialog: dialog,
            VOvTable: table,
            VBtn: {
              props: ['disabled'],
              template: '<button :disabled="disabled"><slot /></button>',
            },
            VIcon: true,
            DocumentPreview: true,
          },
        },
      })
      wrappers.push(wrapper)
      const dropzone = wrapper.get('.v-file-upload-dropzone')
      const heading = dropzone.get('.upload-heading')
      expect(heading.text()).toContain(messages[locale]['knoba.uploadDocuments'])
      expect(heading.getComponent({ name: 'VIcon' }).attributes('icon')).toBe('$upload')
      expect(dropzone.get('.upload-destination').element.previousElementSibling).toBe(
        heading.element,
      )
      expect(dropzone.text()).toContain(`${messages[locale]['knoba.collection']}:`)
      expect(dropzone.get('strong').text()).toBe(messages[locale]['knoba.generalCollection'])
      const change = dropzone.get(
        `button[aria-label="${messages[locale]['knoba.selectCollection']}: ${messages[locale]['knoba.generalCollection']}"]`,
      )
      expect(change.text()).toBe(messages[locale]['knoba.generalCollection'])
      const browse = vi
        .spyOn(wrapper.get<HTMLInputElement>('input[type="file"]').element, 'click')
        .mockImplementation(() => {})
      await change.trigger('keydown', { key: 'Enter' })
      await change.trigger('click')
      expect(browse).not.toHaveBeenCalled()
      expect(wrapper.getComponent(CollectionPicker).getComponent(dialog).props('modelValue')).toBe(
        true,
      )

      wrapper
        .getComponent(CollectionPicker)
        .getComponent(table)
        .vm.$emit('action', 'knoba.selectCollection', [], {
          id: 'ops',
          collectionName: 'Operations',
        })
      await flushPromises()
      expect(dropzone.get('strong').text()).toBe('Operations')
      expect(change.attributes('aria-label')).toBe(
        `${messages[locale]['knoba.selectCollection']}: Operations`,
      )
      expect(dropzone.findAll('button')).toHaveLength(1)
      await change.trigger('click')
      wrapper
        .getComponent(CollectionPicker)
        .getComponent(table)
        .vm.$emit('action', 'knoba.selectCollection', [], {
          id: 'general',
          collectionName: 'General',
        })
      await flushPromises()
      expect(dropzone.get('strong').text()).toBe('General')
      expect(browse).not.toHaveBeenCalled()
      await dropzone.trigger('click')
      expect(browse).toHaveBeenCalledOnce()
    },
  )

  it('creates, edits, deletes and grants access to collections', async () => {
    const wrapper = mount(CollectionsSection, {
      global: {
        plugins: [createI18n({ legacy: false, locale: 'en', messages })],
        stubs: {
          VOvDialog: dialog,
          VOvTable: table,
          VBtn: { template: '<button><slot /></button>' },
          VTextField: {
            props: ['modelValue'],
            emits: ['update:modelValue'],
            template:
              '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
          },
          VTextarea: textarea,
          VSwitch: true,
        },
      },
    })
    wrappers.push(wrapper)
    const collectionTable = wrapper.findComponent(table)
    collectionTable.vm.$emit('action', 'knoba.createCollection')
    await flushPromises()
    await wrapper.find('input').setValue('Operations')
    await click(wrapper, en['knoba.saveCollection'])
    expect(post).toHaveBeenCalledWith('/knoba/collections', {
      name: 'Operations',
      description: '',
      active: true,
    })
    const row = { id: 'ops', collectionName: 'Operations', description: null, active: true }
    collectionTable.vm.$emit('action', 'knoba.editCollection', undefined, row)
    await flushPromises()
    await wrapper.find('input').setValue('Ops')
    await click(wrapper, en['knoba.saveCollection'])
    expect(put).toHaveBeenCalledWith('/knoba/collections/ops', {
      name: 'Ops',
      description: '',
      active: true,
    })
    collectionTable.vm.$emit('action', 'knoba.collectionRoles', undefined, row)
    await flushPromises()
    wrapper
      .findAllComponents(table)[1]!
      .vm.$emit('action', 'knoba.grantRead', undefined, { role: 'engineers' })
    await flushPromises()
    expect(put).toHaveBeenCalledWith('/knoba/collections/ops/roles', {
      role: 'engineers',
      assigned: true,
    })
    collectionTable.vm.$emit('action', 'knoba.deleteCollection', undefined, row)
    await flushPromises()
    await click(wrapper, 'confirm')
    expect(remove).toHaveBeenCalledWith('/knoba/collections/ops')
    expect(refetch).toHaveBeenCalled()
  })

  it('manages collections from Sources and refreshes the list after closing', async () => {
    const wrapper = await setup()
    await click(wrapper, 'sources-tab')
    wrapper.findComponent(table).vm.$emit('action', 'knoba.manageCollections')
    await flushPromises()
    const section = wrapper.getComponent(CollectionsSection)
    section.vm.$emit('changed')
    await flushPromises()
    expect(refetch).not.toHaveBeenCalled()
    wrapper
      .findAllComponents(dialog)
      .find((item) => item.props('title') === en['knoba.manageCollections'])!
      .vm.$emit('update:modelValue', false)
    await flushPromises()
    expect(refetch).toHaveBeenCalledExactlyOnceWith('first')
  })

  it.each(['en', 'de', 'fr'] as const)(
    'selects a search collection before the first search in %s',
    async (locale) => {
      const wrapper = await setup(locale)
      const picker = wrapper.getComponent(CollectionPicker)
      expect(picker.text()).toContain(messages[locale]['knoba.generalCollection'])
      await click(wrapper, messages[locale]['knoba.generalCollection'])
      picker.getComponent(table).vm.$emit('action', 'knoba.selectCollection', [], {
        id: 'ops',
        collectionName: 'Operations',
      })
      await flushPromises()
      expect(refetch).not.toHaveBeenCalled()
      await wrapper.find('textarea').setValue('question')
      post.mockResolvedValueOnce(response({ items: [] }))
      await click(wrapper, messages[locale]['knoba.search'])
      expect(post).toHaveBeenCalledWith(
        '/knoba/search',
        { search: 'question', collectionId: 'ops' },
        expect.objectContaining({ query: { cursor: undefined, limit: 5 } }),
      )
    },
  )

  it('searches a selected collection and manages multiple document labels', async () => {
    const wrapper = await setup()
    await wrapper.find('textarea').setValue('find the error')
    post.mockResolvedValueOnce(response({ items: [] }))
    await click(wrapper, en['knoba.search'])
    const options = searchTable(wrapper).props('options') as OvTableOptions
    expect(options.filter).toBeUndefined()
    const picker = wrapper.getComponent(CollectionPicker)
    picker.vm.$emit('update:modelValue', { id: 'ops', collectionName: 'Operations' })
    await flushPromises()
    expect(refetch).toHaveBeenCalledWith('first')
    post.mockResolvedValueOnce(response({ items: [] }))
    searchTable(wrapper).vm.$emit('fetch', {
      limit: 5,
      signal: new AbortController().signal,
      complete: vi.fn<OvTableFetchRequest['complete']>(),
    })
    await flushPromises()
    expect(post).toHaveBeenCalledWith(
      '/knoba/search',
      { search: 'find the error', collectionId: 'ops' },
      expect.objectContaining({ query: { cursor: undefined, limit: 5 } }),
    )
    await wrapper.find('textarea').setValue('another search')
    post.mockResolvedValueOnce(response({ items: [] }))
    await click(wrapper, en['knoba.search'])
    expect(post).toHaveBeenLastCalledWith(
      '/knoba/search',
      { search: 'another search', collectionId: 'ops' },
      expect.objectContaining({ query: { cursor: undefined, limit: 5 } }),
    )
    post.mockResolvedValueOnce(response({ items: [] }))
    await click(wrapper, 'Operations')
    picker.getComponent(table).vm.$emit('action', 'knoba.selectCollection', [], {
      id: generalCollectionId,
      collectionName: 'General',
    })
    await flushPromises()
    searchTable(wrapper).vm.$emit('fetch', {
      limit: 5,
      signal: new AbortController().signal,
      complete: vi.fn<OvTableFetchRequest['complete']>(),
    })
    await flushPromises()
    expect(post).toHaveBeenLastCalledWith(
      '/knoba/search',
      { search: 'another search', collectionId: generalCollectionId },
      expect.objectContaining({ query: { cursor: undefined, limit: 5 } }),
    )
    refetch.mockClear()
    await click(wrapper, 'sources-tab')
    const documents = wrapper.getComponent(SourcesTab).getComponent(table)
    documents.vm.$emit('action', 'knoba.documentCollections', undefined, {
      id: 'document',
      fileName: 'file.txt',
      fileSize: 10,
    })
    await flushPromises()
    const memberships = wrapper.getComponent(SourcesTab).findAllComponents(table)[1]!
    const complete = vi.fn<OvTableFetchRequest['complete']>()
    const signal = new AbortController().signal
    const page = { items: [], nextCursor: 'next' }
    get.mockResolvedValueOnce(response(page))
    memberships.vm.$emit('fetch', { cursor: 'opaque', limit: 5, search: 'ops', signal, complete })
    await flushPromises()
    expect(get).toHaveBeenCalledWith('/knoba/documents/document/collections', {
      query: { cursor: 'opaque', limit: 5, search: 'ops' },
      signal,
    })
    expect(complete).toHaveBeenCalledWith(page)
    memberships.vm.$emit('action', 'knoba.addCollection', undefined, { id: 'ops' })
    await flushPromises()
    expect(put).toHaveBeenCalledWith('/knoba/documents/document/collections', {
      collectionId: 'ops',
      assigned: true,
    })
    memberships.vm.$emit('action', 'knoba.removeCollection', undefined, { id: 'general' })
    await flushPromises()
    expect(put).toHaveBeenCalledWith('/knoba/documents/document/collections', {
      collectionId: 'general',
      assigned: false,
    })
    expect(refetch).toHaveBeenCalledTimes(2)
    wrapper
      .findAllComponents(dialog)
      .find((item) => item.props('title') === en['knoba.documentCollections'])!
      .vm.$emit('update:modelValue', false)
    await flushPromises()
    expect(refetch).toHaveBeenCalledTimes(3)
  })

  it('keeps the document list unchanged when a collection assignment fails', async () => {
    const wrapper = await setup()
    await click(wrapper, 'sources-tab')
    wrapper.findComponent(table).vm.$emit('action', 'knoba.documentCollections', undefined, {
      id: 'document',
      fileName: 'file.txt',
      fileSize: 10,
    })
    await flushPromises()
    put.mockResolvedValueOnce({
      data: null,
      error: Object.assign(new Error('Last collection'), { status: 400, request: '/knoba' }),
      status: 400,
      headers: null,
    })
    wrapper.findAllComponents(table)[1]!.vm.$emit('action', 'knoba.removeCollection', undefined, {
      id: 'general',
    })
    await flushPromises()
    expect(notify).toHaveBeenCalled()
    expect(refetch).not.toHaveBeenCalled()
    expect(success).not.toHaveBeenCalled()
  })

  it.each([
    {
      name: 'admin',
      granted: ['admin'],
      labels: [en['knoba.search'], en['knoba.sources'], en['knoba.settings']],
    },
    {
      name: 'knowledge administrator',
      granted: ['knowledge-admin'],
      labels: [en['knoba.search'], en['knoba.sources'], en['knoba.settings']],
    },
    {
      name: 'read all',
      granted: ['knowledge-read-all'],
      labels: [en['knoba.search']],
    },
  ])('switches authorized tabs on the first click for $name', async ({ granted, labels }) => {
    roles.clear()
    granted.forEach((role) => roles.add(role))
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    )
    const router = createRouter({
      history: createMemoryHistory(),
      routes,
    })
    await router.push('/knoba')
    const wrapper = mount(
      { template: '<RouterView />' },
      {
        global: {
          plugins: [
            router,
            createI18n({ legacy: false, locale: 'en', messages }),
            createVuetify({ components: { VBtn, VSpacer, VTab, VTabs, VWindow, VWindowItem } }),
          ],
          stubs: {
            VContainer: container,
            VCard: container,
            VCardTitle: container,
            VCardSubtitle: container,
            VCardText: container,
            VCardActions: container,
            VAlert: container,
            VTextarea: true,
            VFileUpload: fileUpload,
            VIcon: true,
            VProgressCircular: true,
            VOvTable: table,
            VOvDialog: true,
            ModelsTab: { template: '<div data-tab-content="models" />' },
            CollectionsSection: true,
          },
        },
      },
    )
    wrappers.push(wrapper)
    await flushPromises()
    expect(wrapper.findAll('[role="tab"]').map((item) => item.text())).toEqual(labels)
    expect(wrapper.findAll('[role="tab"]')[0]!.attributes('aria-selected')).toBe('true')
    const content = {
      [en['knoba.sources']]: '.table',
      [en['knoba.settings']]: '[data-tab-content="models"]',
    }
    for (const label of labels.slice(1).flatMap((next) => [next, labels[0]!])) {
      const tab = wrapper.findAll('[role="tab"]').find((item) => item.text() === label)!
      await tab.trigger('click')
      await flushPromises()
      expect(tab.attributes('aria-selected')).toBe('true')
      for (const [contentLabel, selector] of Object.entries(content)) {
        expect(wrapper.find(selector).exists()).toBe(label === contentLabel)
      }
    }
    if (granted.includes('admin')) {
      const tab = (label: string) =>
        wrapper.findAll('[role="tab"]').find((item) => item.text() === label)!
      await tab(en['knoba.sources']).trigger('click')
      await flushPromises()
      wrapper
        .findAllComponents(CollectionPicker)
        .find((picker) => picker.props('label') === en['knoba.collection'])!
        .vm.$emit('update:modelValue', {
          id: 'collection',
          collectionName: 'General',
        })
      await flushPromises()
      const file = new File(['content'], 'document.txt', { type: 'text/plain' })
      wrapper.findComponent({ name: 'VFileUpload' }).vm.$emit('update:modelValue', [file])
      await flushPromises()
      await tab(en['knoba.settings']).trigger('click')
      await tab(en['knoba.sources']).trigger('click')
      await flushPromises()
      expect(post).toHaveBeenCalledExactlyOnceWith('/knoba/documents', file, {
        query: {
          fileName: 'document.txt',
          mimeType: 'text/plain',
          fileSize: 7,
          collectionId: 'collection',
        },
      })
    }
  })

  it.each(['en', 'de', 'fr'] as const)(
    'shows only the applicable chat warning in %s and refreshes it after search',
    async (locale) => {
      get.mockResolvedValueOnce(response({ ...ready, readyCount: 0, unindexedCount: 2 }))
      const wrapper = await setup(locale)
      expect(wrapper.text()).toContain(messages[locale]['knoba.noIndexedDocuments'])
      expect(wrapper.text()).not.toContain(messages[locale]['knoba.unindexedNotice'])
      expect(wrapper.findAll('[role="status"]')).toHaveLength(1)
      expect(wrapper.text()).not.toContain(messages[locale]['knoba.noResults'])
      await wrapper.find('textarea').setValue('question')
      post.mockResolvedValueOnce(response({ items: [] }))
      get.mockResolvedValueOnce(response({ ...ready, unindexedCount: 1 }))
      await click(wrapper, messages[locale]['knoba.search'])
      expect(wrapper.text()).toContain(messages[locale]['knoba.unindexedNotice'])
      expect(wrapper.text()).not.toContain(messages[locale]['knoba.noIndexedDocuments'])
      expect(wrapper.text()).toContain(messages[locale]['knoba.noResults'])
      expect(post).toHaveBeenCalledWith(
        '/knoba/search',
        { search: 'question', collectionId: generalCollectionId },
        expect.objectContaining({ query: { cursor: undefined, limit: 5 } }),
      )
      get.mockResolvedValueOnce(response(ready))
      await click(wrapper, 'search-tab')
      await click(wrapper, 'sources-tab')
      await click(wrapper, 'search-tab')
      expect(wrapper.text()).not.toContain(messages[locale]['knoba.unindexedNotice'])
      expect(wrapper.find('textarea').element.value).toBe('question')
      expect(wrapper.text()).toContain(messages[locale]['knoba.noResults'])
    },
  )

  it('shows no chat alert initially when all documents are indexed', async () => {
    const wrapper = await setup()
    expect(wrapper.findAll('[role="status"]')).toHaveLength(0)
  })

  it.each(['en', 'de', 'fr'] as const)(
    'previews cited text through the protected source endpoint in %s',
    async (locale) => {
      const wrapper = await setup(locale)
      const document = {
        id: 'chunk',
        documentId: 'document',
        collectionId: 'collection',
        collectionName: 'General',
        chunkIndex: 0,
        sourceOffset: 1,
        sourceLength: 15,
        content: 'Matched passage',
        fileName: 'source.txt',
        mimeType: 'application/msword',
        fileSize: 10,
        distance: 0.1,
        score: 0.016,
        position: 1,
      }
      post.mockResolvedValueOnce(response({ items: [document], rankingMethod: 'KEYWORD_RANK' }))
      await wrapper.find('textarea').setValue('question')
      await click(wrapper, messages[locale]['knoba.search'])
      get.mockResolvedValueOnce(response({ items: [{ text: 'Extracted source' }] }))
      searchTable(wrapper).vm.$emit('action', 'knoba.preview', [], document)
      await flushPromises()
      expect(get).toHaveBeenCalledWith('/knoba/documents/document/text', {
        signal: expect.any(AbortSignal),
      })
      expect(wrapper.find('.dialog').text()).toContain('Extracted source')
    },
  )

  it('does not offer source preview to chat-only users', async () => {
    roles.clear()
    roles.add('knowledge-search')
    const wrapper = await setup()
    post.mockResolvedValueOnce(response({ items: [], rankingMethod: 'KEYWORD_RANK' }))
    await wrapper.find('textarea').setValue('question')
    await click(wrapper, en['knoba.search'])
    const options = searchTable(wrapper).props('options') as OvTableOptions
    expect(JSON.stringify(options)).not.toContain('knoba.preview')
    expect(JSON.stringify(options)).not.toContain('knoba.downloadDocument')
    expect(get).not.toHaveBeenCalledWith('/knoba/documents/document/text')
  })

  it('forwards opaque cursors and shows highlighted matching passages', async () => {
    const wrapper = await setup()
    const document = {
      id: 'chunk',
      documentId: 'document',
      collectionId: 'collection',
      collectionName: 'General',
      chunkIndex: 0,
      sourceOffset: 1,
      sourceLength: 15,
      content: 'Matched passage',
      fileName: 'source.pdf',
      mimeType: 'application/pdf',
      fileSize: 10,
      distance: 0.1,
      score: 0.016,
      position: 1,
    }
    post.mockResolvedValueOnce(response({ items: [document], rankingMethod: 'KEYWORD_RANK' }))
    await wrapper.find('textarea').setValue('matched')
    await click(wrapper, en['knoba.search'])
    const options = searchTable(wrapper).props('options') as OvTableOptions
    const relevance = options.columns.find((column) => column.name === 'position')!
    expect(
      ['1', '2', '3', '4', '5'].map((rank) => OvFieldFormat(rank, relevance.format).text),
    ).toEqual(['★★★★★', '★★★★☆', '★★★☆☆', '★★☆☆☆', '★☆☆☆☆'])
    const page = { items: [document], rankingMethod: 'KEYWORD_RANK', nextCursor: 'opaque-next' }
    post.mockResolvedValueOnce(response(page))
    const complete = vi.fn<OvTableFetchRequest['complete']>()
    const signal = new AbortController().signal
    searchTable(wrapper).vm.$emit('fetch', { cursor: 'opaque-input', limit: 5, signal, complete })
    await flushPromises()
    expect(post).toHaveBeenLastCalledWith(
      '/knoba/search',
      { search: 'matched', collectionId: generalCollectionId },
      { query: { cursor: 'opaque-input', limit: 5 }, signal },
    )
    expect(complete).toHaveBeenCalledExactlyOnceWith(page)
    post.mockResolvedValueOnce(response({ items: [document], rankingMethod: 'KEYWORD_RANK' }))
    searchTable(wrapper).vm.$emit('action', 'knoba.matchingPassages', [], document)
    await flushPromises()
    expect(post).toHaveBeenLastCalledWith(
      '/knoba/search',
      { search: 'matched', collectionId: generalCollectionId, documentId: 'document' },
      { query: { limit: 100 }, signal: expect.any(AbortSignal) },
    )
    expect(wrapper.get('mark').text()).toBe('Matched')
  })

  it('ignores a superseded search even if its signal was not aborted', async () => {
    const wrapper = await setup()
    post.mockResolvedValueOnce(response({ items: [] }))
    await wrapper.find('textarea').setValue('matched')
    await click(wrapper, en['knoba.search'])

    const pending = Promise.withResolvers<HttpResponse<unknown>>()
    const oldComplete = vi.fn<OvTableFetchRequest['complete']>()
    post.mockReturnValueOnce(pending.promise)
    searchTable(wrapper).vm.$emit('fetch', {
      limit: 5,
      signal: new AbortController().signal,
      complete: oldComplete,
    })
    wrapper.getComponent(CollectionPicker).vm.$emit('update:modelValue', {
      id: 'ops',
      collectionName: 'Operations',
    })
    const document = {
      id: 'chunk',
      documentId: 'document',
      content: 'Matched passage',
      chunkIndex: 0,
      fileName: 'source.pdf',
      mimeType: 'application/pdf',
      fileSize: 10,
    }
    post.mockResolvedValueOnce(response({ items: [document], rankingMethod: 'KEYWORD_RANK' }))
    const latestComplete = vi.fn<OvTableFetchRequest['complete']>()
    searchTable(wrapper).vm.$emit('fetch', {
      limit: 5,
      signal: new AbortController().signal,
      complete: latestComplete,
    })
    await flushPromises()
    post.mockResolvedValueOnce(response({ items: [document], rankingMethod: 'KEYWORD_RANK' }))
    searchTable(wrapper).vm.$emit('action', 'knoba.matchingPassages', [], document)
    await flushPromises()
    expect(wrapper.get('mark').text()).toBe('Matched')

    pending.resolve(response({ items: [], rankingMethod: 'SEMANTIC_RANK' }))
    await flushPromises()

    expect(latestComplete).toHaveBeenCalledOnce()
    expect(oldComplete).not.toHaveBeenCalled()
    expect(wrapper.text()).not.toContain(en['knoba.noResults'])
    expect(wrapper.get('mark').text()).toBe('Matched')
    post.mockResolvedValueOnce(response({ items: [document], rankingMethod: 'KEYWORD_RANK' }))
    searchTable(wrapper).vm.$emit('action', 'knoba.matchingPassages', [], document)
    await flushPromises()
    expect(post).toHaveBeenLastCalledWith(
      '/knoba/search',
      { search: 'matched', collectionId: 'ops', documentId: 'document' },
      { query: { limit: 100 }, signal: expect.any(AbortSignal) },
    )
    expect(wrapper.get('mark').text()).toBe('Matched')
  })

  it('ignores a search cancelled after the HTTP response but before the action returns', async () => {
    const wrapper = await setup()
    post.mockResolvedValueOnce(response({ items: [{ id: 'chunk' }] }))
    await wrapper.find('textarea').setValue('question')
    await click(wrapper, en['knoba.search'])

    const controller = new AbortController()
    const complete = vi.fn<OvTableFetchRequest['complete']>()
    actionFinished.mockImplementationOnce(() => controller.abort())
    post.mockResolvedValueOnce(response({ items: [], rankingMethod: 'SEMANTIC_RANK' }))
    searchTable(wrapper).vm.$emit('fetch', { limit: 5, signal: controller.signal, complete })
    await flushPromises()

    expect(controller.signal.aborted).toBe(true)
    expect(complete).not.toHaveBeenCalled()
    expect(wrapper.text()).not.toContain(en['knoba.noResults'])
  })

  it('aborts an obsolete passage request without reporting its failure', async () => {
    const wrapper = await setup()
    post.mockResolvedValueOnce(response({ items: [] }))
    await wrapper.find('textarea').setValue('question')
    await click(wrapper, en['knoba.search'])
    const pending = Promise.withResolvers<HttpResponse<never>>()
    post.mockReturnValueOnce(pending.promise)
    searchTable(wrapper).vm.$emit('action', 'knoba.matchingPassages', [], {
      documentId: 'document',
      fileName: 'source.pdf',
      mimeType: 'application/pdf',
      fileSize: 10,
    })
    await flushPromises()
    const signal = post.mock.lastCall![2]!.signal!
    expect(signal.aborted).toBe(false)
    post.mockResolvedValueOnce(response({ items: [] }))
    await click(wrapper, en['knoba.search'])
    expect(signal.aborted).toBe(true)
    pending.resolve({ data: null, error: null, status: null, headers: null })
    await flushPromises()
    expect(notify).not.toHaveBeenCalled()
  })

  it('uses the displayed result collection for passages after a filter request fails', async () => {
    const wrapper = await setup()
    const document = {
      id: 'chunk',
      documentId: 'document',
      collectionId: 'ops',
      collectionName: 'Operations',
      chunkIndex: 0,
      sourceOffset: 1,
      sourceLength: 10,
      content: 'Result',
      fileName: 'source.pdf',
      mimeType: 'application/pdf',
      fileSize: 10,
      score: 0.1,
      position: 1,
    }
    post.mockResolvedValueOnce(response({ items: [], rankingMethod: 'KEYWORD_RANK' }))
    await wrapper.find('textarea').setValue('result')
    await click(wrapper, en['knoba.search'])
    const picker = wrapper.getComponent(CollectionPicker)
    picker.vm.$emit('update:modelValue', { id: 'ops', collectionName: 'Operations' })
    await flushPromises()
    post.mockResolvedValueOnce(response({ items: [document], rankingMethod: 'KEYWORD_RANK' }))
    searchTable(wrapper).vm.$emit('fetch', {
      limit: 5,
      signal: new AbortController().signal,
      complete: vi.fn<OvTableFetchRequest['complete']>(),
    })
    await flushPromises()
    picker.vm.$emit('update:modelValue', undefined)
    await flushPromises()
    post.mockRejectedValueOnce(new Error('Search failed'))
    searchTable(wrapper).vm.$emit('fetch', {
      limit: 5,
      signal: new AbortController().signal,
      complete: vi.fn<OvTableFetchRequest['complete']>(),
    })
    await flushPromises()
    post.mockResolvedValueOnce(response({ items: [document], rankingMethod: 'KEYWORD_RANK' }))
    searchTable(wrapper).vm.$emit('action', 'knoba.matchingPassages', [], document)
    await flushPromises()
    expect(post).toHaveBeenLastCalledWith(
      '/knoba/search',
      { search: 'result', collectionId: 'ops', documentId: 'document' },
      { query: { limit: 100 }, signal: expect.any(AbortSignal) },
    )
  })

  it('downloads the original through the existing protected endpoint', async () => {
    const wrapper = await setup()
    post.mockResolvedValueOnce(response({ items: [], rankingMethod: 'SEMANTIC_RANK' }))
    await wrapper.find('textarea').setValue('question')
    await click(wrapper, en['knoba.search'])
    searchTable(wrapper).vm.$emit('action', 'knoba.downloadDocument', [], {
      documentId: 'document',
      fileName: 'source.pdf',
      mimeType: 'application/pdf',
      fileSize: 10,
    })
    await flushPromises()
    expect(download).toHaveBeenCalledWith('/knoba/documents/document/download', 'source.pdf', {
      expectedSize: 10,
    })
  })

  it('validates document actions and keeps Sources busy during a download', async () => {
    const wrapper = await setup()
    await click(wrapper, 'sources-tab')
    const documents = wrapper.getComponent(SourcesTab).getComponent(table)
    documents.vm.$emit('action', 'knoba.preview', [], { id: 'doc', fileName: 'a', fileSize: 1 })
    await flushPromises()
    expect(notify).toHaveBeenCalledWith('knoba.previewFailed')
    documents.vm.$emit('action', 'knoba.downloadDocument', [], {
      id: 1,
      fileName: 'a',
      fileSize: 1,
    })
    await flushPromises()
    expect(notify).toHaveBeenCalledWith('knoba.documentsError')
    expect(download).not.toHaveBeenCalled()

    const pending = Promise.withResolvers<void>()
    download.mockReturnValueOnce(pending.promise)
    const document = { id: 'doc/1', fileName: 'a', fileSize: 1 }
    documents.vm.$emit('action', 'knoba.downloadDocument', [], document)
    documents.vm.$emit('action', 'knoba.downloadDocument', [], document)
    expect(download).toHaveBeenCalledOnce()
    expect(download).toHaveBeenCalledWith('/knoba/documents/doc%2F1/download', 'a', {
      expectedSize: 1,
    })
    pending.resolve()
    await flushPromises()
    documents.vm.$emit('action', 'knoba.downloadDocument', [], document)
    await flushPromises()
    expect(download).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['en', 'response'],
    ['de', 'missing-data'],
    ['fr', 'rejection'],
  ] as const)(
    'clears previous chat results while searching and after %s %s failures',
    async (locale, failure) => {
      const wrapper = await setup(locale)
      const previous: components['schemas']['KnobaSearchItemsItem'] = {
        id: 'previous',
        documentId: 'document',
        collectionId: 'collection',
        collectionName: 'General',
        chunkIndex: 0,
        sourceOffset: 1,
        sourceLength: 23,
        content: 'Previous search passage',
        fileName: 'previous.txt',
        mimeType: 'text/plain',
        distance: 0.1,
        score: 0.016,
        fileSize: 10,
        position: 1,
      }
      post.mockResolvedValueOnce(response({ items: [previous] }))
      await wrapper.find('textarea').setValue('first question')
      await click(wrapper, messages[locale]['knoba.search'])
      expect(wrapper.text()).toContain(previous.fileName)

      const pending = Promise.withResolvers<HttpResponse<never>>()
      post.mockReturnValueOnce(pending.promise)
      await wrapper.find('textarea').setValue('second question')
      await click(wrapper, messages[locale]['knoba.search'])
      expect(wrapper.text()).not.toContain(previous.fileName)
      expect(wrapper.text()).not.toContain(messages[locale]['knoba.noResults'])
      const error = Object.assign(new Error('Search failed'), {
        status: 500,
        request: '/knoba/search',
      })
      if (failure === 'rejection') {
        pending.reject(error)
      } else {
        pending.resolve({
          data: null,
          error: failure === 'response' ? error : null,
          status: failure === 'response' ? 500 : 200,
          headers: null,
        })
      }
      await flushPromises()
      expect(notify).toHaveBeenCalledOnce()
      expect(wrapper.text()).not.toContain(messages[locale]['knoba.noResults'])
      expect(wrapper.find('textarea').element.value).toBe('second question')

      post.mockResolvedValueOnce(
        response({ items: [{ ...previous, id: 'current', fileName: 'current.txt' }] }),
      )
      await click(wrapper, messages[locale]['knoba.search'])
      expect(wrapper.text()).toContain('current.txt')
      expect(wrapper.text()).not.toContain(previous.fileName)
      expect(notify).toHaveBeenCalledOnce()
    },
  )

  it.each([
    ['en', 'Indexing error', 'Make DOC_MODEL the active model and reindex all documents?'],
    [
      'de',
      'Indizierungsfehler',
      'DOC_MODEL als aktives Modell festlegen und alle Dokumente neu indizieren?',
    ],
    [
      'fr',
      "Erreur d'indexation",
      'Définir DOC_MODEL comme modèle actif et réindexer tous les documents ?',
    ],
  ] as const)('renders translated dialog text in %s', async (locale, errorTitle, confirmation) => {
    const wrapper = await setup(locale)
    await click(wrapper, 'sources-tab')
    wrapper.findComponent(table).vm.$emit('action', 'knoba.documentError', [], { error: 'failure' })
    await flushPromises()
    expect(wrapper.find('.dialog').text()).toContain(errorTitle)
    const component = await enterReindexing(wrapper)
    component.vm.$emit('action', 'knoba.startReindex', [], {
      modelName: 'DOC_MODEL',
      status: 'INSTALLED',
    })
    await flushPromises()
    expect(wrapper.findAll('.dialog').some((item) => item.text().includes(confirmation))).toBe(true)
  })

  it('loads only the tab allowed by the user role', async () => {
    roles.clear()
    roles.add('knowledge-read-all')
    const wrapper = await setup()
    expect(get).toHaveBeenCalled()
    expect(wrapper.findAllComponents(table)).toHaveLength(0)
  })

  it('does not poll, and reports status failures without treating them as an empty corpus', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    get.mockRejectedValueOnce(new Error('Offline'))
    const wrapper = await setup()
    expect(notify).toHaveBeenCalled()
    expect(wrapper.text()).not.toContain(en['knoba.noIndexedDocuments'])
    await vi.advanceTimersByTimeAsync(15000)
    expect(get).toHaveBeenCalledTimes(1)
  })

  it.each(['en', 'de', 'fr'] as const)(
    'groups document states and exposes failure details in %s',
    async (locale) => {
      const wrapper = await setup(locale)
      await click(wrapper, 'sources-tab')
      const component = wrapper.findComponent(table)
      const options = component.props('options') as OvTableOptions
      expect(options.canRefresh).toBe(true)
      const status = options.columns.find((column) => column.name === 'searchStatus')!
      for (const [state, expected] of [
        ['QUEUED', 'knoba.notIndexed'],
        ['FAILED', 'knoba.notIndexed'],
        ['NOT_INDEXED', 'knoba.notIndexed'],
        ['INDEXING', 'knoba.indexingStatus'],
        ['READY', 'knoba.indexed'],
      ] as const) {
        expect(OvFieldFormat(state, status.format).text).toBe(messages[locale][expected])
      }
      const action = status.actions![0]!
      expect(OvActionFormat(null, action)).toMatchObject({ hidden: true })
      expect(OvActionFormat('failure', action)).toMatchObject({
        icon: '$mdiAlert',
        size: 'x-small',
        color: 'warning',
      })
      const actions = options.columns.find((column) => column.name === 'actions')!.actions!
      expect(
        actions.find((item) => typeof item !== 'string' && item.name === 'knoba.retryDocument'),
      ).toMatchObject({
        format: { icon: '$mdiRedo' },
      })
      component.vm.$emit('action', 'knoba.documentError', [], { error: 'Embedding failed' })
      await flushPromises()
      expect(wrapper.find('.dialog').text()).toContain('Embedding failed')
      const cell = mount(
        {
          render: renderViewItem(
            'FAILED',
            status,
            { error: 'Embedding failed' },
            { items: [], t: (key) => messages[locale][key as keyof typeof en] ?? key },
          ),
        },
        {
          global: {
            stubs: {
              VChip: { template: '<span><slot /></span>' },
              VLabel: container,
              VBtn: {
                template: '<button :title="$attrs.title" :aria-label="$attrs[\'aria-label\']" />',
              },
              VIcon: true,
            },
          },
        },
      )
      expect(cell.text()).toContain(messages[locale]['knoba.notIndexed'])
      expect(cell.find('button').attributes('aria-label')).toBe(
        messages[locale]['knoba.documentError'],
      )
      cell.unmount()
    },
  )

  it.each(['en', 'de', 'fr'] as const)(
    'shows model error details from the status in %s',
    async (locale) => {
      const wrapper = await setup(locale)
      const component = await enterReindexing(wrapper)
      const options = component.props('options') as OvTableOptions
      expect(options.columns.some((column) => column.name === 'error')).toBe(false)
      const status = options.columns.find((column) => column.name === 'status')!
      const action = status.actions![0]!
      expect(OvActionFormat(null, action)).toMatchObject({ hidden: true })
      expect(OvActionFormat('', action)).toMatchObject({ hidden: true })
      expect(
        OvActionFormat(
          'failure',
          action,
          undefined,
          (key) => messages[locale][key as keyof typeof en] ?? key,
        ),
      ).toMatchObject({
        icon: '$mdiAlert',
        size: 'x-small',
        color: 'warning',
        title: messages[locale]['knoba.errorDetails'],
        'aria-label': messages[locale]['knoba.errorDetails'],
      })
      component.vm.$emit('action', 'knoba.errorDetails', [], { error: 'Installation failed' })
      await flushPromises()
      expect(wrapper.find('.dialog').text()).toContain(messages[locale]['knoba.errorDetails'])
      expect(wrapper.find('.dialog').text()).toContain('Installation failed')
    },
  )

  it('confirms reindexing, reports success, and prevents duplicate requests', async () => {
    const wrapper = await setup()
    const component = await enterReindexing(wrapper)
    expect(wrapper.findAllComponents(table)).toHaveLength(1)
    component.vm.$emit('action', 'knoba.startReindex', [], {
      modelName: 'DOC_MODEL',
      status: 'INSTALLED',
    })
    await flushPromises()
    expect(put).not.toHaveBeenCalled()
    get.mockResolvedValueOnce(response({ ...ready, reindexing: 1 }))
    await click(wrapper, 'confirm')
    expect(put).toHaveBeenCalledExactlyOnceWith('/knoba/models/active', { modelName: 'DOC_MODEL' })
    expect(success).toHaveBeenCalledWith('knoba.reindexRequested')
    expect(wrapper.text()).not.toContain('Reindexing is scheduled or in progress.')
    let actions = (component.props('options') as OvTableOptions).columns.find(
      (column) => column.name === 'actions',
    )!.actions!
    expect(OvActionFormat('INSTALLED', actions[0]!)).toMatchObject({ hidden: true })
    expect(refetch).toHaveBeenCalledOnce()
    get.mockResolvedValueOnce(response({ items: [], activeModel: 'DOC_MODEL' }))
    get.mockResolvedValueOnce(response(ready))
    component.vm.$emit('fetch', {
      limit: 5,
      signal: new AbortController().signal,
      complete: vi.fn<OvTableFetchRequest['complete']>(),
    })
    await flushPromises()
    expect(refetch).toHaveBeenCalledOnce()
    actions = (component.props('options') as OvTableOptions).columns.find(
      (column) => column.name === 'actions',
    )!.actions!
    expect(OvActionFormat('INSTALLED', actions[0]!)).not.toHaveProperty('hidden')
  })

  it('refreshes only the document table after upload', async () => {
    const wrapper = await setup()
    await click(wrapper, 'sources-tab')
    await selectUploadCollection(wrapper)
    const file = new File(['content'], 'document.txt', { type: 'text/plain' })
    wrapper.findComponent({ name: 'VFileUpload' }).vm.$emit('update:modelValue', [file])
    await flushPromises()
    expect(post).toHaveBeenCalledWith('/knoba/documents', file, {
      query: {
        fileName: 'document.txt',
        mimeType: 'text/plain',
        fileSize: 7,
        collectionId: 'collection',
      },
    })
    expect(refetch).toHaveBeenCalledExactlyOnceWith('first')
    expect(get).toHaveBeenCalledTimes(1)
  })

  it('uploads to General by default without requiring a collection selection', async () => {
    const wrapper = await setup()
    await click(wrapper, 'sources-tab')
    const file = new File(['content'], 'document.txt', { type: 'text/plain' })
    wrapper.findComponent({ name: 'VFileUpload' }).vm.$emit('update:modelValue', [file])
    await flushPromises()
    expect(post).toHaveBeenCalledWith('/knoba/documents', file, {
      query: {
        fileName: 'document.txt',
        mimeType: 'text/plain',
        fileSize: 7,
        collectionId: undefined,
      },
    })
  })

  it('accepts supported document extensions and rejects unsupported drops', async () => {
    const wrapper = await setup()
    await click(wrapper, 'sources-tab')
    await selectUploadCollection(wrapper)
    const pdf = new File(['content'], 'document.PDF')
    const image = new File(['content'], 'image.png', { type: 'image/png' })
    wrapper.findComponent({ name: 'VFileUpload' }).vm.$emit('update:modelValue', [pdf, image])
    await flushPromises()
    expect(post).toHaveBeenCalledExactlyOnceWith('/knoba/documents', pdf, {
      query: {
        fileName: 'document.PDF',
        mimeType: 'application/octet-stream',
        fileSize: 7,
        collectionId: 'collection',
      },
    })
    expect(notify).toHaveBeenCalledWith('errors.KNOBA_UNSUPPORTED_FILE_TYPE')
  })

  it('completes an upload when switching away from and back to Sources', async () => {
    const pending = Promise.withResolvers<HttpResponse<never>>()
    post.mockReturnValueOnce(pending.promise)
    const wrapper = await setup()
    await click(wrapper, 'sources-tab')
    await selectUploadCollection(wrapper)
    const file = new File(['content'], 'document.txt', { type: 'text/plain' })
    wrapper.findComponent({ name: 'VFileUpload' }).vm.$emit('update:modelValue', [file])
    await flushPromises()
    await click(wrapper, 'settings-tab')
    await click(wrapper, 'sources-tab')
    expect(post).toHaveBeenCalledExactlyOnceWith('/knoba/documents', file, {
      query: {
        fileName: 'document.txt',
        mimeType: 'text/plain',
        fileSize: 7,
        collectionId: 'collection',
      },
    })
    expect(refetch).not.toHaveBeenCalled()
    pending.resolve({ data: null, error: null, status: 204, headers: null })
    await flushPromises()
    expect(refetch).toHaveBeenCalledExactlyOnceWith('first')
  })

  it('reports a rejected reindex without success or unrelated refreshes', async () => {
    const wrapper = await setup()
    const component = await enterReindexing(wrapper)
    const error = Object.assign(new Error('Conflict'), {
      status: 409,
      request: '/knoba/models/active',
    })
    put.mockResolvedValueOnce({ data: null, error, status: 409, headers: null })
    component.vm.$emit('action', 'knoba.startReindex', [], {
      modelName: 'DOC_MODEL',
      status: 'INSTALLED',
    })
    await flushPromises()
    await click(wrapper, 'confirm')
    expect(notify).toHaveBeenCalledWith(error)
    expect(success).not.toHaveBeenCalled()
    expect(refetch).not.toHaveBeenCalled()
    expect(get).toHaveBeenCalledTimes(4)
  })

  it('marks the active model and refreshes only models and status after selection', async () => {
    const wrapper = await setup()
    const component = await enterReindexing(wrapper)
    const options = component.props('options') as OvTableOptions
    const model = options.columns.find((column) => column.name === 'modelName')!
    const active = options.columns.find((column) => column.name === 'activeModel')!
    expect(model.format).toBeUndefined()
    expect(active.key).toBe('modelName')
    expect(OvFieldFormat('DOC_MODEL', active.format).text).toBe('Active')
    expect(OvFieldFormat('OTHER_MODEL', active.format).text).toBe('')
    const actions = options.columns.find((column) => column.name === 'actions')!.actions!
    expect(OvActionFormat('INSTALL_QUEUED', actions[0]!)).toMatchObject({ hidden: true })
    expect(OvActionFormat('REINDEX_COMPLETE', actions[0]!)).not.toHaveProperty('hidden')
    component.vm.$emit('action', 'knoba.startReindex', [], {
      modelName: 'OTHER_MODEL',
      status: 'INSTALLED',
    })
    await flushPromises()
    expect(put).not.toHaveBeenCalled()
    await click(wrapper, 'confirm')
    expect(put).toHaveBeenCalledWith('/knoba/models/active', { modelName: 'OTHER_MODEL' })
    expect(refetch).toHaveBeenCalledOnce()
    expect(get).toHaveBeenLastCalledWith('/knoba/status')
  })

  it('only offers reindexing for installed models and blocks actions while indexing', async () => {
    const wrapper = await setup()
    const component = await enterReindexing(wrapper)
    let actions = (component.props('options') as OvTableOptions).columns.find(
      (column) => column.name === 'actions',
    )!.actions!
    for (const state of [
      'INSTALL_QUEUED',
      'INSTALL_RUNNING',
      'INSTALL_FAILED',
      'REINDEX_QUEUED',
      'REINDEX_RUNNING',
    ]) {
      expect(OvActionFormat(state, actions[0]!)).toMatchObject({ hidden: true })
    }
    for (const state of ['INSTALLED', 'REINDEX_COMPLETE', 'REINDEX_FAILED']) {
      expect(OvActionFormat(state, actions[0]!)).toMatchObject({ icon: '$mdiRedo' })
    }
    component.vm.$emit('action', 'knoba.startReindex', [], {
      modelName: 'QUEUED_MODEL',
      status: 'INSTALL_QUEUED',
    })
    await flushPromises()
    expect(put).not.toHaveBeenCalled()
    expect(notify).toHaveBeenCalledWith('knoba.modelSelectError')

    get.mockResolvedValueOnce(response({ items: [], activeModel: 'DOC_MODEL' }))
    get.mockResolvedValueOnce(response({ ...ready, indexingCount: 1 }))
    component.vm.$emit('fetch', {
      limit: 5,
      signal: new AbortController().signal,
      complete: vi.fn<OvTableFetchRequest['complete']>(),
    })
    await flushPromises()
    actions = (component.props('options') as OvTableOptions).columns.find(
      (column) => column.name === 'actions',
    )!.actions!
    expect(OvActionFormat('INSTALLED', actions[0]!)).toMatchObject({ hidden: true })
    component.vm.$emit('action', 'knoba.startReindex', [], {
      modelName: 'DOC_MODEL',
      status: 'INSTALLED',
    })
    await flushPromises()
    expect(put).not.toHaveBeenCalled()
  })

  it('does not allow reindexing when index status cannot be loaded', async () => {
    const wrapper = await setup()
    get.mockRejectedValueOnce(new Error('Status unavailable'))
    await click(wrapper, 'settings-tab')
    const component = wrapper.findComponent(table)
    const actions = (component.props('options') as OvTableOptions).columns.find(
      (column) => column.name === 'actions',
    )!.actions!
    expect(OvActionFormat('INSTALLED', actions[0]!)).toMatchObject({ hidden: true })
    component.vm.$emit('action', 'knoba.startReindex', [], {
      modelName: 'DOC_MODEL',
      status: 'INSTALLED',
    })
    await flushPromises()
    expect(put).not.toHaveBeenCalled()
    expect(notify).toHaveBeenCalled()
  })

  it.each(['en', 'de', 'fr'] as const)(
    'localizes catalog languages and installation states in %s',
    async (locale) => {
      const wrapper = await setup(locale)
      await click(wrapper, 'settings-tab')
      const installations = wrapper.findComponent(table)
      const active = (installations.props('options') as OvTableOptions).columns.find(
        (column) => column.name === 'activeModel',
      )!
      expect(active.label).toBe('knoba.activeModel')
      expect(OvFieldFormat('DOC_MODEL', active.format).text).toBe('')
      get.mockResolvedValueOnce(response({ items: [], activeModel: 'DOC_MODEL' }))
      installations.vm.$emit('fetch', {
        limit: 5,
        signal: new AbortController().signal,
        complete: vi.fn<OvTableFetchRequest['complete']>(),
      })
      await flushPromises()
      const activeAfterFetch = (installations.props('options') as OvTableOptions).columns.find(
        (column) => column.name === 'activeModel',
      )!
      expect(OvFieldFormat('DOC_MODEL', activeAfterFetch.format).text).toBe(
        messages[locale]['knoba.activeModel'],
      )
      expect(OvFieldFormat('OTHER_MODEL', activeAfterFetch.format).text).toBe('')
      const status = (installations.props('options') as OvTableOptions).columns.find(
        (column) => column.name === 'status',
      )!
      expect(OvFieldFormat('INSTALL_QUEUED', status.format).text).toBe(
        messages[locale]['knoba.installQueued'],
      )
      expect(OvFieldFormat('INSTALL_FAILED', status.format).text).toBe(
        messages[locale]['knoba.installFailed'],
      )
      for (const [state, key] of [
        ['INSTALL_RUNNING', 'knoba.installRunning'],
        ['INSTALLED', 'knoba.installComplete'],
        ['REINDEX_QUEUED', 'knoba.reindexQueued'],
        ['REINDEX_RUNNING', 'knoba.reindexRunning'],
        ['REINDEX_COMPLETE', 'knoba.reindexComplete'],
        ['REINDEX_FAILED', 'knoba.reindexFailed'],
      ] as const) {
        expect(OvFieldFormat(state, status.format).text).toBe(messages[locale][key])
      }
      installations.vm.$emit('action', 'knoba.installModel', [])
      await flushPromises()
      const cell = mount(
        { render: renderViewItem('DOC_MODEL', { ...activeAfterFetch, label: undefined }) },
        { global: { stubs: { VChip: { template: '<span><slot /></span>' } } } },
      )
      expect(cell.text()).toBe(messages[locale]['knoba.activeModel'])
      cell.unmount()
    },
  )

  it.each(['en', 'de', 'fr'] as const)(
    'searches and queues pinned Hugging Face models in %s',
    async (locale) => {
      const wrapper = await setup(locale)
      await click(wrapper, 'settings-tab')
      wrapper.findComponent(table).vm.$emit('action', 'knoba.installModel', [])
      await flushPromises()
      const search = wrapper.findAllComponents(table)[1]!
      const options = search.props('options') as OvTableOptions
      expect(options.search?.placeholder).toBe('knoba.searchModels')
      expect(options.expand?.items[0]?.label).toBe(messages[locale]['knoba.repository'])
      expect(wrapper.text()).toContain(messages[locale]['knoba.huggingFaceHint'])
      const byteLimit = options.expand?.items.find((item) => item.name === 'maxInputBytes')
      expect(byteLimit).toBeDefined()
      const page = {
        items: [
          {
            id: 'publisher/model@revision/models/mini.onnx',
            repository: 'publisher/model',
            revision: 'a'.repeat(40),
            modelPath: 'models/mini.onnx',
          },
        ],
        nextCursor: 'opaque',
        refreshedAt: '2026-01-01T12:00:00Z',
      }
      get.mockResolvedValueOnce(response(page))
      const complete = vi.fn<OvTableFetchRequest['complete']>()
      const signal = new AbortController().signal
      search.vm.$emit('fetch', { cursor: 'prior', limit: 5, search: 'mini', signal, complete })
      await flushPromises()
      expect(get).toHaveBeenCalledWith('/knoba/models/huggingface', {
        query: { cursor: 'prior', limit: 5, search: 'mini' },
        signal,
      })
      expect(complete).toHaveBeenCalledWith(page)
      expect(wrapper.text()).toContain(
        messages[locale]['knoba.catalogRefreshed'].replace(
          '{time}',
          new Date(page.refreshedAt).toLocaleString(locale, { timeZone: 'UTC' }) + ' UTC',
        ),
      )
      const open = vi.spyOn(window, 'open').mockImplementation(() => null)
      search.vm.$emit('action', 'knoba.viewModel', [], page.items[0])
      expect(open).toHaveBeenCalledWith(
        `https://huggingface.co/publisher/model/blob/${'a'.repeat(40)}/models/mini.onnx`,
        '_blank',
        'noopener,noreferrer',
      )
      open.mockRestore()
      search.vm.$emit('action', 'knoba.installModel', [], page.items[0])
      await flushPromises()
      expect(post).toHaveBeenCalledWith('/knoba/models/huggingface', {
        repository: 'publisher/model',
        revision: 'a'.repeat(40),
        path: 'models/mini.onnx',
      })
      wrapper.unmount()
      const fallback = mount(
        { render: renderViewItem(null, { ...byteLimit!, label: undefined }) },
        { global: { stubs: { VChip: { template: '<span><slot /></span>' } } } },
      )
      expect(fallback.text()).toBe(messages[locale]['knoba.modelInputDefault'])
      fallback.unmount()
      const published = mount(
        { render: renderViewItem(1024, { ...byteLimit!, label: undefined }) },
        { global: { stubs: { VChip: { template: '<span><slot /></span>' } } } },
      )
      expect(published.text()).toBe('1024')
      published.unmount()
    },
  )

  it('reports malformed Hugging Face search results without displaying them', async () => {
    const wrapper = await setup()
    await click(wrapper, 'settings-tab')
    wrapper.findComponent(table).vm.$emit('action', 'knoba.installModel', [])
    await flushPromises()
    get.mockResolvedValueOnce(
      response({ items: [{ id: 'missing-revision' }], refreshedAt: '2026-01-01T12:00:00Z' }),
    )
    const complete = vi.fn<OvTableFetchRequest['complete']>()
    wrapper.findAllComponents(table)[1]!.vm.$emit('fetch', {
      limit: 5,
      signal: new AbortController().signal,
      complete,
    })
    await flushPromises()
    expect(complete).toHaveBeenCalledWith(undefined)
    expect(notify).toHaveBeenCalled()
  })
})
