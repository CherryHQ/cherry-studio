const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { readFileSync, writeFileSync } = require('node:fs')
const path = require('node:path')
const { chromium } = require(require.resolve('@playwright/test', { paths: [process.cwd()] }))

const phase = process.argv[2]
const mode = process.argv[3] ?? 'all'
const run = JSON.parse(readFileSync(path.join(__dirname, phase + '-instance.json')))
const stateFile = path.join(__dirname, phase + '-fixture.json')
const endpoint = 'openai-chat-completions'
const provider = 'evidence-local'
const model = 'evidence-model'
const prompt = 'Summarize the notes for the design review.'
const reply = 'Mock reply to: ' + prompt
const agentName = 'History Retry Evidence'
const statusText = "Couldn't refresh the list. Showing the last loaded version."
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const log = (event, data = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), event, ...data }))

function request(page, method, path, body, params) {
  return page.evaluate(
    request => window.api.dataApi.request({ id: crypto.randomUUID(), ...request }),
    { method, path, body, params }
  ).then(response => {
    assert.ok(response.status < 400, JSON.stringify(response))
    return response.data
  })
}
function ipc(page, route, input) {
  return page.evaluate(([route, input]) => window.api.ipcApi.request(route, input), [route, input]).then(result => {
    assert.equal(result.ok, true, JSON.stringify(result))
    return result.data
  })
}
async function inspector() {
  const targets = await (await fetch('http://127.0.0.1:' + run.inspectorPort + '/json/list')).json()
  const ws = new WebSocket(targets.find(target => target.type === 'node').webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
  let id = 0
  return {
    close: () => ws.close(),
    evaluate: expression => new Promise((resolve, reject) => {
      const messageId = ++id
      function receive(event) {
        const message = JSON.parse(event.data)
        if (message.id !== messageId) return
        ws.removeEventListener('message', receive)
        if (message.error || message.result.exceptionDetails)
          reject(new Error(JSON.stringify(message.error || message.result.exceptionDetails)))
        else resolve(message.result.result.value)
      }
      ws.addEventListener('message', receive)
      ws.send(JSON.stringify({ id: messageId, method: 'Runtime.evaluate', params: {
        expression, awaitPromise: true, returnByValue: true, includeCommandLineAPI: true
      } }))
    })
  }
}

async function enableModel(page) {
  await request(page, 'PATCH', '/providers/' + provider, { isEnabled: true })
}

async function prepare(page) {
  const setup = page.getByText('Set up later', { exact: true }).first()
  if (await setup.isVisible()) await setup.click()
  await page.evaluate(() => window.api.preference.setMultiple({
    'app.language': 'en-US', 'ui.theme_mode': 'light',
    'app.onboarding.provider_setup.status': 'skipped',
    'feature.selection.auto_pin': true
  }))
  await page.locator('#app-sidebar').waitFor({ timeout: 60000 })
  const providerRow = await request(page, 'POST', '/providers', {
    providerId: provider, name: 'Local Evidence',
    endpointConfigs: { [endpoint]: { baseUrl: 'http://127.0.0.1:18422/v1' } },
    defaultChatEndpoint: endpoint,
    apiKeys: [{ id: 'evidence-key', key: 'local-fixture-key', isEnabled: true }]
  })
  await enableModel(page)
  log('provider created', { enabledOnCreate: providerRow.isEnabled })
  await request(page, 'POST', '/models', [{
    providerId: provider, modelId: model, name: 'Evidence Model',
    endpointTypes: [endpoint], inputModalities: ['text'], outputModalities: ['text'],
    contextWindow: 32000, maxOutputTokens: 4096, supportsStreaming: true
  }])
  await request(page, 'PATCH', '/models/' + provider + '::' + model, { isEnabled: true })
  const agent = await ipc(page, 'ai.agent.create', { name: agentName, type: 'pi-durable', model: provider + '::' + model })
  writeFileSync(stateFile, JSON.stringify({ agentId: agent.id }))
}

const messages = page => page.locator('[data-ui~="chat.message"]:visible')
const composer = page => page.locator('[data-ui~="chat.composer"]:visible [contenteditable="true"]').first()
async function mainConversation(page) {
  await page.getByRole('button', { name: 'Work', exact: true }).first().click()
  const sidebar = page.getByRole('button', { name: 'Show Sidebar', exact: true })
  if (await sidebar.isVisible()) await sidebar.click()
  await page.getByRole('button', { name: agentName, exact: true }).first().click({ timeout: 30000 })
  const newTask = page.getByRole('button', { name: 'New task', exact: true }).first()
  if (await newTask.isVisible()) await newTask.click()
  await composer(page).fill(prompt, { timeout: 30000 })
  await composer(page).press('Enter')
  await page.getByText(reply, { exact: true }).waitFor({ timeout: 45000 })
}
async function selectionConversation(browser, page, agentId) {
  await ipc(page, 'selection.process_action', {
    actionItem: {
      id: 'history-retry-evidence', name: agentName, enabled: true, isBuiltIn: false,
      runner: 'agent', agentId, prompt, selectedText: 'Design review notes'
    },
    isFullScreen: false
  })
  for (let count = 0; count < 60; count++) {
    const target = browser.contexts().flatMap(context => context.pages()).find(candidate =>
      candidate.url() === new URL('/windows/selection/agent/index.html', page.url()).href)
    if (target && (await target.title()).startsWith(agentName)) {
      await target.getByText(reply, { exact: true }).waitFor({ timeout: 45000 })
      await composer(target).waitFor({ timeout: 15000 })
      return target
    }
    await sleep(200)
  }
  throw new Error('Selection Agent conversation target missing after selection.process_action')
}

async function latest(page, agentId, viewPage = page) {
  const visibleIds = (await snapshot(viewPage)).rows.map(row => row.id)
  for (let attempt = 0; attempt < 25; attempt++) {
    const sessions = await request(page, 'GET', '/agent-sessions', undefined, { agentId, limit: 10 })
    for (const session of sessions.items) {
      const history = await request(page, 'GET', '/agent-sessions/' + session.id + '/messages')
      const row = history.items.find(row =>
        visibleIds.includes(row.id) && row.role === 'assistant' && row.status === 'success' &&
        row.data.parts.some(part => part.type === 'text' && part.text.startsWith(reply)))
      if (row) return { sessionId: session.id, messageId: row.id }
    }
    await sleep(400)
  }
  throw new Error('No persisted successful assistant row for the fixture')
}

async function installStall(browser, page, stallPath) {
  const session = await browser.contexts()[0].newCDPSession(page)
  const contexts = []
  const scripts = []
  session.on('Runtime.executionContextCreated', event => contexts.push(event.context))
  session.on('Debugger.scriptParsed', event => scripts.push(event))
  await session.send('Runtime.enable')
  await session.send('Debugger.enable')
  const candidates = scripts.filter(script => /[\\/]preload\.js$/.test(script.url))
  log('preload contexts', { contexts: contexts.map(({ id, name }) => ({ id, name })), scripts: candidates.map(({ url, executionContextId }) => ({ url, executionContextId })) })
  const script = candidates.find(script => contexts.find(context => context.id === script.executionContextId)?.name.includes('Isolated'))
    ?? candidates[0]
  assert.ok(script, 'Preload script missing from renderer debugger')
  const { scriptSource } = await session.send('Debugger.getScriptSource', { scriptId: script.scriptId })
  const lines = scriptSource.split('\n')
  const lineNumber = lines.findIndex(line => line.includes('request: (req) =>') && line.includes('DataApi_Request'))
  assert.ok(lineNumber >= 0, 'Compiled preload invoke line missing')
  const { breakpointId } = await session.send('Debugger.setBreakpoint', {
    location: { scriptId: script.scriptId, lineNumber, columnNumber: lines[lineNumber].indexOf('electron.ipcRenderer.invoke') }
  })
  let resolveReady, rejectReady
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
  const wrapper = `(() => {
    const ipc = electron.ipcRenderer
    const original = globalThis.__historyEvidence?.original ?? ipc.invoke
    const state = globalThis.__historyEvidence = { original, path: ${JSON.stringify(stallPath)}, enabled: true, reads: [] }
    ipc.invoke = function(channel, request, ...args) {
      if (channel === 'data-api:request' && request?.method === 'GET' && request.path === state.path) {
        const entry = { at: Date.now(), id: request.id, stalled: state.enabled }
        state.reads.push(entry)
        console.log('[history-evidence] ' + JSON.stringify(entry))
        if (entry.stalled) return new Promise(resolve => setTimeout(() => resolve(original.call(this, channel, request, ...args)), 90000))
        return original.call(this, channel, request, ...args).then(response => {
          entry.status = response.status
          return response
        })
      }
      return original.call(this, channel, request, ...args)
    }
    return original !== ipc.invoke
  })()`
  session.once('Debugger.paused', async event => {
    try {
      const result = await session.send('Debugger.evaluateOnCallFrame', {
        callFrameId: event.callFrames[0].callFrameId, expression: wrapper, returnByValue: true
      })
      assert.equal(result.result.value, true, JSON.stringify(result))
      await session.send('Debugger.removeBreakpoint', { breakpointId })
      resolveReady()
    } catch (error) {
      rejectReady(error)
    } finally {
      await session.send('Debugger.resume').catch(() => {})
    }
  })
  await Promise.all([ready, request(page, 'GET', '/agents', undefined, { limit: 1 })])
  await session.send('Debugger.disable')
  return async expression => {
    const result = await session.send('Runtime.evaluate', {
      contextId: script.executionContextId, expression, returnByValue: true
    })
    assert.ok(!result.exceptionDetails, JSON.stringify(result))
    return result.result.value
  }
}

async function snapshot(page) {
  return page.evaluate(() => {
    const list = document.querySelector('[data-ui~="chat.message-list"]')
    const scroll = [list, ...list.querySelectorAll('*')].find(node =>
      /auto|scroll/.test(getComputedStyle(node).overflowY) && node.clientHeight)
    return {
      language: document.documentElement.lang, viewport: [innerWidth, innerHeight], dpr: devicePixelRatio,
      rows: [...list.querySelectorAll('[data-ui~="chat.message"]')].map(node => ({
        id: node.getAttribute('data-message-id') ?? node.id,
        text: node.querySelector('.message-content-container')?.innerText ?? node.innerText
      })),
      scroll: scroll ? [scroll.scrollTop, scroll.scrollHeight, scroll.clientHeight] : null,
      selectionComposer: !!document.querySelector('[data-ui~="chat.composer"] [contenteditable="true"]')
    }
  })
}

async function capture(browser, page, view, ids, mainProc) {
  const { sessionId, messageId } = ids
  const stallPath = '/agent-sessions/' + sessionId + '/messages/' + messageId
  const control = await installStall(browser, page, stallPath)
  const banner = page.getByText(statusText, { exact: true })
  const retry = page.getByRole('button', { name: 'Retry', exact: true })
  const saw = []
  page.on('console', message => {
    const value = message.text()
    if (message.type() === 'error' && value.includes('Request timeout:') && value.includes(stallPath)) {
      saw.push(value)
      log('renderer', { view, value })
    }
  })
  await messages(page).first().waitFor()
  const baseline = await snapshot(page)
  assert.ok(baseline.rows.length >= 2, JSON.stringify(baseline))
  if (view === 'selection') assert.equal(baseline.selectionComposer, true)
  async function shot(state, enabled, minimumTimeouts) {
    const current = await snapshot(page)
    const visible = await banner.isVisible()
    assert.equal(visible, enabled !== null)
    if (visible) assert.equal(await retry.isEnabled(), enabled)
    else assert.equal(await retry.count(), 0)
    assert.deepEqual(current.rows, baseline.rows)
    if (state === 'baseline' || state === 'recovered') assert.deepEqual(current.scroll, baseline.scroll)
    if (view === 'selection') assert.equal(current.selectionComposer, true)
    assert.ok(saw.filter(value => value.includes('Request failed')).length >= minimumTimeouts, JSON.stringify(saw))
    const reads = await control('globalThis.__historyEvidence.reads')
    const file = [phase, view, state].join('-') + '.png'
    await page.screenshot({ path: path.join(__dirname, file), timeout: 15000 })
    log('capture', { file, view, state, visible, enabled, ...current, reads })
  }
  await shot('baseline', null, 0)
  const effects = [{ endpoint: '/agent-sessions/:sessionId/messages', kind: 'projection', routeParams: { sessionId }, entityIds: [messageId] }]
  async function notify() {
    const windowCount = await mainProc.evaluate(`(() => {
      const windows = require('electron').BrowserWindow.getAllWindows().filter(window => window.webContents.getURL() === ${JSON.stringify(page.url())} && window.isVisible())
      if (windows.length !== 1) return windows.length
      windows[0].webContents.send('data-api:data-changed', ${JSON.stringify(effects)})
      return 1
    })()`)
    assert.equal(windowCount, 1, 'Expected one visible matching Electron window')
    log('projection', { view, sessionId, messageId, elapsedMs: Date.now() - started })
  }
  const started = Date.now()
  const notifications = (async () => {
    for (const elapsed of [0, 12350, 25500, 40600, 55600]) {
      if (elapsed > 0) await sleep(Math.max(0, elapsed - (Date.now() - started)))
      await notify()
    }
  })()
  notifications.catch(error => { console.error(error); process.exit(1) })
  async function until(predicate, timeout = 90000) {
    while (Date.now() - started < timeout) {
      if (await predicate()) return
      await sleep(125)
    }
    throw new Error('Timed out waiting for ' + predicate.toString() + '; reads=' + JSON.stringify(await control('globalThis.__historyEvidence.reads')))
  }
  const failed = () => saw.filter(value => value.includes('Request failed')).length
  if (phase === 'head') {
    await until(async () => (await banner.isVisible()) && (await retry.isDisabled()) && failed() >= 1)
    await shot('recovering', false, 1)
    await until(async () => (await banner.isVisible()) && (await retry.isEnabled()) && failed() >= 4)
    await shot('stopped', true, 4)
    const reads = await control('globalThis.__historyEvidence.reads')
    assert.equal(reads.length, 4)
    await Promise.all([notifications, sleep(2000)])
    assert.equal((await control('globalThis.__historyEvidence.reads')).length, 4)
    await control('globalThis.__historyEvidence.enabled = false')
    await retry.click()
    await until(async () => !(await banner.isVisible()) && await control('globalThis.__historyEvidence.reads.at(-1)?.status === 200'))
    await shot('recovered', null, 4)
  } else {
    await until(() => failed() >= 1)
    await shot('recovering', null, 1)
    await until(async () => failed() >= 4 && (await control('globalThis.__historyEvidence.reads.length')) >= 5 && Date.now() - started >= 55000)
    await shot('after-fourth', null, 4)
  }
  log('result', { view, reads: await control('globalThis.__historyEvidence.reads'), elapsedMs: Date.now() - started })
}

async function main() {
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), run.commit)
  const browser = await chromium.connectOverCDP('http://127.0.0.1:' + run.cdpPort)
  const identity = await browser.newBrowserCDPSession()
  const { processInfo } = await identity.send('SystemInfo.getProcessInfo')
  assert.equal(processInfo.find(process => process.type === 'browser').id, run.electronPid)
  const page = browser.contexts().flatMap(context => context.pages()).find(page => page.url() === run.mainUrl)
  assert.ok(page, 'Recorded main CDP target missing')
  const mainProc = await inspector()
  try {
    log('run', { phase, mode, ...run })
    if (mode === 'prepare' || mode === 'all') await prepare(page)
    if (mode === 'prepare') return
    if (mode === 'enable') {
      await enableModel(page)
      await request(page, 'PATCH', '/models/' + provider + '::' + model, { isEnabled: true })
      return
    }
    const { agentId } = JSON.parse(readFileSync(stateFile))
    if (mode === 'open-main' || mode === 'all') await mainConversation(page)
    if (mode === 'open-main') return
    if (mode === 'reload-main') {
      await page.reload()
      await page.getByText(reply, { exact: true }).waitFor({ timeout: 45000 })
      return
    }
    if (!mode.startsWith('selection')) await capture(browser, page, 'main', await latest(page, agentId), mainProc)
    if (mode === 'main') return
    const selection = mode === 'selection-current'
      ? browser.contexts().flatMap(context => context.pages()).find(target => target.url() === new URL('/windows/selection/agent/index.html', page.url()).href)
      : await selectionConversation(browser, page, agentId)
    await capture(browser, selection, 'selection', await latest(page, agentId, selection), mainProc)
  } catch (error) {
    for (const target of browser.contexts().flatMap(context => context.pages())) {
      log('diagnostic', { url: target.url(), body: (await target.locator('body').innerText({ timeout: 1000 }).catch(error => error.message)).slice(0, 1300) })
    }
    throw error
  } finally {
    mainProc.close()
    await browser.close()
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
