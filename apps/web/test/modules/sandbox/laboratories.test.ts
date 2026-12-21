import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent } from 'vue'
import { mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import Http from '@/modules/sandbox/pages/capabilities/http.vue'
import RateLimit from '@/modules/sandbox/pages/capabilities/rate-limit.vue'
import DragDrop from '@/modules/sandbox/pages/sandbox-dnd.vue'
import en from '@/modules/sandbox/i18n/en.json'

const slot = { template: '<div><slot /></div>' }
const button = defineComponent({
  props: ['disabled'],
  template: '<button :disabled="disabled"><slot /></button>',
})
const field = defineComponent({
  props: ['modelValue', 'label'],
  emits: ['update:modelValue'],
  template:
    '<input :aria-label="label" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
})
const stubs = {
  VContainer: slot,
  VRow: slot,
  VCol: slot,
  VCard: slot,
  VCardText: slot,
  VCardActions: slot,
  VCardItem: { props: ['title'], template: '<div>{{ title }}</div>' },
  VList: slot,
  VListItem: { props: ['title', 'subtitle'], template: '<div>{{ title }} {{ subtitle }}</div>' },
  VChip: slot,
  VAlert: slot,
  VBtn: button,
  VTextField: field,
  VProgressLinear: true,
}

beforeEach(() => vi.stubGlobal('definePage', vi.fn()))
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('sandbox laboratories', () => {
  it('actually refreshes a simulated expired token', async () => {
    const wrapper = mount(Http, {
      global: { stubs, plugins: [createI18n({ legacy: false, locale: 'en', messages: { en } })] },
    })
    const card = wrapper.findAll('div').find((element) => element.text() === 'Refresh token')!
    await card.element.parentElement!.querySelector('button')!.click()
    await vi.waitFor(() => {
      expect(wrapper.text()).toContain('Refreshes 1')
      expect(wrapper.text()).toContain('"status": 200')
    })
    wrapper.unmount()
  })

  it('isolates rate-limit buckets and expires a partial window', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const wrapper = mount(RateLimit, {
      global: { stubs, plugins: [createI18n({ legacy: false, locale: 'en', messages: { en } })] },
    })
    const failure = wrapper.findAll('button').find((item) => item.text() === 'Record failure')!
    await failure.trigger('click')
    expect(wrapper.text()).toContain('1 failed attempts')
    await wrapper.get('[aria-label="Subject"]').setValue('other')
    expect(wrapper.text()).toContain('0 failed attempts')
    await wrapper.get('[aria-label="Subject"]').setValue('admin')
    expect(wrapper.text()).toContain('1 failed attempts')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(wrapper.text()).toContain('0 failed attempts')
    await failure.trigger('click')
    expect(wrapper.text()).toContain('1 failed attempts')
    for (let attempt = 0; attempt < 4; attempt++) await failure.trigger('click')
    expect(wrapper.text()).toContain('Blocked for 60s')
    expect(failure.attributes('disabled')).toBeDefined()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(wrapper.text()).toContain('Accepting requests')
    wrapper.unmount()
  })

  it('moves cards between columns without dragging', async () => {
    const wrapper = mount(DragDrop, {
      global: { stubs, plugins: [createI18n({ legacy: false, locale: 'en', messages: { en } })] },
    })
    const previous = '[aria-label="Move Plan sprint to the previous column"]'
    const next = '[aria-label="Move Plan sprint to the next column"]'
    expect(wrapper.get(previous).attributes('disabled')).toBeDefined()
    await wrapper.get(next).trigger('click')
    expect(wrapper.get(previous).attributes('disabled')).toBeUndefined()
    await wrapper.get(previous).trigger('click')
    expect(wrapper.get(previous).attributes('disabled')).toBeDefined()
    wrapper.unmount()
  })
})
