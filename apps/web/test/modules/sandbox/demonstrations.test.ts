import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent } from 'vue'
import { mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import Chart from '@/modules/sandbox/pages/capabilities/components/chart.vue'
import Media from '@/modules/sandbox/pages/capabilities/components/media.vue'
import en from '@/modules/sandbox/i18n/en.json'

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
})
