import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, ref } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import Knoba from '@/modules/knoba/pages/index.vue'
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

const { get, post, put, notify, success, roles } = vi.hoisted(() => ({
  get: vi.fn<HttpClient['get']>(),
  post: vi.fn<HttpClient['post']>(),
  put: vi.fn<HttpClient['put']>(),
  notify: vi.fn<(error: unknown) => void>(),
  success: vi.fn<(message: string) => void>(),
  roles: new Set<string>(),
}))
vi.mock('@/capabilities/auth', () => ({
  useAuth: () => ({ authenticated: ref(true), hasRole: (role: string) => roles.has(role) }),
}))
vi.mock('@/capabilities/http', () => ({ useHttp: () => ({ get, post, put }) }))
vi.mock('@/capabilities/ui', () => ({
  useUi: () => ({
    success,
    error: notify,
    action: async (_key: string, run: () => Promise<unknown>) => {
      try {
        return { ok: true, data: await run() }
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
  setup(_props, { expose }) {
    expose({ fetch: refetch })
  },
  template: '<div class="table"></div>',
})
const tabs = defineComponent({
  emits: ['update:modelValue'],
  template: `<div><button @click="$emit('update:modelValue', 'chat')">chat-tab</button>
    <button @click="$emit('update:modelValue', 'sources')">sources-tab</button>
    <button @click="$emit('update:modelValue', 'settings')">settings-tab</button><slot /></div>`,
})
const dialog = defineComponent({
  props: ['modelValue', 'content', 'title'],
  emits: ['submit', 'update:modelValue'],
  template:
    '<div v-if="modelValue" class="dialog">{{ title }} {{ content }}<button @click="$emit(\'submit\')">confirm</button></div>',
})
const textarea = defineComponent({
  props: ['modelValue'],
  emits: ['update:modelValue'],
  template:
    '<textarea :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
})
const container = { template: '<div><slot /></div>' }
const messages = { en, de, fr }
const wrappers: ReturnType<typeof mount>[] = []

async function setup(locale: keyof typeof messages = 'en') {
  const wrapper = mount(Knoba, {
    global: {
      plugins: [createI18n({ legacy: false, locale, messages })],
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
        VAlert: { template: '<div role="status"><slot /></div>' },
        VTextarea: textarea,
        VTextField: true,
        VFileInput: true,
        VBtn: {
          props: ['disabled', 'loading'],
          template: '<button :disabled="disabled"><slot /></button>',
        },
        VOvTable: table,
        VOvDialog: dialog,
      },
    },
  })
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

beforeEach(() => {
  vi.stubGlobal('definePage', vi.fn())
  roles.clear()
  roles.add('admin')
  get.mockReset().mockResolvedValue(response(ready))
  post.mockReset().mockResolvedValue(response({ id: 'batch', count: 1 }))
  put.mockReset().mockResolvedValue(response({ jobId: 'batch' }))
  refetch.mockReset().mockResolvedValue(true)
  notify.mockReset()
  success.mockReset()
})
afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount())
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Knoba indexing feedback', () => {
  it.each(['en', 'de', 'fr'] as const)(
    'shows only the applicable chat warning in %s and refreshes it after search',
    async (locale) => {
      get.mockResolvedValueOnce(response({ ...ready, readyCount: 0, unindexedCount: 2 }))
      const wrapper = await setup(locale)
      expect(wrapper.text()).toContain(messages[locale]['knoba.noIndexedDocuments'])
      expect(wrapper.text()).not.toContain(messages[locale]['knoba.unindexedNotice'])
      await wrapper.find('textarea').setValue('question')
      post.mockResolvedValueOnce(response({ items: [] }))
      get.mockResolvedValueOnce(response({ ...ready, unindexedCount: 1 }))
      await click(wrapper, messages[locale]['knoba.ask'])
      expect(wrapper.text()).toContain(messages[locale]['knoba.unindexedNotice'])
      expect(wrapper.text()).not.toContain(messages[locale]['knoba.noIndexedDocuments'])
      expect(post).toHaveBeenCalledWith('/knoba/chat/search', { question: 'question', limit: 5 })
      get.mockResolvedValueOnce(response(ready))
      await click(wrapper, 'chat-tab')
      await click(wrapper, 'sources-tab')
      await click(wrapper, 'chat-tab')
      expect(wrapper.text()).not.toContain(messages[locale]['knoba.unindexedNotice'])
    },
  )

  it.each([
    ['en', 'Indexing error', 'Reindex all documents using the selected model?'],
    ['de', 'Indizierungsfehler', 'Alle Dokumente mit dem ausgewählten Modell neu indizieren?'],
    ['fr', "Erreur d'indexation", 'Réindexer tous les documents avec le modèle sélectionné ?'],
  ] as const)('renders translated dialog text in %s', async (locale, errorTitle, confirmation) => {
    const wrapper = await setup(locale)
    await click(wrapper, 'sources-tab')
    wrapper.findComponent(table).vm.$emit('action', 'knoba.documentError', [], { error: 'failure' })
    await flushPromises()
    expect(wrapper.find('.dialog').text()).toContain(errorTitle)
    await click(wrapper, 'settings-tab')
    await click(wrapper, messages[locale]['knoba.startReindex'])
    expect(wrapper.findAll('.dialog').some((item) => item.text().includes(confirmation))).toBe(true)
  })

  it('loads only the tab allowed by the user role', async () => {
    roles.clear()
    roles.add('knowledge-sources')
    const wrapper = await setup()
    expect(get).not.toHaveBeenCalled()
    expect(wrapper.findAllComponents(table)).toHaveLength(1)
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
      expect(OvActionFormat('failure', action)).toMatchObject({ icon: '$mdiAlertCircleOutline' })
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

  it('confirms reindexing, reports success, and prevents duplicate requests', async () => {
    const wrapper = await setup()
    await click(wrapper, 'settings-tab')
    expect(wrapper.findAllComponents(table)).toHaveLength(1)
    await click(wrapper, en['knoba.startReindex'])
    expect(post).not.toHaveBeenCalled()
    get.mockResolvedValueOnce(response({ ...ready, reindexing: 1 }))
    await click(wrapper, 'confirm')
    expect(post).toHaveBeenCalledExactlyOnceWith('/knoba/reindex')
    expect(success).toHaveBeenCalledWith('knoba.reindexRequested')
    expect(wrapper.text()).toContain(en['knoba.reindexPending'])
    expect(
      wrapper
        .findAll('button')
        .find((button) => button.text() === en['knoba.startReindex'])!
        .attributes('disabled'),
    ).toBeDefined()
    expect(refetch).not.toHaveBeenCalled()
    get.mockResolvedValueOnce(response(ready))
    await click(wrapper, en['knoba.refresh'])
    expect(wrapper.text()).not.toContain(en['knoba.reindexPending'])
    expect(refetch).not.toHaveBeenCalled()
    expect(
      wrapper
        .findAll('button')
        .find((button) => button.text() === en['knoba.startReindex'])!
        .attributes('disabled'),
    ).toBeUndefined()
  })

  it('refreshes only the document table after upload', async () => {
    const wrapper = await setup()
    await click(wrapper, 'sources-tab')
    const file = new File(['content'], 'document.txt', { type: 'text/plain' })
    wrapper.findComponent({ name: 'VFileInput' }).vm.$emit('update:modelValue', [file])
    await flushPromises()
    await click(wrapper, en['knoba.upload'])
    expect(post).toHaveBeenCalledWith('/knoba/documents', file, {
      query: { fileName: 'document.txt', mimeType: 'text/plain', fileSize: 7 },
    })
    expect(refetch).toHaveBeenCalledExactlyOnceWith('first')
    expect(get).toHaveBeenCalledTimes(1)
  })

  it('reports a rejected reindex without success or unrelated refreshes', async () => {
    const wrapper = await setup()
    await click(wrapper, 'settings-tab')
    const error = Object.assign(new Error('Conflict'), { status: 409, request: '/knoba/reindex' })
    post.mockResolvedValueOnce({ data: null, error, status: 409, headers: null })
    await click(wrapper, en['knoba.startReindex'])
    await click(wrapper, 'confirm')
    expect(notify).toHaveBeenCalledWith(error)
    expect(success).not.toHaveBeenCalled()
    expect(refetch).not.toHaveBeenCalled()
    expect(get).toHaveBeenCalledTimes(2)
  })

  it('marks the active model and refreshes only models and status after selection', async () => {
    const wrapper = await setup()
    await click(wrapper, 'settings-tab')
    const component = wrapper.findComponent(table)
    get.mockResolvedValueOnce(response({ items: [], activeModel: 'DOC_MODEL' }))
    component.vm.$emit('fetch', {
      limit: 5,
      signal: new AbortController().signal,
      complete: vi.fn<OvTableFetchRequest['complete']>(),
    })
    await flushPromises()
    const options = component.props('options') as OvTableOptions
    const model = options.columns.find((column) => column.name === 'modelName')!
    expect(OvFieldFormat('DOC_MODEL', model.format).text).toBe('DOC_MODEL (Active)')
    const actions = options.columns.find((column) => column.name === 'actions')!.actions!
    expect(OvActionFormat('DOC_MODEL', actions[0]!)).toMatchObject({ hidden: true })
    expect(OvActionFormat('OTHER_MODEL', actions[0]!)).not.toHaveProperty('hidden')
    component.vm.$emit('action', 'knoba.selectModel', [], { modelName: 'OTHER_MODEL' })
    await flushPromises()
    expect(put).toHaveBeenCalledWith('/knoba/models/active', { modelName: 'OTHER_MODEL' })
    expect(refetch).toHaveBeenCalledOnce()
    expect(get).toHaveBeenLastCalledWith('/knoba/status')
  })
})
