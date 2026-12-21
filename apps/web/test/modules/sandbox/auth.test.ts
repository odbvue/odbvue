import { afterEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import Auth from '@/modules/sandbox/pages/capabilities/auth.vue'
import type { Auth as AuthContract } from '@/capabilities/auth/types'
import en from '@/modules/sandbox/i18n/en.json'

vi.mock('@/capabilities/auth', () => ({
  useAuth: () => ({
    authenticated: ref(true),
    ready: ref(true),
    accessToken: ref('demo-test-token'),
    user: ref({ username: 'admin', roles: ['admin'] }),
    restore: vi.fn<AuthContract['restore']>(),
    refreshUser: vi.fn<AuthContract['refreshUser']>(),
    logout: vi.fn<AuthContract['logout']>(),
  }),
}))
vi.mock('@/capabilities/ui', () => ({ useUi: () => ({ loading: { has: () => false } }) }))
vi.mock('vue-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('vue-router')>()),
  useRoute: () => ({ fullPath: '/sandbox/capabilities/auth' }),
}))

afterEach(() => vi.unstubAllGlobals())

describe('sandbox authentication laboratory', () => {
  it('shows token presence without rendering the token', () => {
    vi.stubGlobal('definePage', vi.fn())
    const slot = { template: '<div><slot /></div>' }
    const wrapper = mount(Auth, {
      global: {
        plugins: [createI18n({ legacy: false, locale: 'en', messages: { en } })],
        stubs: {
          VContainer: slot,
          VRow: slot,
          VCol: slot,
          VChip: slot,
          VCard: slot,
          VCardText: slot,
          VCardActions: slot,
          VList: slot,
          VAlert: slot,
          VBtn: slot,
          VListItem: {
            props: ['title', 'subtitle'],
            template: '<div>{{ title }} {{ subtitle }}</div>',
          },
        },
      },
    })
    expect(wrapper.text()).toContain('Present (hidden)')
    expect(wrapper.text()).not.toContain('demo-test-token')
    wrapper.unmount()
  })
})
