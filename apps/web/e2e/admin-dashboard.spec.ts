import { expect, test } from '@playwright/test'

for (const viewport of [
  { width: 1280, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`selects a dashboard metric and retains navigation at ${viewport.width}px`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport)
    let statisticsRequests = 0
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
    await page.route('**/admin/statistics', async (route) => {
      if (!['fetch', 'xhr'].includes(route.request().resourceType())) return route.fallback()
      statisticsRequests++
      const row = {
        sampledAt: '2026-01-01T10:00:00Z',
        minuteCount: 0,
        hourCount: 0,
        dayCount: 1,
        weekCount: 2,
        monthCount: 3,
        yearCount: 5,
        bucket0: 0,
        bucket1: 1,
        bucket2: 2,
        bucket3: 3,
        bucket4: 4,
        bucket5: 5,
        bucket6: 6,
        bucket7: 7,
        bucket8: 8,
        bucket9: 9,
      }
      const items = ['emails', 'errors', 'jobs', 'sessions', 'users'].flatMap((metric) =>
        ['quarterHour', 'hour', 'day', 'week', 'month', 'quarter', 'year'].map((period) => ({
          ...row,
          metric,
          period,
          yearCount: metric === 'users' ? 12 : 5,
          bucket9: metric === 'users' ? (period === 'day' ? 7 : period === 'quarter' ? 21 : 12) : 9,
        })),
      )
      return route.fulfill({ json: { items } })
    })

    await page.goto('/admin')
    const metric = page.getByRole('group', { name: 'Metric' })
    const period = page.getByRole('group', { name: 'Trend period' })
    await expect(metric).toHaveClass(/v-btn-toggle/)
    await expect(period).toHaveClass(/v-btn-toggle/)
    if (viewport.width < 600) {
      expect(await metric.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(
        true,
      )
      expect(await period.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(
        true,
      )
    }
    const users = metric.getByRole('button', { name: 'New users' })
    await users.click()
    await expect(users).toHaveAttribute('aria-pressed', 'true')
    await users.focus()
    await page.keyboard.press('Space')
    await expect(users).toHaveAttribute('aria-pressed', 'true')
    await expect(page.locator('canvas')).toBeVisible()
    await expect(page.getByText('Dec 25, 2025: 12')).toHaveCount(0)
    await expect(page.getByText('Counts from retained records', { exact: false })).toHaveCount(0)
    await expect(page.getByText('Ten consecutive periods', { exact: false })).toHaveCount(0)
    const fifteenMinutes = page.getByRole('button', { name: '15 minutes', exact: true })
    await fifteenMinutes.click()
    await expect(fifteenMinutes).toHaveClass(/v-btn--active/)
    await expect(fifteenMinutes).toHaveAttribute('aria-pressed', 'true')
    const quarter = page.getByRole('button', { name: '90 days', exact: true })
    await quarter.click()
    await expect(quarter).toHaveClass(/v-btn--active/)
    await page.getByRole('button', { name: '1 day', exact: true }).click()
    await metric.getByRole('button', { name: 'New sessions' }).click()
    await expect(users).toHaveAttribute('aria-pressed', 'false')
    await expect(metric.getByRole('button', { name: 'New sessions' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    await expect(page).toHaveURL(/\/admin$/)
    for (const path of ['users', 'audit', 'jobs', 'emails', 'roles', 'settings', 'storage']) {
      await expect(page.locator(`a.v-card[href="/admin/${path}"]`)).toBeVisible()
      await expect(page.locator(`a.v-card[href="/admin/${path}"]`)).not.toContainText('365 days')
    }
    await expect(page.locator('a.v-card[href="/admin/users"]')).not.toContainText('New users')
    expect(statisticsRequests).toBe(1)

    const statistics = await page.getByText('System statistics', { exact: true }).boundingBox()
    const roles = await page.locator('a.v-card[href="/admin/roles"]').boundingBox()
    expect(statistics).not.toBeNull()
    expect(roles).not.toBeNull()
    if (viewport.width >= 1280) expect(roles!.x).toBeGreaterThan(statistics!.x)
    else expect(roles!.y).toBeGreaterThan(statistics!.y)
  })
}
