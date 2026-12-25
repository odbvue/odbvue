import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, ref } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import Knoba from '@/modules/knoba/pages/index.vue'
import en from '@/modules/knoba/i18n/en.json'
import de from '@/modules/knoba/i18n/de.json'
import fr from '@/modules/knoba/i18n/fr.json'
import type { components } from '@/api/openapi.generated'
import type { HttpClient, HttpResponse } from '@/capabilities/http'
import type { OvTableFetchRequest, OvTableOptions } from '@/components/api'

const { get, post, notify } = vi.hoisted(() => ({
  get: vi.fn<HttpClient['get']>(),
  post: vi.fn<HttpClient['post']>(),
  notify: vi.fn<(error: unknown) => void>(),
}))
vi.mock('@/capabilities/auth', () => ({
  useAuth: () => ({ authenticated: ref(true), hasRole: (role: string) => role === 'admin' }),
}))
vi.mock('@/capabilities/http', () => ({ useHttp: () => ({ get, post }) }))
vi.mock('@/capabilities/ui', () => ({
  useUi: () => ({
    success: vi.fn<(message: string) => void>(),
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
  template:
    '<div><span v-for="column in options.columns" :key="column.name">{{ $t(column.label || column.name) }}</span></div>',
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
        VTabs: container,
        VTab: container,
        VWindow: container,
        VWindowItem: container,
        VCard: container,
        VCardTitle: container,
        VCardSubtitle: container,
        VCardText: container,
        VAlert: { template: '<div role="status"><slot /></div>' },
        VTextarea: true,
        VTextField: true,
        VFileInput: true,
        VBtn: {
          props: ['disabled', 'loading'],
          template: '<button :disabled="disabled"><slot /></button>',
        },
        VOvTable: table,
      },
    },
  })
  wrappers.push(wrapper)
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  vi.stubGlobal('definePage', vi.fn())
  get.mockReset().mockResolvedValue(response(ready))
  post.mockReset().mockResolvedValue(response({ id: 'batch', count: 1 }))
  refetch.mockReset().mockResolvedValue(true)
  notify.mockReset()
})
afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount())
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Knoba indexing feedback', () => {
  it.each(['en', 'de', 'fr'] as const)(
    'renders reindexing warnings and job output labels in %s',
    async (locale) => {
      get.mockResolvedValueOnce(
        response({
          ...ready,
          queuedCount: 2,
          indexingCount: 1,
          failedCount: 1,
          unindexedCount: 4,
          reindexing: 1,
        }),
      )
      const wrapper = await setup(locale)
      const catalog = messages[locale]
      expect(wrapper.find('[aria-live="polite"]').text()).toContain(
        catalog['knoba.reindexingNotice'],
      )
      expect(wrapper.text()).toContain(
        catalog['knoba.unindexedNotice']
          .replace('{unindexedCount}', '4')
          .replace('{failedCount}', '1')
          .replace('{readyCount}', '5'),
      )
      expect(wrapper.text()).toContain(catalog['knoba.output'])
      expect(
        wrapper
          .findAll('button')
          .find((button) => button.text() === catalog['knoba.startReindex'])!
          .attributes('disabled'),
      ).toBeDefined()
      const options = wrapper.findAllComponents(table)[0]!.props('options') as OvTableOptions
      expect(options.search?.placeholder).toBe('knoba.searchDocuments')
      const status = options.columns.find((column) => column.name === 'status')!
      expect(status.format).toContainEqual({
        rules: { type: 'equals', params: 'INDEXING' },
        text: catalog['knoba.state.INDEXING'],
      })
    },
  )

  it('distinguishes unavailable status from an empty knowledge base and allows retrying', async () => {
    get.mockRejectedValueOnce(new Error('Offline'))
    const wrapper = await setup()
    expect(wrapper.text()).toContain(en['knoba.statusUnavailable'])
    expect(wrapper.text()).not.toContain(en['knoba.noIndexedDocuments'])
    const start = () =>
      wrapper.findAll('button').find((button) => button.text() === en['knoba.startReindex'])!
    expect(start().attributes('disabled')).toBeDefined()
    get.mockResolvedValueOnce(response({ ...ready, readyCount: 0 }))
    await wrapper
      .findAll('button')
      .find((button) => button.text() === en['knoba.refresh'])!
      .trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain(en['knoba.noIndexedDocuments'])
    expect(wrapper.text()).not.toContain(en['knoba.statusUnavailable'])
    expect(start().attributes('disabled')).toBeUndefined()
  })

  it('refreshes pending work until completion and stops polling after unmount', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    get.mockResolvedValueOnce(response({ ...ready, queuedCount: 1, unindexedCount: 1 }))
    const wrapper = await setup()
    expect(wrapper.text()).toContain('1 queued')
    get.mockResolvedValueOnce(response(ready))
    await vi.advanceTimersByTimeAsync(5000)
    await flushPromises()
    expect(wrapper.text()).not.toContain(en['knoba.unindexedNotice'])
    expect(wrapper.find('[aria-live="polite"]').text()).not.toContain('queued')
    expect(refetch).toHaveBeenCalledTimes(2)
    expect(get).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(5000)
    expect(get).toHaveBeenCalledTimes(2)
    const signal = get.mock.calls[0]![1]!.signal!
    wrapper.unmount()
    wrappers.pop()
    expect(signal.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('preserves a rejected reindex error and does not refresh tables as if it succeeded', async () => {
    const wrapper = await setup()
    const error = Object.assign(new Error('Conflict'), {
      status: 409,
      request: '/knoba/reindex',
      problem: { code: 'KNOBA_REINDEX_ACTIVE' },
    })
    post.mockResolvedValueOnce({ data: null, error, status: 409, headers: null })
    await wrapper
      .findAll('button')
      .find((button) => button.text() === en['knoba.startReindex'])!
      .trigger('click')
    await flushPromises()
    expect(notify).toHaveBeenCalledWith(error)
    expect(refetch).not.toHaveBeenCalled()
    expect(get).toHaveBeenCalledTimes(1)
  })

  it('forwards opaque cursors, search and job output without changing the server page', async () => {
    const wrapper = await setup()
    const tables = wrapper.findAllComponents(table)
    const { signal } = new AbortController()
    for (const [component, path, page] of [
      [tables[0]!, '/knoba/documents', { items: [], nextCursor: 'documents-next' }],
      [
        tables[2]!,
        '/knoba/jobs',
        { items: [{ id: 'job', output: 'Embedding failed.\nBacktrace' }], nextCursor: 'jobs-next' },
      ],
    ] as const) {
      const complete = vi.fn<OvTableFetchRequest['complete']>()
      get.mockResolvedValueOnce(response(page))
      component.vm.$emit('fetch', {
        cursor: 'opaque',
        limit: 5,
        search: 'needle',
        signal,
        complete,
      })
      await flushPromises()
      expect(get).toHaveBeenLastCalledWith(path, {
        query:
          path === '/knoba/documents'
            ? { cursor: 'opaque', limit: 5, search: 'needle' }
            : { cursor: 'opaque', limit: 5 },
        signal,
      })
      expect(complete).toHaveBeenCalledExactlyOnceWith(page)
    }
  })
})
