import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, ref } from 'vue'
import { mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import { odbVueCapabilities } from '@/modules/sandbox/catalog'
import Sandbox from '@/modules/sandbox/pages/index.vue'
import en from '@/modules/sandbox/i18n/en.json'
import de from '@/modules/sandbox/i18n/de.json'
import fr from '@/modules/sandbox/i18n/fr.json'

const allPages = ref<Array<{ module: string; path: string; meta: Record<string, string> }>>([])
vi.mock('@/capabilities/routing', () => ({
  useRouting: () => ({ allPages }),
}))

afterEach(() => {
  vi.unstubAllGlobals()
  allPages.value = []
})

const pages = import.meta.glob<string>('@/modules/sandbox/pages/**/*.vue', {
  eager: true,
  query: '?raw',
  import: 'default',
})

describe('sandbox page metadata', () => {
  it('discovers sandbox pages', () => {
    expect(Object.keys(pages).length).toBeGreaterThan(0)
  })

  it('registers Network ACL in the catalog with its dedicated page', () => {
    expect(odbVueCapabilities.find((capability) => capability.name === 'acl')).toMatchObject({
      kind: 'infrastructure',
      title: 'Network ACL',
      icon: '$mdiShieldLock',
    })
    expect(Object.keys(pages).some((path) => path.endsWith('/capabilities/acl.vue'))).toBe(true)
  })

  it.each([
    ['en', en],
    ['de', de],
    ['fr', fr],
  ] as const)('shows a translated Scheduler card linking to its page in %s', (locale, messages) => {
    vi.stubGlobal('definePage', vi.fn())
    const card = defineComponent({
      props: ['title', 'text'],
      template: '<article>{{ title }} {{ text }}<slot /></article>',
    })
    const wrapper = mount(Sandbox, {
      global: {
        plugins: [createI18n({ legacy: false, locale, messages: { [locale]: messages } })],
        stubs: {
          VContainer: { template: '<div><slot /></div>' },
          VRow: { template: '<div><slot /></div>' },
          VCol: { template: '<div><slot /></div>' },
          VCard: card,
          VCardActions: { template: '<div><slot /></div>' },
          VBtn: { props: ['to'], template: '<a :href="to"><slot /></a>' },
          VTextField: true,
          VSelect: true,
          VDialog: true,
          VAlert: true,
          VChip: { template: '<span><slot /></span>' },
          VCardText: { template: '<div><slot /></div>' },
        },
      },
    })
    const cardContent = wrapper
      .get('a[href="/sandbox/capabilities/scheduler"]')
      .element.closest('article')
    expect(cardContent?.textContent).toContain(messages['sandbox.capability.scheduler.title'])
    expect(cardContent?.textContent).toContain(messages['sandbox.capability.scheduler.description'])
    expect(Object.keys(pages).some((path) => path.endsWith('/capabilities/scheduler.vue'))).toBe(
      true,
    )
    wrapper.unmount()
  })

  it('filters capabilities by translated text and documented metadata', async () => {
    vi.stubGlobal('definePage', vi.fn())
    const field = defineComponent({
      props: ['modelValue'],
      emits: ['update:modelValue'],
      template:
        '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
    })
    const select = defineComponent({
      props: ['modelValue', 'items'],
      emits: ['update:modelValue'],
      template:
        '<select :value="modelValue" @change="$emit(\'update:modelValue\', $event.target.value)"><option value=""></option><option v-for="item in items" :key="item.value" :value="item.value">{{ item.title }}</option></select>',
    })
    const wrapper = mount(Sandbox, {
      global: {
        plugins: [createI18n({ legacy: false, locale: 'de', messages: { de } })],
        stubs: {
          VContainer: { template: '<div><slot /></div>' },
          VRow: { template: '<div><slot /></div>' },
          VCol: { template: '<div><slot /></div>' },
          VCard: { props: ['title'], template: '<article>{{ title }}<slot /></article>' },
          VCardActions: { template: '<div><slot /></div>' },
          VBtn: true,
          VSelect: select,
          VDialog: true,
          VAlert: true,
          VChip: { template: '<span><slot /></span>' },
          VCardText: { template: '<div><slot /></div>' },
          VTextField: field,
        },
      },
    })
    await wrapper.get('input').setValue('odb_google_transactions')
    expect(
      wrapper.findAll('article').some((card) => card.text().includes('Google-Anmeldung')),
    ).toBe(true)
    expect(wrapper.text()).not.toContain('Zeitplanung')
    await wrapper.get('input').setValue('Zeitplanung')
    expect(wrapper.text()).toContain('Zeitplanung')
    expect(wrapper.text()).not.toContain('Google-Anmeldung')
    await wrapper.get('input').setValue('')
    await wrapper.findAll('select')[2]!.setValue('none')
    expect(wrapper.text()).toContain('Google-Anmeldung')
    expect(wrapper.text()).not.toContain('Zeitplanung')
    wrapper.unmount()
  })

  it('uses valid capability dependency references and provides translations', () => {
    const names = new Set(odbVueCapabilities.map((capability) => capability.name))
    expect(names.size).toBe(odbVueCapabilities.length)
    for (const capability of odbVueCapabilities) {
      for (const dependency of capability.requires ?? []) expect(names.has(dependency)).toBe(true)
      if (capability.demo) {
        expect(capability.demoMode).toBeDefined()
        const pagePath = capability.demo.replace(/^\/sandbox\//, '/')
        expect(Object.keys(pages).some((path) => path.endsWith(`${pagePath}.vue`))).toBe(true)
      }
      for (const messages of [en, de, fr]) {
        expect(Object.keys(messages)).toContain(`sandbox.capability.${capability.name}.title`)
        expect(Object.keys(messages)).toContain(`sandbox.capability.${capability.name}.description`)
        for (const feature of capability.features ?? [])
          expect(Object.keys(messages)).toContain(`sandbox.feature.${feature}`)
      }
    }
  })

  it('shows discovered module cards with their route counts', () => {
    vi.stubGlobal('definePage', vi.fn())
    allPages.value = [
      { module: 'sandbox', path: '/sandbox', meta: { title: 'sandbox.title' } },
      { module: 'sandbox', path: '/sandbox/sandbox-dnd', meta: {} },
    ]
    const wrapper = mount(Sandbox, {
      global: {
        plugins: [createI18n({ legacy: false, locale: 'en', messages: { en } })],
        stubs: {
          VContainer: { template: '<div><slot /></div>' },
          VRow: { template: '<div><slot /></div>' },
          VCol: { template: '<div><slot /></div>' },
          VCard: {
            props: ['title', 'text'],
            template: '<article>{{ title }} {{ text }}<slot /></article>',
          },
          VCardText: { template: '<p><slot /></p>' },
          VCardActions: { template: '<div><slot /></div>' },
          VBtn: { props: ['to'], template: '<a :href="to"><slot /></a>' },
          VTextField: true,
          VSelect: true,
          VDialog: true,
          VAlert: true,
          VChip: { template: '<span><slot /></span>' },
        },
      },
    })
    const card = wrapper.get('a[href="/sandbox"]').element.closest('article')
    expect(card?.textContent).toContain('2 discovered routes')
    expect(card?.textContent).toContain(en['sandbox.module.sandbox.description'])
    wrapper.unmount()
  })

  it.each(Object.entries(pages))('restricts %s to administrators', (_path, source) => {
    const metadata = source.match(/definePage\(\{\s*meta:\s*\{([\s\S]*?)\n\s*\},?\s*\}\)/)?.[1]
    expect(metadata).toBeDefined()
    expect(metadata).not.toMatch(/\b(?:roles|visibility|hidden):/)
    expect(metadata).toMatch(/\baccess:\s*\[\s*'admin'\s*\]/)
    expect(metadata).toMatch(/\bnavigation:\s*true/)
  })
})
