import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import DocumentPreview from '@/modules/knoba/components/DocumentPreview.vue'
import VOvPreview from '@/components/content/VOvPreview.vue'
import en from '@/modules/knoba/i18n/en.json'

const { get, error } = vi.hoisted(() => ({
  get: vi.fn<
    (
      url: string,
      options?: { responseType?: string; signal?: AbortSignal },
    ) => Promise<{
      data: unknown
      error: Error | null
    }>
  >(),
  error: vi.fn<(reason: unknown) => void>(),
}))
vi.mock('@/capabilities/http', () => ({ useHttp: () => ({ get }) }))
vi.mock('@/capabilities/ui', () => ({
  useUi: () => ({
    action: async (_key: string, operation: () => Promise<unknown>) => {
      try {
        return { ok: true, data: await operation() }
      } catch (reason) {
        error(reason)
        return { ok: false }
      }
    },
  }),
}))

const dialog = {
  props: ['modelValue'],
  template: '<div v-if="modelValue"><slot name="content" /></div>',
}
const wrappers: ReturnType<typeof mount>[] = []
function setup(mimeType: string) {
  const wrapper = mount(DocumentPreview, {
    props: { modelValue: true, document: { id: 'doc/1', mimeType } },
    global: {
      plugins: [createI18n({ legacy: false, locale: 'en', messages: { en } })],
      stubs: { VOvDialog: dialog, VProgressCircular: true },
    },
  })
  wrappers.push(wrapper)
  return wrapper
}

afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount())
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  get.mockReset()
  error.mockReset()
})

describe('Knoba document preview', () => {
  it('previews supported originals using the protected download and revokes their URL on close', async () => {
    const create = vi.fn<(blob: Blob) => string>(() => 'blob:preview')
    const revoke = vi.fn<(url: string) => void>()
    vi.stubGlobal('URL', { createObjectURL: create, revokeObjectURL: revoke })
    get.mockResolvedValue({ data: new Blob(['hello']), error: null })
    const wrapper = setup('text/plain')
    await flushPromises()
    expect(get).toHaveBeenCalledWith('/knoba/documents/doc%2F1/download', {
      responseType: 'blob',
      signal: expect.any(AbortSignal),
    })
    expect(create.mock.calls[0]?.[0]).toMatchObject({ type: 'text/plain' })
    expect(wrapper.get('iframe').attributes('src')).toBe('blob:preview')
    expect(wrapper.get('iframe').attributes()).toHaveProperty('sandbox')
    await wrapper.setProps({ modelValue: false })
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:preview')
  })

  describe('app preview', () => {
    it('replaces and releases Blob URLs and renders text without interpreting HTML', async () => {
      let counter = 0
      const create = vi.fn<(blob: Blob) => string>(() => `blob:${++counter}`)
      const revoke = vi.fn<(url: string) => void>()
      vi.stubGlobal('URL', { createObjectURL: create, revokeObjectURL: revoke })
      const wrapper = mount(VOvPreview, {
        props: { modelValue: true, title: 'Preview', blob: new Blob(['one']) },
        global: { stubs: { VOvDialog: dialog, VProgressCircular: true } },
      })
      wrappers.push(wrapper)
      expect(wrapper.get('iframe').attributes('sandbox')).toBe('')
      await wrapper.setProps({ blob: new Blob(['two']) })
      expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:1')
      expect(wrapper.get('iframe').attributes('src')).toBe('blob:2')
      await wrapper.setProps({ blob: undefined, text: '<img src=x>' })
      expect(revoke).toHaveBeenLastCalledWith('blob:2')
      expect(wrapper.get('pre').text()).toBe('<img src=x>')
      expect(wrapper.find('img').exists()).toBe(false)
      await wrapper.setProps({ blob: new Blob(['three']) })
      wrapper.unmount()
      wrappers.pop()
      expect(revoke).toHaveBeenCalledTimes(3)
    })
  })

  it('uses extracted text for unsupported formats', async () => {
    get.mockResolvedValue({ data: { items: [{ text: 'Extracted' }] }, error: null })
    const wrapper = setup('application/msword')
    await flushPromises()
    expect(get).toHaveBeenCalledWith('/knoba/documents/doc%2F1/text', {
      signal: expect.any(AbortSignal),
    })
    expect(wrapper.text()).toContain('Extracted')
    expect(wrapper.find('iframe').exists()).toBe(false)
  })

  it('does not render a response received after the dialog is closed', async () => {
    const pending = Promise.withResolvers<{ data: Blob; error: null }>()
    const create = vi.fn<(blob: Blob) => string>(() => 'blob:preview')
    vi.stubGlobal('URL', {
      createObjectURL: create,
      revokeObjectURL: vi.fn<(url: string) => void>(),
    })
    get.mockReturnValue(pending.promise)
    const wrapper = setup('text/plain')
    await wrapper.setProps({ modelValue: false })
    pending.resolve({ data: new Blob(['late']), error: null })
    await flushPromises()
    expect(create).not.toHaveBeenCalled()
    expect(wrapper.find('iframe').exists()).toBe(false)
  })

  it.each(['text/plain', 'application/msword'])(
    'aborts a pending %s preview on close without reporting an error',
    async (mimeType) => {
      const pending = Promise.withResolvers<{ data: null; error: Error }>()
      get.mockReturnValue(pending.promise)
      const wrapper = setup(mimeType)
      const signal = get.mock.calls[0]![1]!.signal!
      expect(signal.aborted).toBe(false)

      await wrapper.setProps({ modelValue: false })
      expect(signal.aborted).toBe(true)
      pending.resolve({ data: null, error: new Error('Aborted') })
      await flushPromises()
      expect(error).not.toHaveBeenCalled()
      expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    },
  )

  it('aborts the previous preview when the document changes', async () => {
    const pending = Promise.withResolvers<{ data: null; error: Error }>()
    get.mockReturnValueOnce(pending.promise)
    get.mockResolvedValueOnce({ data: { items: [{ text: 'New document' }] }, error: null })
    const wrapper = setup('application/msword')
    const signal = get.mock.calls[0]![1]!.signal!

    await wrapper.setProps({ document: { id: 'new', mimeType: 'application/msword' } })
    expect(signal.aborted).toBe(true)
    pending.resolve({ data: null, error: new Error('Aborted') })
    await flushPromises()
    expect(wrapper.text()).toContain('New document')
    expect(error).not.toHaveBeenCalled()
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
  })

  it('aborts a pending preview on unmount', async () => {
    const pending = Promise.withResolvers<{ data: null; error: Error }>()
    get.mockReturnValue(pending.promise)
    const wrapper = setup('application/msword')
    const signal = get.mock.calls[0]![1]!.signal!

    wrapper.unmount()
    wrappers.pop()
    expect(signal.aborted).toBe(true)
    pending.resolve({ data: null, error: new Error('Aborted') })
    await flushPromises()
    expect(error).not.toHaveBeenCalled()
  })

  it('reports preview failures and closes the dialog', async () => {
    get.mockResolvedValue({ data: null, error: new Error('Forbidden') })
    const wrapper = setup('application/msword')
    await flushPromises()
    expect(error).toHaveBeenCalledOnce()
    expect(wrapper.emitted('update:modelValue')?.[0]).toEqual([false])
  })
})
