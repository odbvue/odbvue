import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import { createVuetify } from 'vuetify'
import { VBtn, VBtnToggle, VCard, VCardText, VIcon } from 'vuetify/components'
import { mdi } from 'vuetify/iconsets/mdi-svg'
import SystemHealth from '@/modules/admin/components/SystemHealth.vue'
import en from '@/modules/admin/i18n/en.json'
import de from '@/modules/admin/i18n/de.json'
import fr from '@/modules/admin/i18n/fr.json'
import icons from '@/capabilities/ui/themes/icons'

const { get } = vi.hoisted(() => ({
  get: vi.fn<(url: string, options: { timeout: number }) => Promise<unknown>>(),
}))
vi.mock('@/capabilities/http', () => ({ useHttp: () => ({ get }) }))

const success = (data: unknown) => ({ data, error: null, status: 200, headers: null })
const failed = { data: null, error: new Error('unavailable'), status: 503, headers: null }
const check = { status: 'healthy', lastRun: '2026-01-02T10:00:00Z', detail: 'Check passed.' }
const components = {
  database: 'healthy',
  scheduler: 'healthy',
  email: 'healthy',
  storage: 'healthy',
  configuration: 'healthy',
}
const mountHealth = (locale: 'en' | 'de' | 'fr') =>
  mount(SystemHealth, {
    global: {
      plugins: [createI18n({ legacy: false, locale, messages: { en, de, fr } })],
      stubs: {
        VCard: { props: ['title'], template: '<div><h2>{{ title }}</h2><slot /></div>' },
        VCardText: { template: '<div><slot /></div>' },
        VBtnToggle: {
          props: ['modelValue'],
          emits: ['update:modelValue'],
          template: '<div><slot /></div>',
        },
        VBtn: {
          props: ['value'],
          template:
            '<button @click="$parent.$emit(\'update:modelValue\', value)"><slot /></button>',
        },
        VIcon: {
          props: ['icon', 'color'],
          template: '<span :data-icon="icon" :data-color="color" />',
        },
      },
    },
  })

beforeEach(() => {
  get.mockReset()
  get.mockImplementation((url: string) =>
    Promise.resolve(
      url === '/admin/health' ? success({ status: 'healthy', components }) : success(check),
    ),
  )
})

describe('system health', () => {
  it.each([
    ['en', en],
    ['de', de],
    ['fr', fr],
  ] as const)(
    'renders translated overview and component diagnostics in %s',
    async (locale, messages) => {
      const wrapper = mountHealth(locale)
      await flushPromises()
      expect(wrapper.text()).toContain(messages['admin.health.title'])
      expect(wrapper.get('[role="group"]').attributes('aria-label')).toBe(
        messages['admin.health.navigation'],
      )
      const buttons = wrapper.findAll('button')
      expect(buttons).toHaveLength(6)
      expect(buttons[0]!.text()).toBe(messages['admin.health.overview'])
      expect(buttons[0]!.attributes('aria-pressed')).toBe('true')
      expect(buttons[1]!.text()).toBe(messages['admin.health.component.database'])
      expect(buttons[1]!.attributes('aria-label')).toBe(
        `${messages['admin.health.component.database']}: ${messages['admin.health.status.healthy']}`,
      )
      expect(buttons[1]!.get('[data-icon]').attributes('data-icon')).toBe('$mdiCheckCircle')
      expect(wrapper.text()).toContain(messages['admin.health.allHealthy'])
      expect(wrapper.text()).not.toContain(messages['admin.health.lastRun'])
      expect(wrapper.text()).not.toContain('Check passed.')
      await buttons[1]!.trigger('click')
      expect(buttons[1]!.attributes('aria-pressed')).toBe('true')
      expect(buttons[0]!.attributes('aria-pressed')).toBe('false')
      expect(wrapper.text()).toContain(messages['admin.health.lastRun'])
      expect(wrapper.text()).toContain(
        `${new Date(check.lastRun).toLocaleString(locale, { timeZone: 'UTC' })} UTC`,
      )
      expect(wrapper.text()).toContain(messages['admin.health.diagnostics'])
      expect(wrapper.text()).toContain('Check passed.')
      expect(wrapper.findAll('details')).toHaveLength(0)
      expect(get).toHaveBeenCalledWith('/admin/health', { timeout: 5000 })
      expect(get).toHaveBeenCalledWith('/admin/health/database', { timeout: 5000 })
      expect(get).toHaveBeenCalledTimes(6)
      await buttons[0]!.trigger('click')
      expect(wrapper.text()).not.toContain('Check passed.')
      wrapper.unmount()
    },
  )

  it('switches diagnostics using the Vuetify button group', async () => {
    const wrapper = mount(SystemHealth, {
      global: {
        plugins: [
          createI18n({ legacy: false, locale: 'en', messages: { en } }),
          createVuetify({
            components: { VBtn, VBtnToggle, VCard, VCardText, VIcon },
            icons: { defaultSet: 'mdi', aliases: icons, sets: { mdi } },
          }),
        ],
      },
    })
    await flushPromises()
    await wrapper.get('button[aria-label="Database: Healthy"]').trigger('click')
    expect(wrapper.get('button[aria-label="Database: Healthy"]').attributes('aria-pressed')).toBe(
      'true',
    )
    expect(wrapper.text()).toContain('Check passed.')
    await wrapper.get('button[aria-label="Overview: Healthy"]').trigger('click')
    expect(wrapper.text()).not.toContain('Check passed.')
    wrapper.unmount()
  })

  it.each([
    ['en', '3 of 5 components are healthy.'],
    ['de', '3 von 5 Komponenten sind in Ordnung.'],
    ['fr', '3 composants sur 5 sont sains.'],
  ] as const)('summarizes mixed component statuses in %s', async (locale, expected) => {
    get.mockImplementation((url: string) =>
      Promise.resolve(
        url === '/admin/health'
          ? success({ status: 'warning', components: { ...components, email: 'warning' } })
          : url.endsWith('/email')
            ? success({ ...check, status: 'warning' })
            : url.endsWith('/storage')
              ? failed
              : success(check),
      ),
    )
    const wrapper = mountHealth(locale)
    await flushPromises()
    expect(wrapper.text()).toContain(expected)
    expect(wrapper.text()).not.toContain('Check passed.')
    wrapper.unmount()
  })

  it('marks a component and overall status unknown when its diagnostic request times out', async () => {
    get.mockImplementation((url: string) =>
      Promise.resolve(
        url === '/admin/health'
          ? success({ status: 'healthy', components })
          : url.endsWith('/storage')
            ? failed
            : success(check),
      ),
    )
    const wrapper = mountHealth('en')
    await flushPromises()
    expect(wrapper.text()).toContain('4 of 5 components are healthy.')
    expect(wrapper.find('button[aria-label="Overview: Unknown"]').exists()).toBe(true)
    const storage = wrapper.get('button[aria-label="Storage: Unknown"]')
    expect(storage.get('[data-icon]').attributes('data-icon')).toBe('$mdiMinus')
    await storage.trigger('click')
    expect(wrapper.text()).toContain('Diagnostics are unavailable.')
    expect(wrapper.text()).toContain(en['admin.health.never'])
    wrapper.unmount()
  })

  it('shows an error and unknown statuses when the summary is forbidden', async () => {
    get.mockResolvedValue({ ...failed, status: 403 })
    const wrapper = mountHealth('en')
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toBe(en['admin.health.loadError'])
    expect(wrapper.find('button[aria-label="Overview: Unknown"]').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('0 of 5 components are healthy.')
    expect(get).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('preserves a critical component over a warning or unknown component', async () => {
    get.mockImplementation((url: string) =>
      Promise.resolve(
        url === '/admin/health'
          ? success({
              status: 'critical',
              components: { ...components, database: 'critical', email: 'warning' },
            })
          : url.endsWith('/database')
            ? success({ ...check, status: 'critical' })
            : url.endsWith('/email')
              ? success({ ...check, status: 'warning' })
              : url.endsWith('/storage')
                ? failed
                : success(check),
      ),
    )
    const wrapper = mountHealth('en')
    await flushPromises()
    expect(wrapper.text()).toContain('2 of 5 components are healthy.')
    expect(
      wrapper.get('button[aria-label="Overview: Critical"] [data-icon]').attributes(),
    ).toMatchObject({
      'data-icon': '$mdiAlertCircle',
      'data-color': 'error',
    })
    expect(
      wrapper.get('button[aria-label="Email: Warning"] [data-icon]').attributes(),
    ).toMatchObject({
      'data-icon': '$mdiAlert',
      'data-color': 'warning',
    })
    wrapper.unmount()
  })

  it('does not claim everything is healthy when the overall snapshot is critical', async () => {
    get.mockImplementation((url: string) =>
      Promise.resolve(
        url === '/admin/health' ? success({ status: 'critical', components }) : success(check),
      ),
    )
    const wrapper = mountHealth('en')
    await flushPromises()
    expect(wrapper.text()).toContain('5 of 5 components are healthy.')
    expect(wrapper.text()).not.toContain(en['admin.health.allHealthy'])
    expect(wrapper.find('button[aria-label="Overview: Critical"]').exists()).toBe(true)
    wrapper.unmount()
  })
})
