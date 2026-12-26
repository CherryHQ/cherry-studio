// Run with node --import tsx on a fresh macOS trial. CDP is confined to the process started here.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, realpathSync, readdirSync, writeFileSync } from 'node:fs'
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

async function launch(run) {
  const child = spawn(join(root, 'start'), [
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
          return output.includes('Official trial activated cherry.github')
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
    const plugins = await api('plugin.list')
    expect(plugins.filter((p) => ['builtin.github', 'cherry.github'].includes(p.id))).toMatchObject([
      { id: 'cherry.github', runtimeState: 'active', builtin: false }
    ])
    await page.evaluate(() => window.api.preference.set('app.language', 'en-US'))
    return await run({ api, data, open })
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
  const session = await p.context().browser().newBrowserCDPSession()
  const targets = (await session.send('Target.getTargets')).targetInfos.filter(
    (item) => item.type === 'webview' && item.url === 'https://plugin.invalid/'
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
  await snap(settings, 'settings')
  const routes = [
    ['inbox', 'Restore the widget label'],
    ['issues', 'Widget label is missing']
  ]
  const partitions = new Set()
  for (const [route, text] of routes) {
    const p = await open(route, '/app/plugins/cherry.github/plugin.cherry.github.' + route)
    await view(p, text)
    expect(await guest(p, '[typeof window.api, typeof require]')).toEqual(['undefined', 'undefined'])
    partitions.add(await p.locator('webview').getAttribute('partition'))
    await snap(p, route)
    await p.close()
  }
  assert.equal(partitions.size, 2)
  await settings.close()
  console.log('Settings and two isolated launchpad pages passed')
}

async function prepare({ api, data, open }, model) {
  await launchpad(open)
  await api('plugin.set_enabled', { pluginId: 'builtin.vcs', enabled: true })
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
  return '/app/agents?sessionId=' + sessionId
}

async function overview(p) {
  await button(p, 'Overview').click()
  const toggle = p.getByRole('button', { name: 'Pull Requests', exact: true }).and(p.locator('[aria-expanded]')).first()
  await expect(toggle).toBeVisible()
  if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click()
  await expect(button(p, '#42')).toBeVisible()
}

async function review(p, model) {
  await expect(button(p, 'Overview')).toBeVisible()
  if (await button(p, 'Show Sidebar').isVisible()) await button(p, 'Show Sidebar').click()
  if (await button(p, 'Expand').isVisible()) await button(p, 'Expand').click()
  await overview(p)
  const check = (text) => p.getByText(text, { exact: true })
  await expect(check('2 checks failed')).toBeVisible()
  await expect(check('Failed')).toBeVisible()
  await snap(p, 'initial')
  state('green')
  console.log('Waiting for the normal one-minute refresh without a mounted plugin page')
  const seen = new Set(p.context().pages())
  const track = (page) => seen.add(page)
  p.context().on('page', track)
  await expect(check('Passed')).toHaveCount(2, { timeout: 90000 })
  p.context().off('page', track)
  assert.ok(![...seen].some((page) => page.url() === 'https://plugin.invalid/'))
  await snap(p, 'green')
  await button(p, '#42').click()
  await view(p, "'Preview'")
  assert.ok(await guest(p, "getComputedStyle(document.body).getPropertyValue('--rule').trim()"))
  assert.equal(await p.evaluate(() => getComputedStyle(document.body).getPropertyValue('--rule')), '')
  const box = p.locator('[contenteditable=true]').first()
  const draft = 'Review the edge case before changing it.'
  await box.click()
  await p.keyboard.insertText(draft)
  await clickGuest(p, '[aria-label="+ L1"]')
  await expect.poll(() => guest(p, "document.querySelector('.action').disabled")).toBe(false)
  await clickGuest(p, '.action')
  await expect(button(p, 'Quote')).toBeVisible()
  await expect(p.locator('body')).toContainText('b'.repeat(40))
  await snap(p, 'confirm')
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
  await button(p, 'Close Pull Requests').click()
  await expect(p.locator('webview')).toHaveCount(0)
  await expect(body).not.toContainText('REVIEW_FINISHED')
  await expect(body).toContainText('REVIEW_FINISHED', { timeout: 45000 })
  await snap(p, 'finished')
  const submitted = JSON.stringify(sent()[0]?.body)
  for (const expected of ['widget.ts', 'b'.repeat(40), 'Preview', 'RIGHT L1'])
    assert.ok(submitted?.includes(expected), expected)
  console.log('Checks refreshed, excerpt pinned, turn completed after the page closed')
}

async function create(p) {
  state('create')
  await overview(p)
  await button(p, 'Create PR').click()
  await view(p, 'fix/label → main')
  const title = 'Use scoped choices'
  const form = p
    .context()
    .pages()
    .find((page) => page.url() === 'https://plugin.invalid/')
  assert.ok(form)
  await clickGuest(p, 'form input')
  await form.keyboard.insertText(title)
  await clickGuest(p, 'textarea')
  await form.keyboard.insertText('Check handoff')
  await clickGuest(p, 'form button')
  await expect(button(p, 'Confirm')).toBeVisible()
  assert.ok(!existsSync(created))
  await snap(p, 'create')
  await button(p, 'Confirm').click()
  await expect.poll(() => existsSync(created)).toBe(true)
  const writes = () =>
    readFileSync(created, 'utf8')
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s))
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
  assert.equal(writes().length, 1)
  console.log('One approved local creation, no replay after crash')
}

async function restore({ api, open }, route) {
  const p = await open('review', route)
  await expect(button(p, 'Overview')).toBeVisible()
  await overview(p)
  await expect(button(p, '#43')).toBeVisible()
  await snap(p, 'reordered')
  await button(p, '#42').click()
  await view(p, 'Restore the widget label #42')
  await snap(p, 'restored')
  await api('plugin.set_enabled', { pluginId: 'cherry.github', enabled: false })
  await expect(p.locator('webview')).toHaveCount(0)
  await expect(button(p, '#42')).toHaveCount(0)
  await snap(p, 'disabled')
  console.log('Restart, reordered reviews, correct target and disable passed')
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
  const route = await launch(async (host) => {
    const route = await prepare(host, model)
    const p = await host.open('review', route)
    await review(p, model)
    await create(p)
    return route
  })
  state('reorder')
  await launch((host) => restore(host, route))
} finally {
  await model.close()
}
