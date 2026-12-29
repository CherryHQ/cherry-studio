// Run with node --import tsx on a fresh macOS trial. CDP is confined to the process started here.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, realpathSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { chromium, expect as check } from '@playwright/test'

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

async function installPackage({ api, open }, name, archive) {
  const pluginId = 'cherry.' + name.toLowerCase()
  const installed = () => packageState(api, pluginId)
  const prefix = name === 'Git' ? 'git-' : ''
  const settings = await open(prefix + 'install', '/app/marketplace/plugins')
  await settings.bringToFront()
  const install = button(settings, 'Install Plugin')
  await expect(install).toBeVisible()
  expect(await installed()).toBeUndefined()
  await snap(settings, prefix + 'before-install')
  async function download() {
    const earlier = requests()
    await install.click()
    const dialog = settings.getByRole('dialog')
    await dialog.getByRole('tab', { name: 'Official' }).click()
    await expect(dialog.getByText('cherry.github', { exact: true })).toHaveCount(name === 'GitHub' ? 1 : 0)
    expect(requests()).toEqual([...earlier, 'catalog.json', 'approvals.json'])
    await expect(dialog.getByText('cherry.git', { exact: true })).toBeVisible()
    if (!earlier.length) await snap(settings, prefix + 'official-catalog')
    const offer = dialog.getByRole('listitem').filter({ has: dialog.page().getByText(pluginId, { exact: true }) })
    await offer.getByRole('button', { name: 'Download', exact: true }).click()
    await expect(dialog.getByText('agent.context.provide', { exact: true })).toBeVisible()
    expect(requests()).toEqual([...earlier, 'catalog.json', 'approvals.json', archive])
    expect(await installed()).toBeUndefined()
    return dialog
  }
  const preview = await download()
  await snap(settings, prefix + 'official-permissions')
  await preview.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(preview).toHaveCount(0)
  expect(await installed()).toBeUndefined()
  const confirmation = await download()
  await confirmation.getByRole('button', { name: 'Install', exact: true }).click()
  const toggle = settings.getByRole('switch', { name, exact: true })
  await expect(toggle).toBeVisible()
  await expect(toggle).not.toBeChecked()
  expect(await installed()).toMatchObject({
    builtin: false,
    installState: 'installed-disabled',
    runtimeState: 'dormant'
  })
  await toggle.scrollIntoViewIfNeeded()
  await expect(toggle).toBeInViewport()
  await snap(settings, prefix + 'installed-disabled')
  await toggle.click()
  await expect.poll(() => installed()).toMatchObject({ builtin: false, runtimeState: 'active' })
  await settings.close()
  console.log(name, 'Manual download, cancel, consent, disabled install and separate enable passed')
}

async function launch(run) {
  const child = spawn(join(root, 'start'), [
    '--verify-plugin-trial',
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
    const open = async (id, url) => {
      await api('tab.detach', { id: 'test-' + id, title: 'Trial ' + id, url, type: 'route' })
      // Detached tabs can reuse prewarmed subwindows.
      let tab
      await expect
        .poll(async () => {
          for (const p of context.pages()) {
            if (
              p !== page &&
              ((await p
                .getByText('Trial ' + id, { exact: true })
                .first()
                .isVisible()) ||
                (id === 'review' && (await button(p, 'Overview').isVisible())))
            ) {
              tab = p
              return true
            }
          }
          return false
        })
        .toBe(true)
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

async function clickGuest(p, selector) {
  const frame = await p.locator('webview').boundingBox()
  const [x, y] = await guest(
    p,
    `(() => {
    const rect = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect()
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
  await clickGuest(inbox.p, 'header button')
  await view(inbox.p, 'Some PR categories could not be loaded (Review requested)')
  assert.equal(await guest(inbox.p, "document.body.innerText.includes('No matching pull requests')"), false)
  await snap(inbox.p, 'incomplete-inbox')
  state('initial')
  await clickGuest(inbox.p, 'header button')
  await view(inbox.p, 'Restore the widget label')
  const issues = await openPage('issues', 'issues', 'Widget label is missing')
  await guest(
    issues.p,
    "const field = document.querySelector('input'); field.value = 'overflow'; field.dispatchEvent(new Event('input'))"
  )
  await view(issues.p, 'Widget overflow')
  await snap(issues.p, 'search')
  await clickGuest(issues.p, 'header button')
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
async function overview(p) {
  await button(p, 'Overview').click()
  const summary = p.getByRole('region', { name: 'Pull Requests', exact: true }).first()
  const toggle = summary.getByRole('button', { name: /^Pull Requests [12]$/ })
  await expect(toggle).toBeVisible()
  if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click()
  await expect(review42(summary)).toBeInViewport({ ratio: 1 })
  await expect(summary.getByRole('table')).toHaveCount(0)
  return summary
}

async function enablePrBadge(p) {
  await expect(p.getByRole('img', { name: /^#42 · / })).toHaveCount(0)
  await button(p, 'List options').press('Enter')
  await p.getByRole('menuitem', { name: 'Session display' }).hover()
  const badge = p.getByRole('menuitemcheckbox', { name: 'PR status' })
  await expect(badge).toHaveAttribute('aria-checked', 'false')
  await badge.click()
  await expect(badge).toHaveAttribute('aria-checked', 'true')
  await p.keyboard.press('Escape')
  await p.keyboard.press('Escape')
}

async function review(p, model, data, sessionId) {
  await expect(button(p, 'Overview')).toBeVisible()
  if (await button(p, 'Show Sidebar').isVisible()) await button(p, 'Show Sidebar').click()
  if (await button(p, 'Expand').isVisible()) await button(p, 'Expand').click()
  await enablePrBadge(p)
  const summary = await overview(p)
  const check = (text) => p.getByText(text, { exact: true })
  await expect(p.getByRole('img', { name: '#42 · 2 checks failed' })).toBeVisible()
  await expect(review42(summary)).toHaveAccessibleName(/· Failed$/)
  await expect(button(p, 'View PR')).toBeVisible()
  await expect(button(p, 'Create PR')).toHaveCount(0)
  await expect(button(summary, 'Pull Requests 1')).toBeVisible()
  await expect(p.locator('webview')).toHaveCount(0)
  await expect(button(summary, 'Failed only')).toBeVisible()
  await snap(p, 'initial')
  const before = calls(sessionId)
  assert.ok(before.includes('read ' + sessionId))
  await button(summary, 'Failed only').click()
  await expect(button(summary, 'Reset filters')).toBeFocused()
  await p.keyboard.press('Enter')
  await expect(button(summary, 'Failed only')).toBeFocused()
  await p.keyboard.press('Space')
  await expect(button(summary, 'Reset filters')).toBeFocused()
  await expect(review42(summary)).toBeVisible()
  await expect(p.getByRole('img', { name: '#42 · 2 checks failed' })).toBeVisible()
  assert.deepEqual(calls(sessionId), before, 'Filtering must not reread or select a review')
  state('green')
  console.log('Waiting for the normal one-minute refresh without a mounted plugin page')
  const seen = new Set(p.context().pages())
  const track = (page) => seen.add(page)
  p.context().on('page', track)
  await expect(summary.getByText('No pull requests have failed checks.')).toBeVisible({ timeout: 90000 })
  await expect(review42(summary)).toHaveCount(0)
  await expect(button(summary, 'Pull Requests 1')).toBeVisible()
  await snap(p, 'filtered')
  await button(summary, 'Reset filters').click()
  await expect(review42(summary)).toHaveAccessibleName(/· Passed$/, { timeout: 90000 })
  await expect(p.getByRole('img', { name: '#42 · Passed' })).toBeVisible()
  p.context().off('page', track)
  assert.ok(![...seen].some((page) => isPluginPage(page.url())))
  await snap(p, 'green')
  state('more-checks')
  await button(p, 'View PR').click()
  await view(p, "'Preview'")
  await clickGuest(p, 'summary')
  await view(p, 'Showing 1 of 1001 checks')
  assert.equal(await guest(p, "document.querySelector('summary .failure').textContent"), 'Failed')
  await snap(p, 'more-checks')
  await clickGuest(p, 'summary')
  state('green')
  assert.ok(await guest(p, "getComputedStyle(document.body).getPropertyValue('--rule').trim()"))
  assert.equal(await p.evaluate(() => getComputedStyle(document.body).getPropertyValue('--rule')), '')
  const box = p.locator('[contenteditable=true]').first()
  const draft = 'Review the edge case before changing it.'
  await box.click()
  await p.keyboard.insertText(draft)
  await clickGuest(p, '[aria-label="+ L1"]')
  await expect.poll(() => guest(p, "document.querySelector('.action').disabled")).toBe(false)
  await guest(
    p,
    `document.querySelector('[aria-label="+ L100"]').dispatchEvent(new MouseEvent('click', { shiftKey: true }))`
  )
  assert.equal(await guest(p, "document.querySelector('.action').disabled"), true)
  await view(p, '/ 8192')
  await snap(p, 'quote-limit')
  await clickGuest(p, '[aria-label="+ L1"]')
  await clickGuest(p, '.action')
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
  await clickGuest(p, '.action')
  await button(p, 'Quote').click()
  const quote = p.locator('.node-composerToken').first()
  await expect(quote).toBeVisible()
  await expect(box).toContainText(draft)
  await snap(p, 'quote')
  state('advanced')
  await crashAndReopen(p)
  await view(p, "'Published'")
  await guest(p, "document.querySelector('pre').scrollLeft = document.querySelector('pre').scrollWidth")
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
  await button(p, 'Close Pull Request').click()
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
  const submitted = JSON.stringify(sent()[0]?.body)
  for (const expected of ['widget.ts', 'b'.repeat(40), 'Preview', 'RIGHT L1'])
    assert.ok(submitted?.includes(expected), expected)
  console.log('Checks refreshed, excerpt pinned, turn completed after the page closed')
}

async function create(p) {
  state('create')
  await overview(p)
  await expect(button(p, 'Create PR')).toBeVisible({ timeout: 90000 })
  await expect(button(p, 'View PR')).toHaveCount(0)
  await snap(p, 'create-overview')
  await button(p, 'Create PR').click()
  await view(p, 'fix/label → main')
  const title = 'Use scoped choices'
  const src = await p.locator('webview').getAttribute('src')
  const form = p
    .context()
    .pages()
    .find((page) => page.url() === src)
  assert.ok(form)
  await clickGuest(p, 'form input')
  await form.keyboard.insertText(title)
  await clickGuest(p, 'textarea')
  await form.keyboard.insertText('Check handoff')
  await clickGuest(p, 'form button')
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
  await view(p, 'fix/label → main')
  assert.equal(await guest(p, "document.querySelector('form input').value"), '')
  state('initial')
  await clickGuest(p, 'header button')
  await view(p, 'Pull request #42 is already open')
  assert.equal(await guest(p, "document.querySelector('form') === null"), true)
  await snap(p, 'existing')
}

async function restore({ api, open }, sessionId) {
  const p = await open('review', '/app/agents?sessionId=' + sessionId)
  await expect(button(p, 'Overview')).toBeVisible()
  const summary = await overview(p)
  await expect(summary.getByRole('button', { name: /^#\d+ / })).toHaveText([/^#43/, /^#42/])
  await expect(button(summary, 'Pull Requests 2')).toBeVisible()
  await expect(p.getByText('PR #43', { exact: true })).toBeVisible()
  await expect(button(summary, 'Failed only')).toBeVisible()
  const previous = await review42(summary).elementHandle()
  state('relogin')
  await previous.click()
  await expect.poll(() => previous.evaluate((button) => button.isConnected)).toBe(false)
  await expect(button(summary, 'Failed only')).toBeVisible()
  await expect(summary.getByRole('button', { name: /^#\d+ / })).toHaveText([/^#43/, /^#42/])
  await expect(p.locator('webview')).toHaveCount(0)
  await snap(p, 'reordered')
  console.log('Same viewer signed in again, old selection retired and summary reloaded')
  await review42(summary).click()
  await view(p, 'Restore the widget label #42')
  await snap(p, 'restored')
  await api('plugin.set_enabled', { pluginId: 'cherry.github', enabled: false })
  await expect(p.locator('webview')).toHaveCount(0)
  await expect(review42(p)).toHaveCount(0)
  await expect(button(p, 'View PR')).toHaveCount(0)
  await snap(p, 'disabled')
  await p.close()
  console.log('Restart, reordered reviews, correct target and disable passed')
}

async function gitControls({ api, data, open }, sessionId) {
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
  const { assistantMessageId, beforeTreeOid, afterTreeOid } = turn
  assert.equal(afterTreeOid, beforeTreeOid)
  const scope = { kind: 'turn', assistantMessageId, beforeTreeOid, afterTreeOid }
  expect(await changes('summary', { scope })).toEqual([])

  // The branch selector belongs to the new task composer.
  const { workspaceId, agentId } = await data('GET', '/agent-sessions/' + sessionId)
  const task = await api('ai.agent.assistant_session.create', { workspace: { type: 'user', workspaceId } })
  const p = await open('review', '/app/agents?sessionId=' + task.sessionId)
  const picker = p.getByTestId('git-branch-switcher-trigger').first()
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
  await button(p, 'Overview').click()
  await expect(p.getByTestId('vcs-quick-actions').first()).toBeVisible()
  await snap(p, 'git-changes')
  const working = await changes('fileDiff', { filePath, scope: { kind: 'working' } })
  assert.ok(working.patch.includes('+Local edit'))
  await changes('stage', { paths: [filePath] })
  assert.equal(git('diff', '--cached', '--name-only'), filePath)
  const { sha } = await changes('commit', { message: 'Save trial edit' })
  assert.equal(git('rev-parse', 'HEAD'), sha)
  const committed = await changes('fileDiff', { filePath, scope: { kind: 'commit', sha } })
  assert.ok(committed.patch.includes('+Local edit'))

  const session = await api('agent.workspace.environment.create_session', {
    operationId: crypto.randomUUID(),
    agentId,
    workspaceId,
    name: 'Isolated worktree',
    pluginId: 'cherry.git',
    provisionerId: 'worktree',
    options: { branch: 'review/check', baseRef: 'topic' }
  })
  const { environments } = await api('agent.workspace.environment.list_by_workspace', { workspaceId })
  const tree = environments.find((env) => env.id === session.environmentId)
  expect(tree).toMatchObject({ pluginId: 'cherry.git', provisionerId: 'worktree' })
  assert.ok(realpathSync(tree.path).startsWith(realpathSync(join(root, 'profile')) + '/'))
  assert.equal(readFileSync(join(tree.path, filePath), 'utf8'), 'Local edit\n')
  const marker = join(tree.path, 'untracked.txt')
  writeFileSync(marker, 'Keep local changes', { flag: 'wx' })
  await api('plugin.set_enabled', { pluginId: 'cherry.git', enabled: false })
  await expect(picker).toHaveCount(0)
  await expect(p.getByTestId('vcs-quick-actions')).toHaveCount(0)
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

const model = await startAimockServer({ wireTap: true })
try {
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
    await workspacePreparations(host)
    const sessionId = await prepare(host, model)
    const route = '/app/agents?sessionId=' + sessionId
    const p = await host.open('review', route)
    await review(p, model, host.data, sessionId)
    await create(p)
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
      return gitControls(host, sessionId)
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
} finally {
  await model.close()
}
