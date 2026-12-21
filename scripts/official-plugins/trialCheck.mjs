// Replay with the repository's capture.mjs runner against a freshly launched trial.
import { expect } from '@playwright/test'

export default async function checkTrial({ page }) {
  const url = new URL(page.url())
  expect(url.protocol).toBe('file:')
  expect(url.pathname).toContain('/PluginTrial.app/Contents/Resources/app/out/renderer/windows/main/')
  const tabUrl = new URL('../subWindow/index.html', url).href
  const tabs = () =>
    page
      .context()
      .pages()
      .filter((tab) => tab.url() === tabUrl)
  const findTab = async (title) => {
    for (const tab of tabs()) {
      if (await tab.getByText(title, { exact: true }).isVisible()) return tab
    }
    return undefined
  }
  const open = async (route, path) => {
    const title = 'Trial ' + route
    const result = await page.evaluate((input) => window.api.ipcApi.request('tab.detach', input), {
      id: 'trial-' + route,
      title,
      url: path,
      type: 'route'
    })
    expect(result.ok).toBe(true)
    await expect.poll(() => findTab(title), { timeout: 15000 }).toBeDefined()
    return findTab(title)
  }
  const list = async () => {
    const result = await page.evaluate(() => window.api.ipcApi.request('plugin.list'))
    expect(result.ok).toBe(true)
    return result.data
  }
  await expect
    .poll(async () => (await list()).some((plugin) => plugin.officialUi?.trial === false), { timeout: 45000 })
    .toBe(true)
  const plugins = await list()
  expect(plugins.some((plugin) => plugin.id === 'builtin.github')).toBe(false)
  expect(plugins).toContainEqual(
    expect.objectContaining({ id: 'builtin.vcs', builtin: true, installState: 'installed-disabled' })
  )
  const active = plugins.filter((plugin) => plugin.officialUi)
  expect(active).toHaveLength(1)
  const [{ id, generation }] = active
  const settings = await page.evaluate((pluginId) => window.api.ipcApi.request('plugin.settings.get', { pluginId }), id)
  expect(settings.ok).toBe(true)
  expect(settings.data.values['gh.executablePath']).toMatch(/\/PluginTrial\.app\/Contents\/Resources\/trial\/gh$/)
  const tab = await open('settings', '/app/marketplace/plugins/' + id)
  const routes = [
    await open('pr-review', '/app/plugins/' + id + '/pr-review'),
    await open('issues', '/app/plugins/' + id + '/issues')
  ]
  const windows = [page, tab, ...routes]
  const check = async (enabled) => {
    for (const target of windows) {
      const marker = `[data-cherry-plugin="${id}"]`
      await expect(target.locator('body > ' + marker)).toHaveCount(Number(enabled))
      if (routes.includes(target)) {
        await expect(target.locator('div > ' + marker)).toHaveCount(Number(enabled))
        if (enabled) await expect(target.getByText('gh auth login', { exact: true })).toBeVisible()
      }
      const scope = `@scope ([data-cherry-plugin="${id}"])`
      const styles = await target.locator('style').allTextContents()
      expect(styles.filter((css) => css.includes(scope))).toHaveLength(Number(enabled))
    }
    const plugin = (await list()).find((plugin) => plugin.id === id)
    expect(plugin.builtin).toBe(false)
    expect(plugin.installState).toBe(enabled ? 'installed-enabled' : 'installed-disabled')
    if (enabled) {
      expect(plugin.runtimeState).toBe('active')
      expect(plugin.officialUi.trial).toBe(false)
      await expect(tab.getByRole('switch', { name: 'GitHub', exact: true })).toBeChecked()
    }
    console.log(JSON.stringify({ id, enabled, generation: plugin.generation, windows: windows.length }))
    return plugin
  }
  const theme = await page.evaluate(() => window.api.preference.get('ui.theme_mode'))
  try {
    await check(true)
    for (const mode of ['light', 'dark']) {
      await page.evaluate((value) => window.api.preference.set('ui.theme_mode', value), mode)
      for (const target of windows) await expect(target.locator('html')).toHaveClass(new RegExp(mode))
      await check(true)
    }
    await tab.getByRole('switch', { name: 'GitHub', exact: true }).click()
    await check(false)
    const toggle = tab.getByRole('switch')
    await expect(toggle).toHaveCount(1)
    await toggle.click()
    expect((await check(true)).generation).toBeGreaterThan(generation)
  } finally {
    await page.evaluate((value) => window.api.preference.set('ui.theme_mode', value), theme)
  }
}
