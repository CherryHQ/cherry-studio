// Run with node --import tsx on a fresh macOS trial. CDP is confined to the process started here.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, realpathSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { chromium, expect as check } from '@playwright/test'

import { firstUpdate, githubVersion, gitVersion, incompatible, liveUpdate, restartUpdate } from './trialVersions.mjs'

const { startAimockServer } = createRequire(import.meta.url)('../../tests/helpers/ai/aimockServer.ts')

const expect = check.configure({ timeout: 20000 })
const root = realpathSync(process.argv[2])
assert.equal(dirname(root), resolve('.context/official-plugins'))
assert.deepEqual(readdirSync(join(root, 'profile')), [], 'Build a fresh trial first')
const resources = join(root, 'PluginTrial.app/Contents/Resources')
const main = pathToFileURL(join(resources, 'app/out/renderer/windows/main/index.html')).href
const created = join(resources, 'trial/created.ndjson')
const commandLog = join(resources, 'trial/commands.log')
const calls = (sessionId) =>
  readFileSync(join(resources, 'trial/surfaces.log'), 'utf8')
    .split('\n')
    .filter((call) => call === 'read ' + sessionId || call === 'select')
const commands = () => (existsSync(commandLog) ? readFileSync(commandLog, 'utf8') : '')
const oneCommand = 'started\ncompleted\n'
const writes = () =>
  readFileSync(created, 'utf8')
    .trim()
    .split('\n')
    .map((s) => JSON.parse(s))
const state = (value) => writeFileSync(join(resources, 'trial/state'), value)
const button = (p, name) => p.getByRole('button', { name, exact: true }).first()
mkdirSync(join(root, 'captures'))
async function snap(p, name) {
  // Playwright's full viewport override briefly stretches nested WebViews to the host window.
  const session = await p.context().newCDPSession(p)
  try {
    const { data } = await session.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
    writeFileSync(join(root, 'captures', name + '.png'), Buffer.from(data, 'base64'))
  } finally {
    await session.detach()
  }
}

const packageState = async (api, id) => {
  const list = await api('plugin.list')
  expect(list.some((p) => p.id === 'builtin.vcs')).toBe(false)
  expect(list.some((p) => p.id === 'builtin.github')).toBe(false)
  return list.find((p) => p.id === id)
}
const githubState = (api) => packageState(api, 'cherry.github')
const gitState = (api) => packageState(api, 'cherry.git')

const requestLog = join(resources, 'trial/requests.log')
const requests = () => (existsSync(requestLog) ? readFileSync(requestLog, 'utf8').trim().split('\n') : [])

async function checkArtwork(image, file, build = 'build') {
  const bytes = readFileSync(join(root, build, 'com.cherryai.studio/assets', file))
  await expect(image).toHaveAttribute('src', 'data:image/svg+xml;base64,' + bytes.toString('base64'))
  await image.evaluate((img) => img.decode())
}

async function discover(page, name, metadata = 'metadata.json') {
  const before = requests()
  await selectPluginView(page, 'Get More')
  const card = page.getByRole('article', { name, exact: true })
  await expect(card.getByText('Official', { exact: true })).toBeVisible()
  await expect(card.getByText(/\d+\.\d+\.\d+/)).toBeVisible()
  await expect(button(card, 'README')).toHaveCount(0)
  await expect(button(card, 'Release history')).toHaveCount(0)
  await expect(card.getByText(/^cherry\./)).toHaveCount(0)
  await checkArtwork(card.getByRole('img', { name, exact: true }), 'icon.svg', name === 'Git' ? 'git' : 'build')
  expect(requests().slice(before.length).sort()).toEqual(
    [
      'catalog.json',
      'approvals.json',
      metadata,
      'git/metadata.json',
      'cherry.github/plugin.json',
      'cherry.git/plugin.json',
      'cherry.github/README.md',
      'cherry.git/README.md',
      'cherry.github/src/assets/icon.svg',
      'cherry.git/src/assets/icon.svg'
    ].sort()
  )
  return card
}

function pluginsEntry(page) {
  return page.getByRole('complementary', { name: 'Extensions' }).getByRole('button', { name: /^Plugins\s+\d+$/ })
}

async function selectPluginView(page, name) {
  await pluginsEntry(page).click()
  await page.getByRole('radio', { name, exact: true }).click()
}

async function openInstalledPlugins(page) {
  await selectPluginView(page, 'Installed')
}

async function installPackage({ api, open }, name, archive) {
  const pluginId = 'cherry.' + name.toLowerCase()
  const installed = () => packageState(api, pluginId)
  const prefix = name === 'Git' ? 'git-' : ''
  const settings = await open(prefix + 'install', '/app/marketplace')
  await settings.bringToFront()
  await expect(pluginsEntry(settings)).toBeVisible()
  expect(await installed()).toBeUndefined()
  await snap(settings, prefix + 'discover')
  const offer = await discover(settings, name)
  if (name === 'Git')
    await expect(button(settings.getByRole('article', { name: 'GitHub', exact: true }), 'Manage')).toBeVisible()
  await snap(settings, prefix + 'official-catalog')
  const beforeDetails = requests()
  await button(offer, name).click()
  const details = settings.getByRole('dialog', { name, exact: true })
  await expect(details).toContainText('Share relevant information with the agent')
  await expect(button(details, 'README')).toHaveCount(0)
  await expect(button(details, 'Release history')).toHaveCount(0)
  await expect(details.getByText('agent.context.provide', { exact: true })).toBeHidden()
  await expect(details.getByText('Plugin SDK', { exact: true })).toBeHidden()
  await expect(details).toHaveCSS('opacity', '1')
  await snap(settings, prefix + 'official-details')
  await button(details, 'Technical details').click()
  await expect(details.getByText('agent.context.provide', { exact: true })).toBeVisible()
  await expect(details.getByText('Plugin SDK', { exact: true })).toBeVisible()
  await expect(details.getByText('ui.worker', { exact: true })).toHaveCount(0)
  expect(requests()).toEqual(beforeDetails)
  expect(await installed()).toBeUndefined()
  async function download(from) {
    const earlier = requests()
    const dialog = settings.getByRole('dialog')
    await button(from, 'Download').click()
    await expect(dialog.getByText(name, { exact: true })).toBeVisible()
    await expect(dialog.getByText(pluginId, { exact: true })).toHaveCount(0)
    await expect(dialog.getByText('agent.context.provide', { exact: true })).toBeVisible()
    await expect(dialog.getByText('ui.worker', { exact: true })).toHaveCount(0)
    if (name === 'Git') await expect(dialog.getByText('model.generate', { exact: true })).toBeVisible()
    expect(requests()).toEqual([...earlier, archive])
    expect(await installed()).toBeUndefined()
    return dialog
  }
  const preview = await download(details)
  await expect(preview).toHaveCSS('opacity', '1')
  await snap(settings, prefix + 'official-permissions')
  await preview.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(preview).toHaveCount(0)
  expect(await installed()).toBeUndefined()
  const confirmation = await download(offer)
  await confirmation.getByRole('button', { name: 'Install', exact: true }).click()
  await expect(settings.getByText('Installed ' + name, { exact: true })).toBeVisible()
  await expect(confirmation).toHaveCount(0)
  await expect(button(offer, 'Manage')).toBeVisible()
  await openInstalledPlugins(settings)
  const toggle = settings.getByRole('switch', { name, exact: true })
  await expect(toggle).toBeVisible()
  await expect(toggle).not.toBeChecked()
  expect(await installed()).toMatchObject({
    builtin: false,
    installState: 'installed-disabled',
    runtimeState: 'dormant'
  })
  expect((await api('plugin.get', { pluginId })).official.hostAccess).not.toContain('ui.worker')
  await toggle.scrollIntoViewIfNeeded()
  await expect(toggle).toBeInViewport()
  if (name === 'GitHub') await checkArtwork(settings.getByRole('img', { name, exact: true }), 'icon.svg')
  await snap(settings, prefix + 'installed-disabled')
  await toggle.click()
  await expect.poll(() => installed()).toMatchObject({ builtin: false, runtimeState: 'active' })
  await settings.close()
  console.log(name, 'Manual download, cancel, consent, disabled install and separate enable passed')
}

async function launch(run) {
  const child = spawn(join(root, 'start'), [
    '--verify-plugin-trial',
    // Keep the disposable model credential out of the developer's macOS keychain.
    '--use-mock-keychain',
    '--remote-debugging-port=0',
    '--lang=en-US',
    '--disable-background-networking'
  ])
  const exit = once(child, 'exit')
  let browser
  let output = ''
  const collect = (chunk) => {
    output = (output + chunk).slice(-12000)
  }
  child.stdout.on('data', collect)
  child.stderr.on('data', collect)
  try {
    await expect
      .poll(
        () => {
          if (child.exitCode !== null) throw new Error(output)
          return output.includes('Official trial ready')
        },
        { timeout: 100000 }
      )
      .toBe(true)
    const socket = output.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\w-]+)/)?.[1]
    assert.ok(socket)
    browser = await chromium.connectOverCDP(socket)
    const context = browser.contexts()[0]
    context.setDefaultTimeout(20000)
    const page = context.pages().find((p) => p.url().startsWith(main))
    assert.ok(page)
    const api = async (name, input) => {
      const result = await page.evaluate(([name, input]) => window.api.ipcApi.request(name, input), [name, input])
      assert.ok(result.ok, name + ' ' + JSON.stringify(result.error))
      return result.data
    }
    const data = async (method, path, body) => {
      const result = await page.evaluate(
        (req) =>
          window.api.dataApi.request({
            ...req,
            id: crypto.randomUUID(),
            metadata: { timestamp: Date.now() }
          }),
        { method, path, body }
      )
      assert.ok(result.status >= 200 && result.status < 300, method + ' ' + path + ' ' + result.status)
      return result.data
    }
    const detached = new Set()
    const open = async (id, url, exclude) => {
      await api('tab.detach', { id: 'test-' + id, title: 'Trial ' + id, url, type: 'route' })
      // Detached tabs can reuse prewarmed subwindows.
      let tab
      await expect
        .poll(async () => {
          for (const p of context.pages()) {
            if (
              p !== page &&
              p !== exclude &&
              !detached.has(p) &&
              ((await p
                .getByText('Trial ' + id, { exact: true })
                .first()
                .isVisible()) ||
                (url.startsWith('/app/agents?') && (await button(p, 'Overview').isVisible())) ||
                (url === '/app/marketplace' && (await pluginsEntry(p).isVisible())) ||
                (url === '/app/marketplace/plugins' &&
                  ((await button(p, 'Back to Plugins').isVisible()) ||
                    (await button(p, 'Install Plugin').isVisible()))) ||
                (url.startsWith('/app/marketplace/plugins/') &&
                  (await p.getByText('GitHub CLI Status').first().isVisible())) ||
                (url.startsWith('/app/plugins/') && (await p.locator('webview').isVisible())) ||
                (url === '/app/launchpad' && (await button(p, 'Review PR').isVisible())))
            ) {
              tab = p
              return true
            }
          }
          return false
        })
        .toBe(true)
      detached.add(tab)
      return tab
    }
    await page.evaluate(() => window.api.preference.set('app.language', 'en-US'))
    return await run({ api, data, open, page })
  } catch (error) {
    for (const [i, p] of (browser?.contexts()[0]?.pages() ?? []).entries()) {
      await snap(p, 'failure-' + i).catch(() => {})
    }
    throw error
  } finally {
    if (browser?.isConnected()) {
      void browser
        .newBrowserCDPSession()
        .then((session) => session.send('Browser.close'))
        .catch(() => {})
    }
    const stop = setTimeout(() => child.kill('SIGTERM'), 8000)
    const force = setTimeout(() => child.kill('SIGKILL'), 14000)
    try {
      await exit
    } finally {
      clearTimeout(stop)
      clearTimeout(force)
    }
  }
}

const guest = (p, script) => p.locator('webview').evaluate((el, script) => el.executeJavaScript(script), script)
const isPluginPage = (url) => /^https:\/\/[a-f0-9-]{36}\.plugin\.invalid\/$/.test(url)
async function view(p, text) {
  await expect(p.locator('webview')).toHaveCount(1)
  await expect.poll(() => guest(p, 'document.body?.innerText').catch(() => '')).toContain(text)
}

async function fillGuest(p, selector, value) {
  const src = await p.locator('webview').getAttribute('src')
  const frame = p
    .context()
    .pages()
    .find((page) => page.url() === src)
  assert.ok(frame)
  await p.bringToFront()
  await clickGuest(p, selector)
  await frame.keyboard.insertText(value)
  await expect(frame.locator(selector)).toHaveValue(value)
}

async function clickGuest(p, selector) {
  await expect
    .poll(() => guest(p, `Boolean(document.querySelector(${JSON.stringify(selector)})?.getClientRects().length)`))
    .toBe(true)
  const frame = await p.locator('webview').boundingBox()
  const [x, y] = await guest(
    p,
    `(() => {
    const node = document.querySelector(${JSON.stringify(selector)})
    node.scrollIntoView({block:'nearest',inline:'nearest'})
    const rect = node.getBoundingClientRect()
    return [rect.x+rect.width/2,rect.y+rect.height/2]
  })()`
  )
  assert.ok(frame && x > 0 && x < frame.width && y > 0 && y < frame.height, selector)
  await p.mouse.click(frame.x + x, frame.y + y)
}

async function crashAndReopen(p) {
  const src = await p.locator('webview').getAttribute('src')
  const session = await p.context().browser().newBrowserCDPSession()
  const targets = (await session.send('Target.getTargets')).targetInfos.filter(
    (item) => item.type === 'webview' && item.url === src
  )
  assert.equal(targets.length, 1)
  const { sessionId } = await session.send('Target.attachToTarget', { targetId: targets[0].targetId })
  await session.send('Target.sendMessageToTarget', {
    sessionId,
    message: JSON.stringify({ id: 1, method: 'Page.crash' })
  })
  await session.detach()
  await button(p, 'Retry').click()
}

async function launchpad(open) {
  const settings = await open('settings', '/app/marketplace/plugins/cherry.github')
  await expect(settings.getByText('Default to draft PR').first()).toBeVisible()
  await expect(settings.getByText('GitHub CLI Status')).toBeVisible()
  await expect(button(settings, 'Recheck')).toBeVisible()
  await snap(settings, 'settings')
  const openPage = async (id, route, text) => {
    const p = await open(id, '/app/plugins/cherry.github/plugin.cherry.github.' + route)
    await view(p, text)
    expect(await guest(p, '[typeof window.api, typeof require]')).toEqual(['undefined', 'undefined'])
    const url = await guest(p, 'location.href')
    assert.ok(isPluginPage(url))
    const partition = await p.locator('webview').getAttribute('partition')
    assert.ok(partition)
    await snap(p, id)
    return { p, url, partition }
  }
  const inbox = await openPage('inbox', 'pr-review', 'Restore the widget label')
  state('partial-inbox')
  await clickGuest(inbox.p, '[aria-label="Refresh"]')
  await view(inbox.p, 'Some PR categories could not be loaded (Review requested)')
  assert.equal(await guest(inbox.p, "document.body.innerText.includes('No matching pull requests')"), false)
  await snap(inbox.p, 'incomplete-inbox')
  state('initial')
  await clickGuest(inbox.p, '[aria-label="Refresh"]')
  await view(inbox.p, 'Restore the widget label')
  const issues = await openPage('issues', 'issues', 'Widget label is missing')
  await fillGuest(issues.p, 'input', 'overflow')
  await view(issues.p, 'Widget overflow')
  await snap(issues.p, 'search')
  await clickGuest(issues.p, '[aria-label="Refresh"]')
  await view(issues.p, 'Widget overflow')
  assert.equal(await guest(issues.p, "document.querySelector('input').value"), 'overflow')
  console.log('Incomplete inbox, refresh and GitHub search passed')
  assert.notEqual(inbox.partition, issues.partition)
  assert.notEqual(inbox.url, issues.url)
  // A parent-domain cookie would cross fresh origins if the host reused an uncleared partition.
  await guest(inbox.p, "document.cookie = 'trial=before; Domain=plugin.invalid; Path=/; Secure'")
  assert.equal(await guest(inbox.p, 'document.cookie'), 'trial=before')
  assert.equal(await guest(issues.p, 'document.cookie'), '')
  await inbox.p.close()
  const reopened = await openPage('reopened', 'pr-review', 'Restore the widget label')
  assert.equal(reopened.partition, inbox.partition)
  assert.notEqual(reopened.url, inbox.url)
  assert.equal(await guest(reopened.p, 'document.cookie'), '')
  await reopened.p.close()
  await issues.p.close()
  await settings.close()
  console.log('Settings, concurrent page isolation and clean partition reuse passed')
}

async function workspacePreparations({ api, page }) {
  const { generation } = await githubState(api)
  const owner = { pluginId: 'cherry.github', generation }
  const list = async () => (await api('plugin.workspace.list', owner)).items
  const prepare = (item) =>
    page.evaluate(
      async (input) => {
        const events = []
        const off = window.api.ipcApi.on('plugin.workspace.progress', ({ operationId, progress }) => {
          if (operationId === input.operationId) events.push(progress)
        })
        try {
          return { result: await window.api.ipcApi.request('plugin.workspace.resolve', input), events }
        } finally {
          off()
        }
      },
      { ...owner, operationId: item.name, token: item.token, phase: 'prepare' }
    )
  const started = (name) => expect.poll(() => existsSync(join(resources, 'trial', name))).toBe(true)
  const cancelled = { ok: false, error: { code: 'CANCELLED' } }
  state('cloning')
  const items = await list()
  const widgets = items.find((item) => item.name === 'widgets')
  const first = prepare(widgets)
  await started('cloning')
  state('probing')
  const second = prepare(items.find((item) => item.name === 'tools'))
  await started('probing')
  await api('plugin.workspace.cancel', { ...owner, operationId: 'tools' })
  expect((await second).result).toMatchObject(cancelled)
  state('initial')
  const unchanged = await Promise.race([list(), first.then(() => [])])
  expect(unchanged[0]?.token).toBe(widgets.token)
  state('relogin')
  expect((await list())[0].token).not.toBe(widgets.token)
  const { result, events } = await first
  expect(result).toMatchObject(cancelled)
  expect(events.flatMap((event) => event.logLines ?? [])).toContain('x'.repeat(4096))
  expect(events.some((event) => event.percent === 75)).toBe(true)
  state('initial')
  await list()
  console.log('Parallel workspace cancellation, bounded Git output and login reset passed')
}

async function prepare({ api, data }, model) {
  const endpoint = 'openai-chat-completions'
  await data('POST', '/providers', {
    providerId: 'trial-review',
    name: 'Local trial',
    defaultChatEndpoint: endpoint,
    endpointConfigs: { [endpoint]: { baseUrl: model.baseUrl } },
    apiKeys: [{ id: 'trial', key: 'test-only', isEnabled: true }]
  })
  await data('PATCH', '/providers/trial-review', { isEnabled: true })
  await data('POST', '/models', [
    {
      providerId: 'trial-review',
      modelId: 'trial-chat',
      name: 'Trial Chat',
      supportsStreaming: true,
      endpointTypes: [endpoint]
    }
  ])
  await data('PATCH', '/models/trial-review::trial-chat', { isEnabled: true })
  const workspace = await api('ai.agent.workspace.register', { path: join(root, 'widgets'), name: 'Trial widgets' })
  const { sessionId } = await api('ai.agent.assistant_session.create', {
    workspace: { type: 'user', workspaceId: workspace.id }
  })
  await data('PATCH', '/agent-sessions/' + sessionId, {
    name: 'Review widget',
    isNameManuallyEdited: true,
    model: 'trial-review::trial-chat'
  })
  return sessionId
}

const review42 = (p) => p.getByRole('button', { name: /^#42 Restore the widget label · / })
const review17 = (p) => p.getByRole('button', { name: /^#17 Change the widget icon/ })
async function overview(p, review = review42) {
  const summary = p.getByRole('region', { name: 'Pull Requests', exact: true }).first()
  if (!(await summary.isVisible())) await button(p, 'Overview').click()
  const toggle = summary.getByRole('button', { name: /^Pull Requests [12]$/ })
  await expect(toggle).toBeVisible()
  if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click()
  await expect(review(summary)).toBeInViewport({ ratio: 1 })
  await expect(summary.getByRole('table')).toHaveCount(0)
  return summary
}

async function enableSessionBadge(p, name, indicator) {
  if (await button(p, 'Show Sidebar').isVisible()) await button(p, 'Show Sidebar').click()
  if (await button(p, 'Expand').isVisible()) await button(p, 'Expand').click()
  await expect(indicator).toHaveCount(0)
  await button(p, 'List options').press('Enter')
  await p.getByRole('menuitem', { name: 'Session display' }).press('ArrowRight')
  const badge = p.getByRole('menuitemcheckbox', { name, exact: true })
  await expect(badge).toHaveAttribute('aria-checked', 'false')
  await badge.press('Enter')
  await expect(badge).toHaveAttribute('aria-checked', 'true')
  await p.keyboard.press('Escape')
  await p.keyboard.press('Escape')
}

async function sharedReview(p, { open, api }) {
  const reads = () => readFileSync(join(resources, 'trial/detail-reads'), 'utf8').length
  const before = reads()
  const inbox = await open('shared', '/app/plugins/cherry.github/plugin.cherry.github.pr-review')
  await view(inbox, 'Render a label for each widget.')
  assert.equal(reads(), before, 'Opening the same PR should reuse its detail')
  const toggleReview = () =>
    guest(p, `[...document.querySelectorAll('button')].find(b => b.innerText.trim() === 'Review').click()`)
  await toggleReview()
  const draft = 'Keep this draft in the review window'
  await fillGuest(p, 'textarea[name="review"]', draft)
  for (const [i, mode, title] of [
    [1, 'refreshed', 'Updated in both windows'],
    [2, 'manual', 'Refreshed from the inbox'],
    [3, 'more-checks', 'Restore the widget label']
  ]) {
    state(mode)
    if (mode === 'refreshed') {
      const { generation } = await githubState(api)
      const result = await api('plugin.rpc.call', {
        pluginId: 'cherry.github',
        generation,
        path: ['inbox', 'comment'],
        input: { owner: 'trial', repo: 'widgets', number: 42, body: 'Trial refresh' }
      })
      assert.ok(result.ok, JSON.stringify(result.error))
    } else if (mode === 'manual') {
      await inbox.bringToFront()
      await clickGuest(inbox, '[aria-label="Refresh"]')
    } else {
      await api('plugin.clear_cache', { pluginId: 'cherry.github' })
    }
    await view(p, title)
    await expect(
      p.getByRole('button', { name: mode === 'more-checks' ? '#42 · Failed' : '#42 · 2 checks failed', exact: true })
    ).toBeVisible()
    await expect.poll(() => guest(inbox, "document.querySelector('h2')?.innerText")).toBe(title)
    assert.equal(reads(), before + i, 'Both windows must share a single new detail read')
    if (mode !== 'more-checks') await snap(inbox, 'shared-' + mode)
    assert.equal(await guest(p, "document.querySelector('textarea[name=review]')?.value"), draft)
    assert.equal(
      await guest(
        inbox,
        `[...document.querySelectorAll('textarea, input')].some(el => el.value.includes(` + JSON.stringify(draft) + '))'
      ),
      false
    )
  }
  await toggleReview()
  await expect.poll(() => guest(p, "document.querySelector('textarea[name=review]') === null")).toBe(true)
  await inbox.close()
  await p.bringToFront()
  console.log('Shared review refresh after comment, user click and cache clear, and private page draft passed')
}

async function review(p, model, host, sessionId) {
  const { data } = host
  await expect(button(p, 'Overview')).toBeVisible()
  const badge = p.getByRole('button', { name: /^#42 · / })
  await enableSessionBadge(p, 'PR status', badge)
  const summary = await overview(p)
  await review42(summary).focus()
  const check = (text) => p.getByText(text, { exact: true })
  await expect(badge).toHaveAccessibleName('#42 · 2 checks failed')
  await expect(badge).toHaveAttribute('title', '#42 · 2 checks failed')
  await expect(review42(summary)).toHaveAccessibleName(/· Failed$/)
  await expect(button(p, 'View PR')).toHaveCount(0)
  await expect(button(p, 'Create PR')).toHaveCount(0)
  await expect(button(summary, 'Pull Requests 1')).toBeVisible()
  await expect(p.locator('webview')).toHaveCount(0)
  await expect.poll(() => pluginWorkers(p)).toEqual([githubVersion])
  await expect(button(summary, 'Failed only')).toHaveCount(0)
  await expect(summary.getByRole('button', { name: /^#42 / })).toHaveCount(1)
  await expect(review42(summary).getByText('Failed', { exact: true })).toBeVisible()
  await snap(p, 'initial')
  assert.ok(calls(sessionId).includes('read ' + sessionId))
  state('green')
  console.log('Waiting for the normal one-minute refresh without a mounted plugin page')
  const seen = new Set(p.context().pages())
  const track = (page) => seen.add(page)
  p.context().on('page', track)
  await expect(review42(summary)).toHaveAccessibleName(/· Passed$/, { timeout: 90000 })
  await expect(review42(summary)).toBeFocused()
  await expect(badge).toHaveAccessibleName('#42 · Passed')
  p.context().off('page', track)
  assert.ok(![...seen].some((page) => isPluginPage(page.url())))
  await snap(p, 'green')
  state('more-checks')
  await p.keyboard.press('Space')
  await view(p, 'Restore the widget label')
  await expect(p.getByRole('tab', { name: '#42 · Open', exact: true })).toBeVisible()
  assert.equal(calls(sessionId).filter((call) => call === 'select').length, 1)
  await sharedReview(p, host)
  await clickGuest(p, '[role=tab][title="Checks"]')
  await view(p, 'Showing 1 of 1001 checks')
  await view(p, 'Failed')
  await snap(p, 'more-checks')
  await clickGuest(p, '[role=tab][title="Files changed"]')
  await view(p, "'Preview'")
  state('green')
  const family = await p.evaluate(() => getComputedStyle(document.body).fontFamily)
  assert.equal(await guest(p, 'getComputedStyle(document.body).fontFamily'), family)
  assert.ok(
    await guest(p, `document.fonts.ready.then(fonts=>[...fonts].some(f=>f.family==='Ubuntu' && f.status==='loaded'))`)
  )
  const quoteButton = '[aria-label="Quote lines in draft"]'
  const disabled = () => guest(p, `document.querySelector('${quoteButton}').disabled`)
  const box = p.locator('[contenteditable=true]').first()
  const draft = 'Review the edge case before changing it.'
  await box.click()
  await p.keyboard.insertText(draft)
  await clickGuest(p, '[aria-label="+ L1"]')
  await expect.poll(disabled).toBe(false)
  await guest(
    p,
    `document.querySelector('[aria-label="+ L100"]').dispatchEvent(new MouseEvent('click', { shiftKey: true, bubbles:true }))`
  )
  await expect.poll(disabled).toBe(true)
  await view(p, '/ 8192')
  await snap(p, 'quote-limit')
  await clickGuest(p, '[aria-label="+ L1"]')
  await clickGuest(p, quoteButton)
  await expect(button(p, 'Quote')).toBeVisible()
  await expect(p.locator('body')).toContainText('b'.repeat(40))
  await snap(p, 'confirm')
  // Lose connectivity in the same turn, after the click and before the host's decision returns.
  await button(p, 'Quote').evaluate((button) => {
    button.click()
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false })
  })
  try {
    await expect(check('Save failed')).toBeVisible()
    await expect(p.locator('.node-composerToken')).toHaveCount(0)
    await expect(box).toContainText(draft)
    await snap(p, 'quote-offline')
  } finally {
    await p.evaluate(() => delete navigator.onLine)
  }
  await clickGuest(p, quoteButton)
  await button(p, 'Quote').click()
  const quote = p.locator('.node-composerToken').first()
  await expect(quote).toBeVisible()
  await expect(box).toContainText(draft)
  await snap(p, 'quote')
  state('advanced')
  await crashAndReopen(p)
  await view(p, 'Restore the widget label')
  await clickGuest(p, '[role=tab][title="Files changed"]')
  await view(p, "'Published'")
  await quote.hover()
  await expect(p.locator('body')).toContainText("'Preview'")
  await expect(p.locator('[data-slot=tooltip-content]').first()).toHaveCSS('opacity', '1')
  await snap(p, 'pinned')
  const sent = () => model.wireRequests.filter((r) => JSON.stringify(r.body).includes(draft))
  assert.equal(sent().length, 0)
  await p.keyboard.press('Escape')
  await box.focus()
  await p.keyboard.press('End')
  await p.keyboard.press('Enter')
  const body = p.locator('body')
  await expect(body).toContainText('REVIEW_STARTED')
  await snap(p, 'running')
  await button(p, 'Close #42 · Open').click()
  await expect(p.locator('webview')).toHaveCount(0)
  await expect(body).not.toContainText('REVIEW_FINISHED')
  await expect(body).toContainText('REVIEW_FINISHED', { timeout: 45000 })
  await expect
    .poll(async () => {
      const { items } = await data('GET', '/agent-sessions/' + sessionId + '/messages')
      return items.find((m) => m.role === 'assistant' && m.searchableText.includes('REVIEW_FINISHED'))?.status
    })
    .toBe('success')
  await snap(p, 'finished')
  await badge.click()
  await view(p, 'Restore the widget label')
  await expect(p.getByRole('tab', { name: '#42 · Open', exact: true })).toBeVisible()
  await button(p, 'Close #42 · Open').click()
  await expect(p.locator('webview')).toHaveCount(0)
  const submitted = JSON.stringify(sent()[0]?.body)
  for (const expected of ['widget.ts', 'b'.repeat(40), 'Preview', 'RIGHT L1'])
    assert.ok(submitted?.includes(expected), expected)
  console.log('Checks refreshed, excerpt pinned, turn completed after the page closed')
}

async function refreshReviews(api, mode) {
  state(mode)
  await api('plugin.clear_cache', { pluginId: 'cherry.github' })
}

async function filterReviews(p, { api }, sessionId) {
  await refreshReviews(api, 'reorder')
  const summary = await overview(p)
  const current = summary.getByRole('button', { name: /^#43 Update widget spacing/ })
  await expect(current).toBeVisible()
  await expect(button(summary, 'Pull Requests 2')).toBeVisible()
  const badge = p.getByRole('button', { name: '#43 · Passed · +1', exact: true })
  await expect(badge).toBeVisible()
  await expect(button(summary, 'Failed only')).toBeVisible()
  const before = calls(sessionId)
  await button(summary, 'Failed only').click()
  await expect(button(summary, 'Reset filters')).toBeFocused()
  await expect(current).toHaveCount(0)
  await p.keyboard.press('Enter')
  await expect(button(summary, 'Failed only')).toBeFocused()
  await expect(current).toBeVisible()
  await p.keyboard.press('Space')
  await expect(button(summary, 'Reset filters')).toBeFocused()
  await expect(review42(summary)).toBeVisible()
  await expect(current).toHaveCount(0)
  await expect(badge).toBeVisible()
  assert.deepEqual(calls(sessionId), before, 'Filtering must not reread or select a review')
  await snap(p, 'filtered')
  await refreshReviews(api, 'all-passed')
  await expect(summary.getByText('No pull requests have failed checks.')).toBeVisible()
  await expect(button(summary, 'Pull Requests 2')).toBeVisible()
  await button(summary, 'Reset filters').click()
  await expect(review42(summary)).toHaveAccessibleName(/· Passed$/)
  await expect(current).toBeVisible()
  await snap(p, 'multiple')
  console.log('Filtered two reviews locally and preserved the selection and badge')
}

async function create(p, { api }) {
  await overview(p)
  await refreshReviews(api, 'create')
  await expect(button(p, 'Create PR')).toBeVisible()
  await expect(button(p, 'View PR')).toHaveCount(0)
  await snap(p, 'create-overview')
  await button(p, 'Create PR').click()
  await view(p, 'fix/label')
  await view(p, 'main')
  const title = 'Use scoped choices'
  await fillGuest(p, 'form input[name=title]', title)
  await fillGuest(p, 'textarea[name=body]', 'Check handoff')
  await clickGuest(p, 'form button[type=submit]')
  await expect(button(p, 'Confirm')).toBeVisible()
  assert.ok(!existsSync(created))
  assert.equal(commands(), '')
  await snap(p, 'create')
  await button(p, 'Confirm').click()
  await expect.poll(commands).toBe(oneCommand)
  assert.deepEqual(writes(), [
    [
      'pr',
      'create',
      '-R',
      'github.com/trial/widgets',
      '--head',
      'fix/label',
      '--title',
      title,
      '--body',
      'Check handoff',
      '--base',
      'main'
    ]
  ])
  await crashAndReopen(p)
  await view(p, 'fix/label')
  await view(p, 'main')
  assert.equal(await guest(p, "document.querySelector('form input[name=title]').value"), '')
  state('initial')
  await clickGuest(p, '[aria-label="Refresh"]')
  await view(p, 'Pull request #42 is already open')
  assert.equal(await guest(p, "document.querySelector('form') === null"), true)
  await snap(p, 'existing')
}

async function restore({ api, open }, sessionId) {
  const p = await open('review', '/app/agents?sessionId=' + sessionId)
  await expect(button(p, 'Overview')).toBeVisible()
  const summary = await overview(p)
  await expect(summary.getByRole('button', { name: /^#\d+ / })).toHaveText([/#43/, /#42/])
  await expect(button(summary, 'Pull Requests 2')).toBeVisible()
  await expect(button(summary, 'Failed only')).toBeVisible()
  // A restored right panel can mount the same summary alongside Overview.
  const views = await review42(p).count()
  await expect.poll(() => pluginWorkers(p)).toEqual(Array(views).fill(githubVersion))
  const previous = await review42(summary).elementHandle()
  state('relogin')
  await previous.click()
  await expect.poll(() => previous.evaluate((button) => button.isConnected)).toBe(false)
  await expect(button(summary, 'Failed only')).toBeVisible()
  await expect(summary.getByRole('button', { name: /^#\d+ / })).toHaveText([/#43/, /#42/])
  await expect(p.locator('webview')).toHaveCount(0)
  await snap(p, 'reordered')
  console.log('Same viewer signed in again, old selection retired and summary reloaded')
  await review42(summary).click()
  await view(p, 'Restore the widget label')
  await view(p, '#42')
  await snap(p, 'restored')
  const tiles = await open('launchpad', '/app/launchpad')
  const review = tiles.getByRole('button', { name: 'Review PR', exact: true })
  const issues = tiles.getByRole('button', { name: 'Issues', exact: true })
  await checkArtwork(review.locator('img'), 'pr-review.svg')
  await checkArtwork(issues.locator('img'), 'issues.svg')
  await snap(tiles, 'launchpad')
  await api('plugin.set_enabled', { pluginId: 'cherry.github', enabled: false })
  await expect(review).toHaveCount(0)
  await expect(issues).toHaveCount(0)
  await tiles.close()
  await expect(p.locator('webview')).toHaveCount(0)
  await expect(review42(p)).toHaveCount(0)
  await expect(button(p, 'View PR')).toHaveCount(0)
  await expect.poll(() => pluginWorkers(p)).toEqual([])
  await snap(p, 'disabled')
  await p.close()
  console.log('Restart, reordered reviews, correct target and disable passed')
}

async function checkSlotLayout(page) {
  const { reference, first, second } = await page.evaluate(async () => {
    const { measureShortcut } = await import(new URL('../../slot-layout.js', location.href).href)
    return {
      reference: await measureShortcut(),
      first: await measureShortcut('cherry.git'),
      second: await measureShortcut('cherry.github')
    }
  })
  for (const { width, lines, icon, button } of reference) {
    assert.equal(lines, 1)
    assert.ok(icon.every((size) => size > 0))
    assert.ok(button[2] > 0 && button[0] + button[2] <= width)
  }
  assert.deepEqual(first, reference)
  assert.deepEqual(second, reference)
}

async function gitControls({ api, data, open, page }, sessionId, model) {
  await page.evaluate(() => window.api.preference.set('feature.quick_assistant.model_id', 'trial-review::trial-chat'))
  const drafts = () => model.wireRequests.filter((r) => JSON.stringify(r.body).includes('Local changes')).length
  const workspacePath = join(root, 'widgets')
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: workspacePath,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1'
      }
    }).trim()
  const { generation } = await gitState(api)
  const changes = async (method, input) => {
    const result = await api('plugin.rpc.call', {
      pluginId: 'cherry.git',
      generation,
      path: ['changes', method],
      input: { workspacePath, ...input }
    })
    assert.ok(result.ok, JSON.stringify(result.error))
    return result.data
  }
  const [turn] = await changes('turns', { sessionId })
  expect(turn).toMatchObject({ sessionId, status: 'completed', completeness: 'complete', fileCount: 0 })
  assert.equal(turn.afterTreeOid, turn.beforeTreeOid)
  assert.equal(git('diff', '--name-only', turn.beforeTreeOid, turn.afterTreeOid), '')
  const history = await changes('scopes', { history: true, sessionId })
  assert.ok(!history.some((entry) => entry.kind === 'turn'))

  // The branch selector belongs to the new task composer.
  const { workspaceId, agentId } = await data('GET', '/agent-sessions/' + sessionId)
  const task = await api('ai.agent.assistant_session.create', { workspace: { type: 'user', workspaceId } })
  const p = await open('review', '/app/agents?sessionId=' + task.sessionId)
  const picker = p.getByTestId('vcs-branch-switcher-trigger').first()
  await expect(picker).toContainText('fix/label')
  await picker.click()
  const topic = p.getByRole('option', { name: /^topic\b/ }).first()
  await expect(topic).toBeVisible()
  await snap(p, 'git-picker')
  await topic.click()
  await expect(picker).toContainText('topic')
  assert.equal(git('branch', '--show-current'), 'topic')
  const filePath = 'trial.txt'
  writeFileSync(join(workspacePath, filePath), 'Local edit\n', { flag: 'wx' })
  await picker.click()
  await p
    .getByRole('option', { name: /^fix\/label\b/ })
    .first()
    .click()
  const choices = p.getByRole('dialog', { name: 'Uncommitted changes detected' })
  await expect(button(choices, 'Carry changes')).toBeEnabled()
  await expect(button(choices, 'Stash & switch')).toBeEnabled()
  await snap(p, 'git-switch-options')
  await button(choices, 'Cancel').click()
  await expect(choices).toHaveCount(0)
  assert.equal(git('branch', '--show-current'), 'topic')
  const { id: scopeId } = (await changes('scopes', { sessionId, history: false })).find(
    (item) => item.labelKey === 'changes.scope.working'
  )
  const files = await changes('summary', { scopeId })
  const added = files.find((file) => file.path === filePath)
  assert.ok(added)
  const working = await changes('fileDiff', { filePath, scopeId, kind: added.kind })
  assert.ok(working.patch.includes('+Local edit'))
  await changes('stage', { paths: [filePath] })
  assert.equal(git('diff', '--cached', '--name-only'), filePath)
  await button(p, 'Overview').click()
  const actionsMenu = p.getByRole('button', { name: 'Git actions', exact: true }).first()
  const row = p.getByRole('button', { name: /^Changes (vs |Working tree)/ }).first()
  await expect(actionsMenu).toBeVisible()
  await expect(row).toContainText('+1')
  await p.bringToFront()
  await actionsMenu.focus()
  await p.keyboard.press('Shift+Tab')
  const breakdown = p.getByRole('tooltip').filter({ hasText: 'Total' }).first()
  await expect(row).toBeFocused()
  await expect(breakdown).toBeVisible()
  await snap(p, 'git-changes')
  await actionsMenu.focus()
  await expect(breakdown).toHaveCount(0)
  assert.equal(drafts(), 0)
  const before = git('rev-parse', 'HEAD')
  await actionsMenu.click()
  await p.getByRole('menuitem', { name: 'Commit', exact: true }).click()
  const dialog = p.getByRole('dialog', { name: 'Commit changes' })
  await expect(dialog.getByRole('textbox')).toHaveValue('Save local changes')
  assert.equal(drafts(), 1)
  assert.equal(git('rev-parse', 'HEAD'), before)
  await dialog.getByRole('textbox').fill('Save trial edit')
  await snap(p, 'git-commit')
  await button(dialog, 'Commit').click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => git('log', '-1', '--format=%s')).toBe('Save trial edit')
  const sha = git('rev-parse', 'HEAD')
  assert.equal(git('rev-parse', 'HEAD^'), before)
  assert.equal(git('show', 'HEAD:' + filePath), 'Local edit')
  assert.equal(drafts(), 1)
  const commit = (await changes('scopes', { history: true, sessionId })).find(
    (entry) => entry.kind === 'snapshot' && sha.startsWith(entry.values.sha)
  )
  assert.ok(commit)
  const [file] = await changes('summary', { scopeId: commit.id })
  assert.equal(file.path, filePath)
  const committed = await changes('fileDiff', { filePath, scopeId: commit.id, kind: file.kind })
  assert.ok(committed.patch.includes('+Local edit'))

  await p.keyboard.press('Escape')
  const toggle = p.getByRole('checkbox', { name: 'New worktree' }).first()
  const base = p.getByTestId('worktree-base-ref-trigger').first()
  await toggle.click()
  await base.click()
  await expect(topic).toBeVisible()
  await snap(p, 'git-worktree-base')
  await topic.click()
  await expect(base).toHaveText('Based on topic')
  await toggle.click()
  await expect(picker).toContainText('topic')

  const branch = 'cherry/worktree-37a94b'
  const session = await api('agent.workspace.environment.create_session', {
    operationId: crypto.randomUUID(),
    agentId,
    workspaceId,
    name: 'Isolated worktree',
    pluginId: 'cherry.git',
    provisionerId: 'worktree',
    options: { branch, baseRef: 'topic' }
  })
  const { environments } = await api('agent.workspace.environment.list_by_workspace', { workspaceId })
  const tree = environments.find((env) => env.id === session.environmentId)
  expect(tree).toMatchObject({ pluginId: 'cherry.git', provisionerId: 'worktree' })
  assert.ok(realpathSync(tree.path).startsWith(realpathSync(join(root, 'profile')) + '/'))
  const badge = p.getByRole('img', { name: branch, exact: true })
  await enableSessionBadge(p, 'Worktree', badge)
  await expect(badge).toHaveAttribute('title', branch)
  const name = badge.getByText(branch, { exact: true })
  await expect(name).toHaveCSS('text-overflow', 'ellipsis')
  await expect(name).toHaveCSS('white-space', 'nowrap')
  assert.ok((await name.boundingBox()).height <= (await badge.boundingBox()).height)
  await snap(p, 'git-worktree-badge')
  assert.equal(readFileSync(join(tree.path, filePath), 'utf8'), 'Local edit\n')
  const marker = join(tree.path, 'untracked.txt')
  writeFileSync(marker, 'Keep local changes', { flag: 'wx' })
  await api('plugin.set_enabled', { pluginId: 'cherry.git', enabled: false })
  await expect(picker).toHaveCount(0)
  await expect(actionsMenu).toHaveCount(0)
  console.log('Restored unchanged turn, checkout, working and committed diffs, and worktree creation passed')
  return { session, tree, marker }
}

async function preserveCheckout({ api, data }, { session, tree, marker }) {
  const pluginId = 'cherry.git'
  const workspaceId = session.workspaceId
  const providers = () => api('agent.workspace.environment.list_provisioners', { workspaceId })
  const checkCheckout = async () => {
    const { environments } = await api('agent.workspace.environment.list_by_workspace', { workspaceId })
    expect(environments).toContainEqual(expect.objectContaining({ id: tree.id, path: tree.path, pluginId }))
    assert.equal((await data('GET', '/agent-sessions/' + session.id)).environmentId, tree.id)
    assert.equal(readFileSync(marker, 'utf8'), 'Keep local changes')
  }
  expect(await providers()).toEqual([])
  await api('plugin.set_enabled', { pluginId, enabled: true })
  await api('plugin.clear_data', { pluginId })
  await checkCheckout()
  expect(await providers()).toMatchObject([{ pluginId, provisionerId: 'worktree' }])
  await api('plugin.uninstall', { pluginId })
  expect(await gitState(api)).toBeUndefined()
  expect(await providers()).toEqual([])
  await checkCheckout()
  console.log('Clear data and uninstall kept the session, worktree and untracked file')
}

async function verifyWorkflow(model) {
  model.addFixture({ match: { userMessage: /Local changes/ }, response: { content: 'Save local changes' } })
  model.addFixture({
    match: { userMessage: /Review the edge case/ },
    response: {
      content: 'REVIEW_STARTED. ' + 'The label matches the selected revision. '.repeat(10) + 'REVIEW_FINISHED.'
    },
    chunkSize: 7,
    latency: 100
  })
  model.addFixture({ match: {}, response: { content: 'Fixture response' } })
  const sessionId = await launch(async (host) => {
    expect(requests()).toEqual([])
    await installPackage(host, 'GitHub', 'package.tgz')
    await launchpad(host.open)
    expect(await gitState(host.api)).toBeUndefined()
    await installPackage(host, 'Git', 'git/package.tgz')
    await checkSlotLayout(host.page)
    await workspacePreparations(host)
    const sessionId = await prepare(host, model)
    const route = '/app/agents?sessionId=' + sessionId
    const p = await host.open('review', route)
    await review(p, model, host, sessionId)
    await filterReviews(p, host, sessionId)
    await create(p, host)
    return sessionId
  })
  state('reorder')
  const beforeRestart = requests()
  const catalog = join(resources, 'trial/catalog.json')
  let checkout
  renameSync(catalog, catalog + '.offline')
  try {
    checkout = await launch(async (host) => {
      expect(await githubState(host.api)).toMatchObject({ runtimeState: 'active', builtin: false })
      expect(await gitState(host.api)).toMatchObject({ runtimeState: 'active', builtin: false })
      expect(requests()).toEqual([...beforeRestart, 'catalog.json'])
      await restore(host, sessionId)
      return gitControls(host, sessionId, model)
    })
  } finally {
    renameSync(catalog + '.offline', catalog)
  }
  const beforeDisabledRestart = requests()
  await launch(async ({ api, data }) => {
    expect(await githubState(api)).toMatchObject({
      installState: 'installed-disabled',
      runtimeState: 'dormant',
      builtin: false
    })
    expect(await gitState(api)).toMatchObject({
      installState: 'installed-disabled',
      runtimeState: 'dormant',
      builtin: false
    })
    expect(requests()).toEqual(beforeDisabledRestart)
    await preserveCheckout({ api, data }, checkout)
  })
  assert.equal(commands(), oneCommand, 'Expected just the approved command across recovery and restart')
  assert.equal(writes().length, 1)
  console.log('One approved local creation, no replay after crash or restart')
}

async function pluginWorkerEntries(p) {
  const found = []
  for (const w of p.workers()) {
    const version = await w
      .evaluate(
        (original) => (self.name === 'cherry-plugin-view' ? self.trialVersion || original : null),
        githubVersion
      )
      .catch(() => null)
    if (version) found.push({ worker: w, version })
  }
  return found
}
async function pluginWorkers(p) {
  return (await pluginWorkerEntries(p)).map(({ version }) => version)
}
const reviewReads = () => {
  const file = join(resources, 'trial/mcp-reads')
  return existsSync(file) ? readFileSync(file, 'utf8') : ''
}

async function mountReview({ data }, sessionId) {
  const { agentId } = await data('GET', '/agent-sessions/' + sessionId)
  const agent = '/agents/' + agentId
  const servers = async () =>
    (await data('GET', '/mcp-servers')).items.filter((s) => s.sourcePluginId === 'cherry.github')
  const entries = await servers()
  expect(entries).toHaveLength(1)
  const [server] = entries
  expect((await data('GET', agent)).mcps ?? []).not.toContain(server.id)
  await data('PATCH', agent, { mcps: [server.id] })
  const access = (name, field, value) =>
    data('PATCH', '/mcp-servers/' + server.id + '/tool-access', {
      kind: 'tool',
      server: server.name,
      name,
      field,
      value
    })
  return { id: server.id, access }
}

async function checkReviewMount(data, sessionId, serverId) {
  const { agentId } = await data('GET', '/agent-sessions/' + sessionId)
  const { items } = await data('GET', '/mcp-servers')
  expect(items.filter((s) => s.sourcePluginId === 'cherry.github')).toMatchObject([
    { id: serverId, toolSettings: { get_pull_request: { enabled: false } } }
  ])
  expect((await data('GET', '/agents/' + agentId)).mcps).toEqual([serverId])
  expect(reviewReads()).toBe('42\n42\n')
}

function reviewTurn(model, serverId, sessionId, name, hidden = false) {
  const prefix = ('mcp__' + serverId + '__').replaceAll('-', '_')
  const prompt = (hidden ? 'Disabled review ' : 'Trial review ') + name
  const searchId = (hidden ? 'hidden_' : 'find_') + name
  const readId = 'call_' + name
  const done = hidden ? 'Hidden after restart' : 'Done ' + name
  const call = (id, tool, args) => ({ toolCalls: [{ id, name: tool, arguments: JSON.stringify(args) }] })
  if (!hidden) model.addFixture({ match: { toolCallId: readId }, response: { content: done } })
  model.addFixture({
    match: { toolCallId: searchId },
    response: hidden ? { content: done } : call(readId, prefix + name, { number: 42 })
  })
  model.addFixture({
    match: { userMessage: prompt },
    response: call(searchId, 'tool_search', { query: 'pull_request', limit: 10 })
  })
  return async (p, data) => {
    await p.bringToFront()
    await expect(p.locator('webview')).toHaveCount(0)
    const box = p.locator('[contenteditable=true]').first()
    await box.click()
    await p.keyboard.insertText(prompt)
    await p.keyboard.press('Enter')
    const reply = (id) => model.wireRequests.find((r) => r.body.messages?.at(-1)?.tool_call_id === id)?.body
    await expect.poll(() => !!reply(searchId)).toBe(true)
    const offered = reply(searchId).tools.map((t) => t.function.name)
    expect(offered.filter((t) => t.startsWith(prefix))).toEqual(hidden ? [] : [prefix + name])
    return async () => {
      if (!hidden) await expect.poll(() => reply(readId)?.messages.at(-1).content).toContain('Restore the widget label')
      await expect
        .poll(async () => {
          const { items } = await data('GET', '/agent-sessions/' + sessionId + '/messages')
          return items.find((m) => m.role === 'assistant' && m.searchableText.includes(done))?.status
        })
        .toBe('success')
      await snap(p, hidden ? 'mcp-disabled' : 'mcp-' + name)
      console.log(hidden ? 'Disabled tool hidden after restart' : 'Mounted Agent read PR 42 through', name)
    }
  }
}

async function verifyUpdates(model) {
  const pluginId = 'cherry.github'
  const { sessionId, serverId, disabled } = await launch(async (host) => {
    const { api, open, data, page } = host
    await installPackage(host, 'GitHub', 'package.tgz')
    await installPackage(host, 'Git', 'git/package.tgz')
    const git = await gitState(api)
    const start = await githubState(api)
    expect(start.version).toBe(githubVersion)
    expect(git.version).toBe(gitVersion)
    const sessionId = await prepare(host, model)
    const review = await mountReview(host, sessionId)
    const initial = reviewTurn(model, review.id, sessionId, 'get_pull_request')
    const replacement = reviewTurn(model, review.id, sessionId, 'read_pull_request')
    const disabled = reviewTurn(model, review.id, sessionId, 'get_pull_request', true)
    model.addFixture({ match: {}, response: { content: 'Fixture response' } })
    const route = '/app/agents?sessionId=' + sessionId
    const p = await open('review', route)
    await p.bringToFront()
    await review.access('get_pull_request', 'autoApprove', true)
    const complete = await initial(p, data)
    await complete()
    expect(reviewReads()).toBe('42\n')
    await review.access('get_pull_request', 'enabled', false)
    const summary = await overview(p)
    await expect(button(summary, 'Failed only')).toHaveCount(0)
    await expect.poll(() => pluginWorkers(p)).toEqual([githubVersion])
    const q = await open('review-b', route, p)
    assert.notEqual(p, q)
    await q.bringToFront()
    await overview(q)
    await expect.poll(() => pluginWorkers(q)).toEqual([githubVersion])
    await p.bringToFront()
    await overview(p)
    const { workspaceId } = await data('GET', '/agent-sessions/' + sessionId)
    const owner = { pluginId, generation: start.generation, instance: crypto.randomUUID() }
    const scope = { sessionId, workspaceId, workspacePath: join(root, 'widgets'), environmentId: null, locale: 'en-US' }
    const reading = await api('plugin.surface.read', { ...owner, scope, demand: ['badge'] })
    assert.ok(reading.badge.label.startsWith('#42'))
    assert.ok(reading.badge.actionRef)
    const late = { ...owner, revision: reading.revision, slot: 'badge', ref: reading.badge.actionRef }
    await review42(summary).press('Enter')
    await view(p, 'Restore the widget label')
    await clickGuest(p, '[role=tab][title="Files changed"]')
    await view(p, "'Preview'")
    const line = '[aria-label="+ L1"]'
    await clickGuest(p, line)
    const selected = () => guest(p, `document.querySelector('${line}').getAttribute('aria-pressed')`)
    await expect.poll(selected).toBe('true')
    await snap(p, 'unsaved-review')
    const settings = await open('updates', '/app/marketplace')
    const current = () => api('plugin.get', { pluginId })
    async function update(sequence, version, reason, source = settings) {
      const dir = join(resources, 'trial')
      renameSync(join(dir, 'catalog-' + sequence + '.json'), join(dir, 'catalog.json'))
      // Delay live approval until the new version has already started after restart.
      if (sequence !== restartUpdate)
        renameSync(join(dir, 'approvals-' + sequence + '.json'), join(dir, 'approvals.json'))
      await source.bringToFront()
      const before = requests()
      const dialog = source.getByRole('dialog')
      let offer
      if (source === settings) offer = await discover(settings, 'GitHub', version + '/metadata.json')
      else {
        await button(source, 'Check for updates').click()
        offer = dialog.getByRole('listitem')
        await expect(offer).toHaveCount(1)
        expect(requests()).toEqual([...before, 'catalog.json', 'approvals.json'])
        await expect(offer.getByText('GitHub', { exact: true })).toBeVisible()
      }
      await expect(offer).toContainText((await githubState(api)).version + ' → ' + version)
      await snap(source, 'offer-' + version)
      const listed = requests()
      await button(offer, 'Download').click()
      await expect(dialog.getByText(reason)).toBeVisible()
      expect(requests()).toEqual([...listed, version + '/package.tgz'])
      await snap(source, 'review-' + version)
      await button(dialog, 'Update').click()
      await expect(dialog).toHaveCount(0)
    }
    await update(incompatible, firstUpdate, /Close plugin pages/)
    expect(await current()).toMatchObject({
      version: githubVersion,
      runtimeState: 'active',
      official: { pending: { version: firstUpdate, timing: 'busy' } }
    })
    assert.equal(await selected(), 'true')
    const updatedOffer = settings.getByRole('article', { name: 'GitHub', exact: true })
    await expect(button(updatedOffer, 'Manage')).toBeVisible()
    await openInstalledPlugins(settings)
    const pending = settings.getByText('Update pending', { exact: false }).filter({ hasText: firstUpdate })
    await expect(pending.first()).toBeVisible()
    await pending.last().scrollIntoViewIfNeeded()
    await snap(settings, 'pending-list')
    const detail = await open('access', '/app/marketplace/plugins/cherry.github')
    await detail.bringToFront()
    await expect(detail.getByText(/Close plugin pages/)).toBeVisible()
    await snap(detail, 'pending-detail')
    const grant = detail.getByRole('switch', { name: 'Provide context to the agent' })
    await grant.click()
    await expect(grant).not.toBeChecked()
    await p.bringToFront()
    await button(p, 'Close #42 · Open').click()
    await expect(p.locator('webview')).toHaveCount(0)
    state('seventeen')
    await detail.bringToFront()
    await expect.poll(current).toMatchObject({ official: { pending: { timing: 'live' } } })
    await button(detail, 'Retry').click()
    await expect.poll(() => current()).toMatchObject({ version: firstUpdate, runtimeState: 'active' })
    expect(requests().filter((n) => n === firstUpdate + '/package.tgz')).toHaveLength(1)
    assert.ok((await githubState(api)).generation > start.generation)
    const stale = await page.evaluate((input) => window.api.ipcApi.request('plugin.surface.invoke', input), late)
    expect(stale).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } })
    console.log('Late badge click on #42 rejected')
    async function inspectWindows(version) {
      await expect(grant).not.toBeChecked()
      expect((await current()).official.denied).toEqual(['agent.context.provide'])
      const registrations = (await api('plugin.list')).filter((p) => p.id === pluginId)
      expect(registrations).toHaveLength(1)
      expect(registrations[0]).toMatchObject({ version, runtimeState: 'active' })
      expect(await gitState(api)).toMatchObject({
        version: git.version,
        generation: git.generation,
        runtimeState: 'active'
      })
      for (const win of [p, q]) {
        await win.bringToFront()
        const region = await overview(win, review17)
        await expect.poll(() => pluginWorkers(win)).toEqual([version])
        const row = review17(region)
        const inset = () =>
          row.evaluate((el) => el.querySelector('svg').getBoundingClientRect().left - el.getBoundingClientRect().left)
        await expect.poll(inset).toBe(version === liveUpdate ? 8 : 4)
        await snap(win, 'live-' + version + '-' + (win === p ? 'a' : 'b'))
        await review17(region).click()
        await view(win, 'Change the widget icon')
        await view(win, '#17')
        assert.equal(await guest(win, 'document.title'), 'GitHub ' + version)
        await button(win, 'Close #17 · Open').click()
        await expect(win.locator('webview')).toHaveCount(0)
      }
      console.log('Two windows with updated page and Worker', version)
    }
    await inspectWindows(firstUpdate)
    const clone = { pluginId, generation: (await githubState(api)).generation, operationId: 'trial-clone' }
    state('cloning')
    const choice = (await api('plugin.workspace.list', { pluginId, generation: clone.generation })).items.find(
      (item) => item.name === 'widgets'
    )
    // Closing the trial on an earlier assertion failure can reject the in-flight IPC request.
    const cloning = page
      .evaluate((input) => window.api.ipcApi.request('plugin.workspace.resolve', input), {
        ...clone,
        phase: 'prepare',
        token: choice.token
      })
      .catch((error) => ({ transportError: error.message }))
    await expect.poll(() => existsSync(join(resources, 'trial/cloning'))).toBe(true)
    state('mcp-hold')
    await review.access('read_pull_request', 'autoApprove', true)
    const finishRead = await replacement(p, data)
    await expect.poll(reviewReads).toBe('42\n42\n')
    await update(liveUpdate, liveUpdate, /Close plugin pages/, detail)
    expect(await current()).toMatchObject({ version: firstUpdate, official: { pending: { timing: 'busy' } } })
    await api('plugin.workspace.cancel', clone)
    expect(await cloning).toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
    expect(await current()).toMatchObject({ version: firstUpdate, official: { pending: { timing: 'busy' } } })
    state('seventeen')
    await finishRead()
    await expect.poll(current).toMatchObject({ official: { pending: { timing: 'live' } } })
    await button(detail, 'Retry').click()
    await expect.poll(() => current()).toMatchObject({ version: liveUpdate, runtimeState: 'active' })
    await inspectWindows(liveUpdate)
    await checkReviewMount(data, sessionId, review.id)
    await update(restartUpdate, restartUpdate, /Restart Cherry Studio/, detail)
    expect(await current()).toMatchObject({
      version: liveUpdate,
      official: { pending: { version: restartUpdate, timing: 'restart' } }
    })
    await api('plugin.set_enabled', { pluginId, enabled: false })
    await api('plugin.set_enabled', { pluginId, enabled: true })
    expect(await current()).toMatchObject({
      version: liveUpdate,
      runtimeState: 'active',
      official: { pending: { version: restartUpdate, timing: 'restart' } }
    })
    await p.bringToFront()
    await overview(p, review17)
    await expect(button(p, 'Failed only')).toHaveCount(0)
    await expect.poll(() => pluginWorkers(p)).toEqual([liveUpdate])
    await snap(p, 'live-update-pending')
    console.log('Missing live approval keeps the installed Worker and defers replacement')
    return { sessionId, serverId: review.id, disabled }
  })
  await launch(async ({ api, data, open }) => {
    expect(await githubState(api)).toMatchObject({ version: restartUpdate, runtimeState: 'active' })
    expect((await api('plugin.get', { pluginId })).official.denied).toEqual(['agent.context.provide'])
    expect(await gitState(api)).toMatchObject({ version: gitVersion, runtimeState: 'active' })
    const p = await open('review', '/app/agents?sessionId=' + sessionId)
    await overview(p, review17)
    await expect(button(p, 'Failed only')).toHaveCount(0)
    await expect.poll(() => pluginWorkers(p)).toEqual([restartUpdate])
    const [{ worker: activeWorker }] = await pluginWorkerEntries(p)
    renameSync(join(resources, 'trial/approvals-' + restartUpdate + '.json'), join(resources, 'trial/approvals.json'))
    await api('plugin.official.list')
    await expect(review17(p)).toBeEnabled()
    await expect.poll(() => pluginWorkers(p)).toEqual([restartUpdate])
    expect(p.workers()).toContain(activeWorker)
    await snap(p, 'live-approval-restored')
    await api('mcp.server.refresh_tools', { serverId })
    const listed = await p.evaluate(
      async (id) => (await window.api.cache.getAllShared())['mcp.tools.' + id]?.value,
      serverId
    )
    expect(listed).toMatchObject([{ name: 'get_pull_request' }])
    const complete = await disabled(p, data)
    await complete()
    await checkReviewMount(data, sessionId, serverId)
    await review17(await overview(p, review17)).click()
    await view(p, 'Change the widget icon')
    await view(p, '#17')
    assert.equal(await guest(p, 'document.title'), 'GitHub ' + restartUpdate)
    await snap(p, 'after-update-restart')
  })
  console.log('Restart activated the approved pending package')
}

const model = await startAimockServer({ wireTap: true })
try {
  if (process.argv[3] === '--updates') await verifyUpdates(model)
  else await verifyWorkflow(model)
} finally {
  await model.close()
}
