import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, ref } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import Audit from '@/modules/sandbox/pages/capabilities/audit.vue'
import Storage from '@/modules/sandbox/pages/capabilities/storage.vue'
import en from '@/modules/sandbox/i18n/en.json'
import de from '@/modules/sandbox/i18n/de.json'
import fr from '@/modules/sandbox/i18n/fr.json'
import { OvFieldFormat } from '@/components/api'
import type { OvTableFetchRequest, OvTableOptions } from '@/components/api'

const authenticated = ref(true)
const get = vi.fn<(url: string) => Promise<{ data: unknown; error: Error | null }>>()
const remove = vi.fn<(url: string) => Promise<{ error: Error | null }>>()
const download =
  vi.fn<(url: string, fileName: string, options: { expectedSize: number }) => Promise<void>>()
const upload = vi.fn<
  (
    url: string,
    file: File,
    options: { meta: object },
  ) => Promise<{
    data: { id: string } | null
    error: Error | null
  }>
>()
const fetch = vi.fn<(page: string) => Promise<boolean>>()
vi.mock('@/capabilities/auth', () => ({
  useAuth: () => ({ authenticated }),
}))
vi.mock('@/capabilities/http', () => ({
  useHttp: () => ({ get, delete: remove, download, upload }),
}))

const slot = { template: '<div><slot /></div>' }
const button = defineComponent({
  props: ['disabled'],
  template: '<button :disabled="disabled"><slot /></button>',
})
const table = defineComponent({
  props: ['options'],
  emits: ['fetch', 'action'],
  setup(_props, { expose }) {
    expose({ fetch })
  },
  template: '<div />',
})
const stubs = {
  VContainer: slot,
  VRow: slot,
  VCol: slot,
  VChip: slot,
  VCard: slot,
  VCardText: slot,
  VCardActions: slot,
  VTable: { template: '<table><slot /></table>' },
  VBtn: button,
  VTextField: true,
  VFileInput: true,
  VTooltip: { template: '<div><slot name="activator" :props="{}" /></div>' },
  VDialog: true,
  VAlert: true,
  VOvTable: table,
}

describe('sandbox camelCase service responses', () => {
  beforeEach(() => {
    vi.stubGlobal('definePage', vi.fn())
    authenticated.value = true
    get.mockReset()
    remove.mockReset()
    download.mockReset()
    upload.mockReset()
    fetch.mockReset().mockResolvedValue(true)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('forwards opaque audit pages to the shared table', async () => {
    const timestamp = '2026-11-11T02:20:28.268282Z'
    const page = {
      nextCursor: 'opaque-audit-next',
      items: [
        {
          id: 'audit-id',
          observedTimestamp: timestamp,
          eventTimestamp: timestamp,
          severityText: 'WARN',
          body: 'Sandbox audit sample',
          attributes: '{"service.name":"myatp"}',
        },
      ],
    }
    get.mockResolvedValue({
      data: page,
      error: null,
    })
    const i18n = createI18n({ legacy: false, locale: 'en', messages: { en, de, fr } })
    const wrapper = mount(Audit, { global: { stubs, plugins: [i18n] } })
    const complete = vi.fn<OvTableFetchRequest['complete']>()
    const { signal } = new AbortController()
    wrapper
      .findComponent(table)
      .vm.$emit('fetch', { cursor: 'opaque-cursor', limit: 5, signal, complete })
    await flushPromises()
    expect(get).toHaveBeenCalledWith('/sandbox/audit', {
      query: { cursor: 'opaque-cursor', limit: 5 },
      signal,
    })
    expect(complete).toHaveBeenCalledExactlyOnceWith(page)
    wrapper.unmount()
  })

  it('renders storage metadata directly and preserves keyset pagination', async () => {
    const timestamp = '2026-11-11T02:20:28Z'
    const page = {
      nextCursor: 'opaque-file-cursor',
      items: ['DB', 'S3'].map((backend, index) => ({
        id: `file-${index}`,
        fileName: `report-${index}.pdf`,
        mimeType: 'application/pdf',
        fileSize: 2048,
        backend,
        createdAt: timestamp,
        meta: {},
      })),
    }
    get.mockResolvedValueOnce({ data: page, error: null })
    const i18n = createI18n({ legacy: false, locale: 'en', messages: { en, de, fr } })
    const wrapper = mount(Storage, { global: { stubs, plugins: [i18n] } })
    const component = wrapper.findComponent(table)
    const complete = vi.fn<OvTableFetchRequest['complete']>()
    const { signal } = new AbortController()
    component.vm.$emit('fetch', { cursor: 'opaque-cursor', limit: 5, signal, complete })
    await flushPromises()
    expect(get).toHaveBeenCalledWith('/sandbox/storage', {
      query: { cursor: 'opaque-cursor', limit: 5 },
      signal,
    })
    expect(complete).toHaveBeenCalledExactlyOnceWith(page)
    const location = (component.props('options') as OvTableOptions).columns.find(
      (column) => column.name === 'backend',
    )!
    expect(location.label).toBe('sandbox.storageLocation')
    expect(location.format).toEqual([
      { rules: { type: 'equals', params: 'DB' }, text: 'Database' },
      { rules: { type: 'equals', params: 'S3' }, text: 'S3' },
    ])
    expect(OvFieldFormat('DB', location.format).text).toBe('Database')
    expect(OvFieldFormat('S3', location.format).text).toBe('S3')
    i18n.global.locale.value = 'de'
    await flushPromises()
    const german = (component.props('options') as OvTableOptions).columns.find(
      (column) => column.name === 'backend',
    )!
    expect(german.format).toEqual([
      { rules: { type: 'equals', params: 'DB' }, text: 'Datenbank' },
      { rules: { type: 'equals', params: 'S3' }, text: 'S3' },
    ])
    i18n.global.locale.value = 'fr'
    await flushPromises()
    const french = (component.props('options') as OvTableOptions).columns.find(
      (column) => column.name === 'backend',
    )!
    expect(OvFieldFormat('DB', french.format).text).toBe('Base de données')
    wrapper.unmount()
  })

  it('keeps download and confirmed deletion working through table actions', async () => {
    const i18n = createI18n({ legacy: false, locale: 'en', messages: { en } })
    const wrapper = mount(Storage, {
      global: {
        plugins: [i18n],
        stubs: {
          ...stubs,
          VDialog: { props: ['modelValue'], template: '<div v-if="modelValue"><slot /></div>' },
          VCard: slot,
          VCardText: slot,
          VCardActions: slot,
        },
      },
    })
    const component = wrapper.findComponent(table)
    const item = { id: 'id/1', fileName: 'report.pdf', fileSize: 2048, backend: 'S3' }
    component.vm.$emit('action', 'sandbox.storageDownload', [], item)
    await flushPromises()
    expect(download).toHaveBeenCalledWith('/sandbox/storage/id%2F1', 'report.pdf', {
      expectedSize: 2048,
    })
    component.vm.$emit('action', 'sandbox.storageDeleteFile', [], item)
    await flushPromises()
    expect(remove).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('report.pdf')
    remove.mockResolvedValueOnce({ error: new Error('failed') })
    await wrapper
      .findAll('button')
      .find((candidate) => candidate.text() === 'Delete')!
      .trigger('click')
    await flushPromises()
    expect(fetch).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('report.pdf')
    remove.mockResolvedValueOnce({ error: null })
    await wrapper
      .findAll('button')
      .find((candidate) => candidate.text() === 'Delete')!
      .trigger('click')
    await flushPromises()
    expect(remove).toHaveBeenLastCalledWith('/sandbox/storage/id%2F1')
    expect(fetch).toHaveBeenCalledExactlyOnceWith('first')
    expect(wrapper.text()).not.toContain('report.pdf')
    wrapper.unmount()
  })

  it('refreshes after a successful upload but not a failed one', async () => {
    const i18n = createI18n({ legacy: false, locale: 'en', messages: { en } })
    const fileInput = defineComponent({
      props: ['modelValue'],
      emits: ['update:modelValue'],
      template: '<div />',
    })
    const wrapper = mount(Storage, {
      global: { plugins: [i18n], stubs: { ...stubs, VFileInput: fileInput } },
    })
    const selected = new File(['hello'], 'sample.txt', { type: 'text/plain' })
    wrapper.findComponent(fileInput).vm.$emit('update:modelValue', selected)
    await flushPromises()
    upload.mockResolvedValueOnce({ data: null, error: new Error('failed') })
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(fetch).not.toHaveBeenCalled()
    upload.mockResolvedValueOnce({ data: { id: 'id' }, error: null })
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(upload).toHaveBeenLastCalledWith('/sandbox/storage', selected, { meta: {} })
    expect(fetch).toHaveBeenCalledExactlyOnceWith('first')
    wrapper.unmount()
  })
})
