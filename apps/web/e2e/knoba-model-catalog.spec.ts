import { expect, test } from '@playwright/test'
import { mdiPlus } from '@mdi/js'
import en from '../src/modules/knoba/i18n/en.json' with { type: 'json' }
import de from '../src/modules/knoba/i18n/de.json' with { type: 'json' }
import fr from '../src/modules/knoba/i18n/fr.json' with { type: 'json' }
import sharedEn from '../src/app/i18n/en.json' with { type: 'json' }
import sharedDe from '../src/app/i18n/de.json' with { type: 'json' }
import sharedFr from '../src/app/i18n/fr.json' with { type: 'json' }

for (const { viewport, locale, messages, shared, actionsLabel } of [
  {
    viewport: { width: 1280, height: 900 },
    locale: 'en',
    messages: en,
    shared: sharedEn,
    actionsLabel: 'Actions',
  },
  {
    viewport: { width: 1280, height: 900 },
    locale: 'de',
    messages: de,
    shared: sharedDe,
    actionsLabel: 'Aktionen',
  },
  {
    viewport: { width: 1280, height: 900 },
    locale: 'fr',
    messages: fr,
    shared: sharedFr,
    actionsLabel: 'Actions',
  },
  {
    viewport: { width: 1600, height: 900 },
    locale: 'en',
    messages: en,
    shared: sharedEn,
    actionsLabel: 'Actions',
  },
  {
    viewport: { width: 390, height: 844 },
    locale: 'en',
    messages: en,
    shared: sharedEn,
    actionsLabel: 'Actions',
  },
]) {
  test(`keeps model details and install action accessible at ${viewport.width}px in ${locale}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript((language) => {
      localStorage.setItem('settings', JSON.stringify({ locale: language }))
    }, locale)
    await page.route('**/i18n-add', (route) => route.fulfill({ status: 204 }))
    await page.route('**/auth/**', async (route) => {
      if (!['fetch', 'xhr'].includes(route.request().resourceType())) return route.fallback()
      const action = new URL(route.request().url()).pathname.split('/').at(-1)
      if (action === 'config')
        return route.fulfill({
          json: { password: true, ldap: false, google: false, signup: true, twoFactor: false },
        })
      if (action === 'refresh') return route.fulfill({ json: { accessToken: 'test-token' } })
      if (action === 'me')
        return route.fulfill({
          json: {
            userId: 7,
            username: 'test-admin',
            displayName: 'Test Admin',
            roles: ['admin'],
            permissions: [],
          },
        })
      throw new Error(`Unexpected authentication request: ${action}`)
    })

    let installed: unknown
    await page.route('**/knoba/**', async (route) => {
      if (!['fetch', 'xhr'].includes(route.request().resourceType())) return route.fallback()
      const path = new URL(route.request().url()).pathname
      if (path.endsWith('/status'))
        return route.fulfill({
          json: {
            readyCount: 0,
            queuedCount: 0,
            indexingCount: 0,
            failedCount: 0,
            unindexedCount: 0,
            reindexing: 0,
          },
        })
      if (path.endsWith('/models/catalog')) {
        const limit = Number(new URL(route.request().url()).searchParams.get('limit') ?? 5)
        return route.fulfill({
          json: {
            items: [
              {
                id: 'mini',
                modelName: 'MINI',
                label: 'all-MiniLM-L12-v2',
                languages: 'ENGLISH',
                dimensions: 384,
                sizeMb: 116.92,
                license: 'Apache-2.0',
                availability: 'AVAILABLE',
              },
              {
                id: 'e5-base',
                modelName: 'E5_BASE',
                label: 'multilingual-e5-base',
                languages: 'MULTILINGUAL',
                dimensions: 768,
                sizeMb: 1040,
                license: 'MIT',
                availability: 'AVAILABLE',
              },
              {
                id: 'e5-small',
                modelName: 'E5_SMALL',
                label: 'multilingual-e5-small',
                languages: 'MULTILINGUAL',
                dimensions: 384,
                sizeMb: 76.8,
                license: 'MIT',
                availability: 'INSTALLED',
              },
            ].slice(0, limit),
          },
        })
      }

      if (path.endsWith('/models') && route.request().method() === 'POST') {
        installed = route.request().postDataJSON()
        return route.fulfill({ status: 204 })
      }
      if (path.endsWith('/models'))
        return route.fulfill({
          json: {
            items: [{ modelName: 'MINI', status: 'REINDEX_COMPLETE' }],
            activeModel: 'MINI',
          },
        })
      throw new Error(`Unexpected Knoba request: ${path}`)
    })

    await page.goto('/knoba')
    await page.getByRole('tab', { name: messages['knoba.models'] }).click()
    if (viewport.width >= 960) {
      await expect(
        page.getByRole('columnheader', { name: actionsLabel, exact: true }),
      ).toBeVisible()
    }
    const openCatalog = page.getByRole('button', { name: messages['knoba.installModel'] })
    await expect(openCatalog).toContainText(messages['knoba.installModel'])
    await expect(openCatalog.locator('.v-btn__prepend svg path')).toHaveAttribute('d', mdiPlus)
    const refresh = page.locator('main').getByRole('button', { name: shared.refresh })
    const rowAction = page.getByRole('button', { name: messages['knoba.startReindex'] })
    await expect(rowAction).toBeVisible()
    const rowBounds = await rowAction.evaluate((button) => {
      const rect = button.getBoundingClientRect()
      const icon = button.querySelector('svg')!.getBoundingClientRect()
      return {
        width: rect.width,
        height: rect.height,
        iconWidth: icon.width,
        iconHeight: icon.height,
      }
    })
    const refreshBounds = await refresh.evaluate((button) => {
      const rect = button.getBoundingClientRect()
      const icon = button.querySelector('svg')!.getBoundingClientRect()
      return {
        width: rect.width,
        height: rect.height,
        iconWidth: icon.width,
        iconHeight: icon.height,
      }
    })
    for (const dimension of ['width', 'height', 'iconWidth', 'iconHeight'] as const) {
      expect(rowBounds[dimension]).toBeCloseTo(refreshBounds[dimension], 1)
    }
    expect(rowBounds.width).toBeCloseTo(36, 1)
    expect(rowBounds.height).toBeCloseTo(36, 1)
    expect(rowBounds.iconWidth).toBeCloseTo(18, 1)
    expect(rowBounds.iconHeight).toBeCloseTo(18, 1)
    const labeledIconWidth = await openCatalog
      .locator('.v-btn__prepend svg')
      .evaluate((icon) => icon.getBoundingClientRect().width)
    expect(labeledIconWidth).toBeCloseTo(18, 1)
    const buttonHeight = await openCatalog.evaluate(
      (button) => button.getBoundingClientRect().height,
    )
    const refreshHeight = await refresh.evaluate((button) => button.getBoundingClientRect().height)
    expect(buttonHeight).toBeCloseTo(refreshHeight, 0)
    const modelButtonBounds = await openCatalog.evaluate((button) => {
      const wrapper = button.closest('.v-table__wrapper')!
      const buttonRect = button.getBoundingClientRect()
      const wrapperRect = wrapper.getBoundingClientRect()
      return {
        left: buttonRect.left - wrapperRect.left,
        right: wrapperRect.right - buttonRect.right,
      }
    })
    expect(modelButtonBounds.left).toBeGreaterThanOrEqual(0)
    expect(modelButtonBounds.right).toBeGreaterThanOrEqual(0)
    await openCatalog.click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByText('all-MiniLM-L12-v2')).toBeVisible()
    if (viewport.width >= 960) {
      await expect(
        dialog.getByRole('columnheader', { name: actionsLabel, exact: true }),
      ).toBeVisible()
    }
    const table = dialog.locator('.v-table__wrapper')
    const install = dialog.getByRole('button', { name: messages['knoba.installModel'] }).first()
    await expect
      .poll(() => install.locator('svg').evaluate((icon) => icon.getBoundingClientRect().width))
      .toBeCloseTo(18, 1)
    const installAndReindex = dialog
      .getByRole('button', { name: messages['knoba.installAndReindex'] })
      .first()
    await expect(installAndReindex).toBeVisible()
    const bounds = await installAndReindex.evaluate((button) => {
      const wrapper = button.closest('.v-table__wrapper')!
      const buttonRect = button.getBoundingClientRect()
      const wrapperRect = wrapper.getBoundingClientRect()
      return {
        buttonLeft: buttonRect.left,
        buttonRight: buttonRect.right,
        wrapperLeft: wrapperRect.left,
        wrapperRight: wrapperRect.right,
        scrollWidth: wrapper.scrollWidth,
        clientWidth: wrapper.clientWidth,
      }
    })
    expect(bounds.buttonLeft).toBeGreaterThanOrEqual(bounds.wrapperLeft)
    expect(bounds.buttonRight).toBeLessThanOrEqual(bounds.wrapperRight)
    expect(bounds.wrapperRight - bounds.buttonRight).toBeLessThanOrEqual(32)
    expect(bounds.scrollWidth).toBeLessThanOrEqual(bounds.clientWidth + 1)

    await dialog.getByRole('button', { name: shared.expandDetails }).first().click()
    for (const value of [
      messages['knoba.languages'],
      messages['knoba.english'],
      messages['knoba.dimensions'],
      '384',
      messages['knoba.modelSize'],
      '116.92',
      messages['knoba.license'],
      'Apache-2.0',
    ]) {
      await expect(table.getByText(value, { exact: true })).toBeVisible()
    }
    expect(
      await table.evaluate((element) => element.scrollWidth - element.clientWidth),
    ).toBeLessThanOrEqual(1)
    await dialog.getByRole('button', { name: shared.collapseDetails }).click()
    await expect(table.getByText('Apache-2.0', { exact: true })).toHaveCount(0)
    await install.click()
    expect(installed).toEqual({ catalogId: 'mini' })
    await expect(dialog).not.toBeVisible()
  })
}

for (const { locale, messages, viewport } of [
  { locale: 'en', messages: en, viewport: { width: 1280, height: 900 } },
  { locale: 'de', messages: de, viewport: { width: 1280, height: 900 } },
  { locale: 'fr', messages: fr, viewport: { width: 1280, height: 900 } },
  { locale: 'en', messages: en, viewport: { width: 390, height: 844 } },
]) {
  test(`confirms install and reindex in ${locale} at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.addInitScript((language) => {
      localStorage.setItem('settings', JSON.stringify({ locale: language }))
    }, locale)
    await page.route('**/i18n-add', (route) => route.fulfill({ status: 204 }))
    await page.route('**/auth/**', async (route) => {
      if (!['fetch', 'xhr'].includes(route.request().resourceType())) return route.fallback()
      const action = new URL(route.request().url()).pathname.split('/').at(-1)
      if (action === 'config')
        return route.fulfill({
          json: { password: true, ldap: false, google: false, signup: true, twoFactor: false },
        })
      if (action === 'refresh') return route.fulfill({ json: { accessToken: 'test-token' } })
      if (action === 'me')
        return route.fulfill({
          json: {
            userId: 7,
            username: 'test-admin',
            displayName: 'Test Admin',
            roles: ['admin'],
            permissions: [],
          },
        })
      throw new Error(`Unexpected authentication request: ${action}`)
    })
    let installed: unknown
    await page.route('**/knoba/**', async (route) => {
      if (!['fetch', 'xhr'].includes(route.request().resourceType())) return route.fallback()
      const path = new URL(route.request().url()).pathname
      if (path.endsWith('/status'))
        return route.fulfill({
          json: {
            readyCount: 0,
            queuedCount: 0,
            indexingCount: 0,
            failedCount: 0,
            unindexedCount: 0,
            reindexing: 0,
          },
        })
      if (path.endsWith('/models/catalog'))
        return route.fulfill({
          json: {
            items: [
              {
                id: 'mini',
                modelName: 'MINI',
                label: 'all-MiniLM-L12-v2',
                languages: 'ENGLISH',
                dimensions: 384,
                sizeMb: 116.92,
                license: 'Apache-2.0',
                availability: 'AVAILABLE',
              },
            ],
          },
        })
      if (path.endsWith('/models') && route.request().method() === 'POST') {
        installed = route.request().postDataJSON()
        return route.fulfill({ status: 204 })
      }
      if (path.endsWith('/models')) return route.fulfill({ json: { items: [], activeModel: null } })
      throw new Error(`Unexpected Knoba request: ${path}`)
    })
    await page.goto('/knoba')
    await page.getByRole('tab', { name: messages['knoba.models'] }).click()
    await page.getByRole('button', { name: messages['knoba.installModel'] }).click()
    const catalog = page.getByRole('dialog')
    await catalog.getByRole('button', { name: messages['knoba.customModel'] }).click()
    const install = catalog
      .getByRole('button', { name: messages['knoba.installModel'], exact: true })
      .last()
    const installAndReindex = catalog
      .getByRole('button', { name: messages['knoba.installAndReindex'], exact: true })
      .last()
    const first = await install.boundingBox()
    const second = await installAndReindex.boundingBox()
    if (!first || !second) throw new Error('Custom model install actions are not visible')
    const gap =
      second.y > first.y ? second.y - first.y - first.height : second.x - first.x - first.width
    expect(gap).toBeGreaterThanOrEqual(7.5)
    await catalog
      .getByRole('button', { name: messages['knoba.installAndReindex'], exact: true })
      .first()
      .click()
    const confirmation = page.getByRole('dialog').filter({
      hasText: messages['knoba.confirmInstallReindex'].replace('{model}', 'MINI'),
    })
    await expect(confirmation).toBeVisible()
    expect(installed).toBeUndefined()
    await confirmation.getByRole('button', { name: messages['knoba.installAndReindex'] }).click()
    await expect.poll(() => installed).toEqual({ catalogId: 'mini', reindexAfterInstall: true })
  })
}
