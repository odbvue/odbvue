import { describe, it, expect, vi } from 'vitest'
import { nextTick } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import VOvView from '@/components/data/VOvView.vue'
import VOvForm from '@/components/forms/VOvForm.vue'
import { VBtn, VDialog, VOverlay, VProgressLinear } from 'vuetify/components'
import { globalPlugins, i18n } from '../../support/components.setup'
import type { OvViewOptions } from '@/components'

function mountView(options: OvViewOptions, data = {}) {
  return mount(VOvView, {
    props: { options, data },
    global: { plugins: globalPlugins },
  })
}

describe('VOvView', () => {
  it.each([
    [0, '0 B'],
    [999, '999 B'],
    [1000, '1 KB'],
    [1536, '1.54 KB'],
    [1000 ** 2, '1 MB'],
    [1000 ** 3, '1 GB'],
    [1000 ** 4, '1 TB'],
  ])('formats %s bytes without changing the source value', (bytes, expected) => {
    const data = { size: bytes }
    const wrapper = mountView(
      { locale: 'en', items: [{ name: 'size', format: { bytes: true } }] },
      data,
    )
    try {
      expect(wrapper.text()).toBe(expected)
      expect(data.size).toBe(bytes)
    } finally {
      wrapper.unmount()
    }
  })

  it('uses the selected locale for byte fractions and leaves missing values empty', () => {
    const wrapper = mountView(
      {
        locale: 'de',
        items: [
          { name: 'size', format: { bytes: true } },
          { name: 'missing', format: { bytes: true } },
        ],
      },
      { size: 1250 },
    )
    try {
      expect(wrapper.text()).toBe('1,25 KB')
    } finally {
      wrapper.unmount()
    }
  })

  it.each([-1, Infinity, NaN])('logs invalid byte sizes and keeps %s visible', (size) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const wrapper = mountView({ items: [{ name: 'size', format: { bytes: true } }] }, { size })
    try {
      expect(wrapper.text()).toBe(String(size))
      expect(warn).toHaveBeenCalledWith('Unable to format invalid byte size', size)
    } finally {
      wrapper.unmount()
      warn.mockRestore()
    }
  })

  it.each<[number, string]>([
    [0, '0'],
    [1500, '1.5 KB'],
  ])('applies byte formatting only for a matching rule (%s)', (size, expected) => {
    const wrapper = mountView(
      {
        locale: 'en',
        items: [
          {
            name: 'size',
            format: [
              { rules: { type: 'greater-than', params: 1000 }, bytes: true, color: 'warning' },
              {},
            ],
          },
        ],
      },
      { size },
    )
    try {
      expect(wrapper.text()).toBe(expected)
      expect(wrapper.find('.text-warning').exists()).toBe(size > 1000)
    } finally {
      wrapper.unmount()
    }
  })

  it('leaves background content visible and gives the open form ownership of save feedback', async () => {
    const wrapper = mountView(
      {
        items: [{ name: 'name' }],
        actions: [
          {
            name: 'edit',
            form: {
              fields: [{ name: 'name', type: 'text' }],
              actions: ['save'],
              actionSubmit: 'save',
            },
          },
        ],
      },
      { name: 'Original' },
    )
    try {
      await wrapper.getComponent(VBtn).trigger('click')
      await flushPromises()
      await wrapper.setProps({ loading: true })
      expect(wrapper.getComponent(VOvForm).props('loading')).toBe(true)
      expect(wrapper.getComponent(VDialog).props('persistent')).toBe(true)
      expect(
        wrapper.findAllComponents(VProgressLinear).filter((progress) => progress.props('active')),
      ).toHaveLength(0)
      expect(wrapper.getComponent(VOvForm).getComponent(VOverlay).props('modelValue')).toBe(false)
      expect(
        wrapper.findAllComponents(VOverlay).filter((overlay) => overlay.props('modelValue')),
      ).toHaveLength(2)
      await wrapper.setProps({ loading: false })
      await wrapper.getComponent(VOvForm).vm.handleAction('save')
      const complete = wrapper.emitted('action')![0]![3]
      if (typeof complete !== 'function') throw new Error('Missing action callback')
      complete({ status: 'success' })
      await wrapper.setProps({ loading: true })
      await flushPromises()
      expect(
        wrapper.findAllComponents(VOverlay).filter((overlay) => overlay.props('modelValue')),
      ).toHaveLength(1)
      expect(wrapper.text()).toContain('Original')
    } finally {
      wrapper.unmount()
    }
  })

  it('owns submission loading and preserves the draft through validation and server failures', async () => {
    const wrapper = mountView({
      items: [{ name: 'name' }],
      actions: [
        {
          name: 'edit',
          form: {
            fields: [{ name: 'name', type: 'text' }],
            actions: ['save'],
            actionSubmit: 'save',
          },
        },
      ],
    })
    try {
      await wrapper.getComponent(VBtn).trigger('click')
      await flushPromises()
      const form = wrapper.getComponent(VOvForm)
      const field = form.get<HTMLInputElement>('input')
      await field.setValue('Draft')
      await form.vm.handleAction('save')
      await flushPromises()
      expect(form.props('loading')).toBe(true)
      expect(wrapper.getComponent(VDialog).props('persistent')).toBe(true)
      form.vm.$emit('submit', { name: 'Duplicate' })
      expect(wrapper.emitted('action')).toHaveLength(1)
      const first = wrapper.emitted('action')![0]![3]
      if (typeof first !== 'function') throw new Error('Missing action callback')
      first({ status: 'invalid', errors: [{ name: 'name', message: 'Invalid name' }] })
      await flushPromises()
      expect(form.text()).toContain('Invalid name')
      expect(form.props('loading')).toBe(false)
      await form.vm.handleAction('save')
      await flushPromises()
      expect(form.props('options').errors).toEqual([])
      first({ status: 'success' })
      const second = wrapper.emitted('action')![1]![3]
      if (typeof second !== 'function') throw new Error('Missing action callback')
      second({ status: 'error' })
      await flushPromises()
      expect(form.props('loading')).toBe(false)
      expect(field.element.value).toBe('Draft')
      expect(wrapper.getComponent(VDialog).props('modelValue')).toBe(true)
      await form.vm.handleAction('save')
      const third = wrapper.emitted('action')![2]![3]
      if (typeof third !== 'function') throw new Error('Missing action callback')
      third({ status: 'success' })
      await flushPromises()
      expect(wrapper.getComponent(VDialog).props('modelValue')).toBe(false)
    } finally {
      wrapper.unmount()
    }
  })

  it.each(['date', 'time', 'datetime'])('formats raw ISO timestamps using %s style', (style) => {
    const timestamp = '2026-11-11T03:03:34.956221Z'
    const wrapper = mountView(
      { locale: 'en-US', items: [{ name: 'createdAt', format: { tsFormat: style } }] },
      { createdAt: timestamp },
    )
    try {
      expect(wrapper.text()).toContain(
        new Intl.DateTimeFormat('en-US', {
          ...(style !== 'time' ? { dateStyle: 'medium' } : {}),
          ...(style !== 'date' ? { timeStyle: 'medium' } : {}),
        }).format(new Date(timestamp)),
      )
      expect(wrapper.props('data').createdAt).toBe(timestamp)
    } finally {
      wrapper.unmount()
    }
  })

  it('updates timestamp presentation when the application locale changes', async () => {
    const previousLocale = i18n.global.locale.value
    i18n.global.locale.value = 'en'
    const timestamp = '2026-11-11T03:03:34.956221Z'
    const wrapper = mountView(
      { items: [{ name: 'createdAt', format: { tsFormat: 'datetime' } }] },
      { createdAt: timestamp },
    )
    try {
      i18n.global.locale.value = 'de'
      await nextTick()
      expect(wrapper.text()).toContain(
        new Intl.DateTimeFormat('de', {
          dateStyle: 'medium',
          timeStyle: 'medium',
        }).format(new Date(timestamp)),
      )
    } finally {
      wrapper.unmount()
      i18n.global.locale.value = previousLocale
    }
  })

  it('preserves calendar dates without shifting them from UTC to the previous day', () => {
    const wrapper = mountView(
      { locale: 'en-US', items: [{ name: 'date', format: { tsFormat: 'date' } }] },
      { date: '2026-11-11' },
    )
    try {
      expect(wrapper.text()).toContain('Nov 11, 2026')
    } finally {
      wrapper.unmount()
    }
  })

  it.each([null, undefined, ''])('leaves an empty date value (%s) empty', (value) => {
    const wrapper = mountView(
      { items: [{ name: 'date', format: { tsFormat: 'datetime' } }] },
      { date: value },
    )
    try {
      expect(wrapper.text()).toBe('')
    } finally {
      wrapper.unmount()
    }
  })

  it('reports invalid timestamps and keeps the original value visible', () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const wrapper = mountView(
      { items: [{ name: 'date', format: { tsFormat: 'datetime' } }] },
      { date: 'not-a-date' },
    )
    try {
      expect(wrapper.text()).toContain('not-a-date')
      expect(warning).toHaveBeenCalledWith('Unable to format invalid timestamp', 'not-a-date')
    } finally {
      wrapper.unmount()
      warning.mockRestore()
    }
  })

  it('renders view items with labels', () => {
    const wrapper = mountView(
      {
        items: [
          { name: 'name', label: 'Name' },
          { name: 'email', label: 'Email' },
        ],
      },
      { name: 'John', email: 'john@test.com' },
    )
    expect(wrapper.text()).toContain('Name')
    expect(wrapper.text()).toContain('John')
    expect(wrapper.text()).toContain('Email')
    expect(wrapper.text()).toContain('john@test.com')
  })

  it('renders with conditional formatting', () => {
    const wrapper = mountView(
      {
        items: [
          {
            name: 'status',
            label: 'Status',
            format: [
              {
                rules: { type: 'equals', params: 'active' },
                color: 'green',
              },
              { color: 'red' },
            ],
          },
        ],
      },
      { status: 'active' },
    )
    expect(wrapper.text()).toContain('active')
  })

  it('renders action buttons', () => {
    const wrapper = mountView(
      {
        items: [{ name: 'name', label: 'Name' }],
        actions: [{ name: 'edit', format: { text: 'Edit' } }],
      },
      { name: 'John' },
    )
    expect(wrapper.text()).toContain('Edit')
  })

  it('truncates long values and shows dots button', () => {
    const wrapper = mountView(
      {
        items: [{ name: 'desc', label: 'Description', maxLength: 10 }],
      },
      { desc: 'This is a very long description' },
    )
    // Value should be truncated
    expect(wrapper.text()).not.toContain('This is a very long description')
    expect(wrapper.text()).toContain('This is a')
    expect(wrapper.find('[title="This is a very long description"]').exists()).toBe(true)
  })

  it('hides item when format has hidden: true', () => {
    const wrapper = mountView(
      {
        items: [
          { name: 'secret', label: 'Secret', format: { hidden: true } },
          { name: 'visible', label: 'Visible' },
        ],
      },
      { secret: 'hidden-value', visible: 'shown' },
    )
    expect(wrapper.text()).not.toContain('hidden-value')
    expect(wrapper.text()).toContain('shown')
  })

  it('renders object values as JSON', () => {
    const wrapper = mountView(
      { items: [{ name: 'data', label: 'Data' }] },
      { data: { key: 'value' } },
    )
    expect(wrapper.text()).toContain('key')
    expect(wrapper.text()).toContain('value')
  })
})
