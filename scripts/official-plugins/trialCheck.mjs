// Replay with the repository's capture.mjs runner against a freshly launched trial.
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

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
  const git = plugins.find((plugin) => plugin.id === 'builtin.vcs')
  expect(git).toMatchObject({ builtin: true, installState: 'installed-disabled', generation: expect.any(Number) })
  expect(['dormant', 'disposed']).toContain(git.runtimeState)
  // A transient activation changes the generation even if Git is disabled again before the next check.
  const checkGitDisabled = async () => {
    const current = (await list()).find((plugin) => plugin.id === 'builtin.vcs')
    expect(current).toMatchObject({
      installState: 'installed-disabled',
      runtimeState: git.runtimeState,
      generation: git.generation
    })
  }
  const active = plugins.filter((plugin) => plugin.officialUi)
  expect(active).toHaveLength(1)
  const [{ id, generation }] = active
  const settings = await page.evaluate((pluginId) => window.api.ipcApi.request('plugin.settings.get', { pluginId }), id)
  expect(settings.ok).toBe(true)
  expect(settings.data.values['gh.executablePath']).toMatch(/\/PluginTrial\.app\/Contents\/Resources\/trial\/gh$/)
  // Detached windows read this preference during i18n initialization.
  await page.evaluate(() => window.api.preference.set('app.language', 'en-US'))
  const tab = await open('settings', '/app/marketplace/plugins/' + id)
  const routes = [
    await open('pr-review', '/app/plugins/' + id + '/pr-review'),
    await open('issues', '/app/plugins/' + id + '/issues')
  ]
  const [pr, issues] = routes
  const windows = [page, tab, ...routes]
  const check = async (enabled) => {
    for (const target of windows) {
      const marker = `[data-cherry-plugin="${id}"]`
      await expect(target.locator('body > ' + marker)).toHaveCount(Number(enabled))
      if (routes.includes(target)) {
        await expect(target.locator('div > ' + marker)).toHaveCount(Number(enabled))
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
  const restart = async (beforeEnable) => {
    await tab.getByRole('switch', { name: 'GitHub', exact: true }).click()
    await check(false)
    await expect(pr.getByTestId('github-pr-agent-drawer')).toHaveCount(0)
    await beforeEnable?.()
    const toggle = tab.getByRole('switch')
    await expect(toggle).toHaveCount(1)
    await toggle.click()
    return check(true)
  }
  const theme = await page.evaluate(() => window.api.preference.get('ui.theme_mode'))
  try {
    await check(true)
    for (const mode of ['light', 'dark']) {
      await page.evaluate((value) => window.api.preference.set('ui.theme_mode', value), mode)
      for (const target of windows) await expect(target.locator('html')).toHaveClass(new RegExp(mode))
      await check(true)
      for (const route of routes) await expect(route.getByText('gh auth login', { exact: true })).toBeVisible()
    }

    const next = await restart(() => useTrialAccount(page, id))
    expect(next.generation).toBeGreaterThan(generation)
    await checkGitDisabled()
    const run = fileURLToPath(url).split('/PluginTrial.app/')[0]
    await checkReview({
      page,
      pr,
      issues,
      run,
      checkGitDisabled,
      restart: async () => expect((await restart()).generation).toBeGreaterThan(next.generation)
    })
    console.log('Verified issue, pinned diff, restored Agent session and PR panel')
  } finally {
    await page.evaluate((value) => window.api.preference.set('ui.theme_mode', value), theme)
  }
}

// Set the executable while disabled so both pages use it from their first authenticated read.
async function useTrialAccount(page, id) {
  const result = await page.evaluate(
    async ({ pluginId, value }) => {
      const current = await window.api.ipcApi.request('plugin.settings.get', { pluginId })
      if (!current.ok) return current
      return window.api.ipcApi.request('plugin.settings.set', {
        pluginId,
        key: 'gh.executablePath',
        value,
        generation: current.data.generation
      })
    },
    { pluginId: id, value: fileURLToPath(new URL('./trialGh.mjs', import.meta.url)) }
  )
  expect(result.ok).toBe(true)
}

async function checkReview({ page, pr, issues, run, checkGitDisabled, restart }) {
  const capture = (target, name) =>
    target.screenshot({ path: join(run, name + '.png'), scale: 'css', animations: 'disabled' })
  await pr.setViewportSize({ width: 1440, height: 900 })
  const overview = pr.getByText('Render a label for each widget.', { exact: true })
  const description = issues.getByText('Show the label above the preview.', { exact: true })
  await expect(overview).toBeVisible()
  await expect(description).toBeVisible()
  await capture(issues, 'issues-dark')
  await expect(pr.locator('html')).toHaveAttribute('lang', /^en-us$/i)
  const strings = JSON.parse(
    await readFile(new URL('../../plugins/github/src/locales/en-us.json', import.meta.url), 'utf8')
  )
  await pr.getByRole('tab', { name: strings['inbox.tabs.code'] }).click()
  const added = pr.locator('diffs-container').getByText(/'Preview'/)
  await expect(added).toBeVisible()
  await capture(pr, 'diff-dark')
  await checkGitDisabled()
  const git = await page.evaluate(() =>
    window.api.ipcApi.request('plugin.set_enabled', { pluginId: 'builtin.vcs', enabled: true })
  )
  expect(git).toMatchObject({ ok: true, data: { runtimeState: 'active' } })
  const path = join(run, 'widgets')
  const workspace = await page.evaluate(
    (path) => window.api.ipcApi.request('ai.agent.workspace.register', { path, name: 'Trial widgets' }),
    path
  )
  expect(workspace.ok).toBe(true)
  const toggleDrawer = pr.getByTestId('github-pr-agent-toggle')
  const drawer = pr.getByTestId('github-pr-agent-drawer')
  await toggleDrawer.click()
  await expect(drawer.getByText('origin', { exact: true })).toBeVisible()
  await drawer.getByRole('checkbox').uncheck()
  await drawer.getByTestId('github-pr-agent-create').click()
  const sessionName = 'PR #8: Restore the widget label'
  const session = async () => {
    await expect(drawer.getByTestId('conversation-greeting')).toBeVisible()
    await expect(drawer.getByText(sessionName, { exact: true })).toBeVisible()
    const response = await page.evaluate(() =>
      window.api.dataApi.request({
        id: crypto.randomUUID(),
        method: 'GET',
        path: '/agent-sessions',
        metadata: { timestamp: Date.now() }
      })
    )
    expect(response.status).toBe(200)
    const matches = response.data.items.filter((item) => item.workspaceId === workspace.data.id)
    expect(matches).toHaveLength(1)
    expect(matches[0].name).toBe(sessionName)
    expect(matches[0].id).toBeTruthy()
    return matches[0].id
  }
  const sessionId = await session()
  await page.evaluate(() => window.api.preference.set('ui.theme_mode', 'light'))
  await expect(pr.locator('html')).toHaveClass(/light/)
  await expect(added).toBeVisible()
  await expect(description).toBeVisible()

  await capture(pr, 'drawer-light')
  await restart()
  await toggleDrawer.click()
  expect(await session()).toBe(sessionId)
  await drawer.getByRole('button', { name: strings['pr.agent.open_in_host'] }).click()
  await expect(pr.getByRole('banner').getByText(sessionName, { exact: true })).toBeVisible()
  await pr.getByTestId('agent-workbench-toolbar').locator('button[aria-haspopup="dialog"]').click()
  const section = pr.getByRole('region', { name: strings['details.pr.list_title'], exact: true })
  const toggle = section.getByRole('heading').getByRole('button')
  if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click()
  await section.getByTitle('#8 Restore the widget label').click()
  const panel = pr.getByTestId('github-pr-panel')
  await expect(panel.getByText('Render a label for each widget.', { exact: true })).toBeVisible()
  await expect(panel.getByText('Restore the widget label', { exact: true })).toBeVisible()
  await pr.mouse.move(0, 0)
  await pr.keyboard.press('Escape')
  await expect(pr.getByRole('dialog')).toHaveCount(0)
  await capture(pr, 'panel-light')
  await page.evaluate(() => window.api.preference.set('ui.theme_mode', 'dark'))
  await expect(pr.locator('html')).toHaveClass(/dark/)
  await expect(panel.getByText('Render a label for each widget.', { exact: true })).toBeVisible()
}
