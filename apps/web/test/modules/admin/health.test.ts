import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import { createVuetify } from 'vuetify'
import { VBtn, VBtnToggle, VCard, VCardActions, VCardText, VIcon } from 'vuetify/components'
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
        VCardActions: { template: '<div class="v-card-actions"><slot /></div>' },
        VCardText: { template: '<div><slot /></div>' },
        VBtnToggle: {
          props: ['modelValue'],
          emits: ['update:modelValue'],
          template: '<div><slot /></div>',
        },
        VBtn: {
          props: ['value', 'loading', 'disabled'],
          template:
            '<button :disabled="disabled" @click="value !== undefined && $parent.$emit(\'update:modelValue\', value)"><slot /></button>',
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
      const buttons = wrapper.get('[role="group"]').findAll('button')
      expect(buttons).toHaveLength(6)
      expect(buttons[0]!.text()).toBe(messages['admin.health.overview'])
      expect(buttons[0]!.attributes('aria-pressed')).toBe('true')
      expect(buttons[1]!.text()).toBe(messages['admin.health.component.database'])
      expect(buttons[1]!.attributes('aria-label')).toBe(
        `${messages['admin.health.component.database']}: ${messages['admin.health.status.healthy']}`,
      )
      expect(buttons[1]!.get('[data-icon]').attributes('data-icon')).toBe('$mdiCheckCircle')
      expect(wrapper.text()).toContain(
        messages['admin.health.healthyCount'].replace('{healthy}', '5').replace('{total}', '5'),
      )
      expect(wrapper.text()).toContain(messages['admin.health.refresh'])
      expect(wrapper.get('.v-card-actions button').text()).toBe(messages['admin.health.refresh'])
      expect(wrapper.text()).toContain(messages['admin.health.oldestCheck'])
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
      expect(wrapper.text()).not.toContain('—')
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
            components: { VBtn, VBtnToggle, VCard, VCardActions, VCardText, VIcon },
            icons: { defaultSet: 'mdi', aliases: icons, sets: { mdi } },
          }),
        ],
        stubs: { VProgressCircular: true },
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
    expect(wrapper.get('[role="alert"]').text()).toBe(en['admin.health.loadError'])
    expect(wrapper.text()).toContain(`${en['admin.health.oldestCheck']}: Unknown`)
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
    expect(wrapper.find('button[aria-label="Overview: Critical"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('refreshes without overlapping requests and keeps existing data until loading finishes', async () => {
    const wrapper = mountHealth('en')
    await flushPromises()
    const refresh = wrapper.findAll('button').find((button) => button.text() === 'Refresh')!
    const originalText = wrapper.text()
    let resolveSummary!: (value: unknown) => void
    get.mockImplementation((url: string) =>
      url === '/admin/health'
        ? new Promise((resolve) => {
            resolveSummary = resolve
          })
        : Promise.resolve(
            success({ ...check, status: 'warning', lastRun: '2025-01-01T10:00:00Z' }),
          ),
    )
    await refresh.trigger('click')
    expect(refresh.attributes('disabled')).toBeDefined()
    expect(wrapper.text()).toBe(originalText)
    await refresh.trigger('click')
    expect(get).toHaveBeenCalledTimes(7)
    resolveSummary(success({ status: 'warning', components }))
    await flushPromises()
    expect(refresh.attributes('disabled')).toBeUndefined()
    expect(get).toHaveBeenCalledTimes(12)
    expect(wrapper.text()).toContain('0 of 5 components are healthy.')
    expect(wrapper.text()).toContain('1/1/2025, 10:00:00 AM UTC')
    expect(wrapper.find('button[aria-label="Overview: Warning"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('retains the previous data on summary failure, then recovers', async () => {
    const wrapper = mountHealth('en')
    await flushPromises()
    const refresh = wrapper.findAll('button').find((button) => button.text() === 'Refresh')!
    const originalText = wrapper.text()
    get.mockResolvedValueOnce(failed)
    await refresh.trigger('click')
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toBe(en['admin.health.loadError'])
    expect(wrapper.text().replace(en['admin.health.loadError'], '')).toBe(originalText)
    expect(get).toHaveBeenCalledTimes(7)
    await refresh.trigger('click')
    await flushPromises()
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(get).toHaveBeenCalledTimes(13)
    wrapper.unmount()
  })

  it('shows the oldest check and reports a check that has never run', async () => {
    get.mockImplementation((url: string) =>
      Promise.resolve(
        url === '/admin/health'
          ? success({ status: 'healthy', components })
          : url.endsWith('/storage')
            ? success({ ...check, lastRun: '2025-01-01T10:00:00Z' })
            : success(check),
      ),
    )
    const wrapper = mountHealth('en')
    await flushPromises()
    expect(wrapper.text()).toContain('Oldest check: 1/1/2025, 10:00:00 AM UTC')
    get.mockImplementation((url: string) =>
      Promise.resolve(
        url === '/admin/health'
          ? success({ status: 'unknown', components })
          : url.endsWith('/storage')
            ? success({ ...check, status: 'unknown', lastRun: null })
            : success(check),
      ),
    )
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Refresh')!
      .trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain(`Oldest check: ${en['admin.health.never']}`)
    wrapper.unmount()
  })

  it('clears stale diagnostics when a component refresh fails', async () => {
    const wrapper = mountHealth('en')
    await flushPromises()
    get.mockImplementation((url: string) =>
      Promise.resolve(
        url === '/admin/health'
          ? success({ status: 'healthy', components })
          : url.endsWith('/storage')
            ? failed
            : success(check),
      ),
    )
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Refresh')!
      .trigger('click')
    await flushPromises()
    await wrapper.get('button[aria-label="Storage: Unknown"]').trigger('click')
    expect(wrapper.text()).toContain(en['admin.health.detailUnavailable'])
    expect(wrapper.text()).not.toContain('Check passed.')
    expect(wrapper.get('[role="alert"]').text()).toBe(en['admin.health.loadError'])
    wrapper.unmount()
  })
})
