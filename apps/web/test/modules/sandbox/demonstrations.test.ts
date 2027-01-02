import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent } from 'vue'
import { mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import Chart from '@/modules/sandbox/pages/capabilities/components/chart.vue'
import Media from '@/modules/sandbox/pages/capabilities/components/media.vue'
import Preview from '@/modules/sandbox/pages/capabilities/components/preview.vue'
import en from '@/modules/sandbox/i18n/en.json'
import de from '@/modules/sandbox/i18n/de.json'
import fr from '@/modules/sandbox/i18n/fr.json'

const slot = { template: '<div><slot /></div>' }
const chart = defineComponent({ emits: ['elementClick'], template: '<div />' })
const media = defineComponent({ emits: ['recorded', 'error'], template: '<div />' })
const plugins = () => [createI18n({ legacy: false, locale: 'en', messages: { en } })]
afterEach(() => vi.unstubAllGlobals())

describe('sandbox component demonstrations', () => {
  it('shows chart selections instead of logging them', async () => {
    vi.stubGlobal('definePage', vi.fn())
    const wrapper = mount(Chart, {
      global: {
        plugins: plugins(),
        stubs: { VRow: slot, VCol: slot, VAlert: slot, VOvChart: chart },
      },
    })
    wrapper.findComponent(chart).vm.$emit('elementClick', 1, 2, 30)
    await wrapper.vm.$nextTick()
    expect(wrapper.text()).toContain('Dataset 1, item 2: 30')
    wrapper.unmount()
  })

  it('reports recording completion without exposing recorded data', async () => {
    vi.stubGlobal('definePage', vi.fn())
    const wrapper = mount(Media, {
      global: {
        plugins: plugins(),
        stubs: {
          VContainer: slot,
          VDefaultsProvider: slot,
          VRow: slot,
          VCol: slot,
          VAlert: slot,
          VOvMedia: media,
        },
      },
    })
    wrapper.findAllComponents(media)[1]!.vm.$emit('recorded', 'sample-encoded-recording')
    await wrapper.vm.$nextTick()
    expect(wrapper.text()).toContain('Recording captured')
    expect(wrapper.text()).not.toContain('sample-encoded-recording')
    wrapper.unmount()
  })

  it.each(['en', 'de', 'fr'] as const)(
    'opens localized text and Blob previews in %s',
    async (locale) => {
      vi.stubGlobal('definePage', vi.fn())
      const create = vi.fn<(blob: Blob) => string>(() => 'blob:sample')
      const revoke = vi.fn<(url: string) => void>()
      vi.stubGlobal('URL', { createObjectURL: create, revokeObjectURL: revoke })
      const messages = { en, de, fr }
      const translations = messages[locale]
      const wrapper = mount(Preview, {
        global: {
          plugins: [createI18n({ legacy: false, locale, messages })],
          stubs: {
            VContainer: slot,
            VBtn: { template: '<button><slot /></button>' },
            VProgressCircular: true,
            VOvDialog: {
              props: ['modelValue', 'title'],
              template: '<div v-if="modelValue"><h2>{{ title }}</h2><slot name="content" /></div>',
            },
          },
        },
      })
      const buttons = wrapper.findAll('button')
      expect(buttons.map((button) => button.text())).toEqual([
        translations['sandbox.previewText'],
        translations['sandbox.previewBlob'],
      ])
      await buttons[0]!.trigger('click')
      expect(wrapper.get('h2').text()).toBe(translations['sandbox.component.preview'])
      expect(wrapper.get('pre').text()).toBe(translations['sandbox.previewSample'])
      await buttons[1]!.trigger('click')
      expect(wrapper.get('iframe').attributes('src')).toBe('blob:sample')
      expect(create.mock.calls[0]?.[0].type).toBe('text/plain')
      wrapper.unmount()
      expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:sample')
    },
  )
})
