import { expect } from '@playwright/test'

import { QaError } from '../../../../scripts/e2e/ondemand/report'
import type { ScenarioContext } from '../../../../scripts/e2e/ondemand/steps'
import { evaluateCdpExpression } from '../../../../scripts/e2e/regression/cdpClient'
import { readAppRecord } from '../../../../scripts/e2e/regression/lifecycle'
import { getRunPaths } from '../../../../scripts/e2e/regression/paths'
import { assertOwnedProcess, findListeningPid, MAIN_INSPECTOR_PORT } from '../../../../scripts/e2e/regression/process'

const BASE = '4a405e7ba8d5994aaf6aef9cee8e6b2505fbaa11'
const HEAD = '18dacb17a84396d05001811779839ea81842226d'
const selectionKey = 'feature.code_cli.selected_agent'
const missingEntry = 'qa-missing-agent-services-entry'
const directory = '/settings/local-agents' as const
const mainWindowPath = '/windows/main/index.html'

// The controller can be built before the new preference is present in its own schema.
// Validate capability on the pinned application, not on the controller's generated types.
type SelectionPreference = {
  get: (key: string) => Promise<string | undefined>
  set: (key: string, value: string) => Promise<void>
  subscribe: (keys: string[]) => Promise<void>
  onChanged: (callback: (key: string, value: unknown) => void) => () => void
}
type SelectionEvidenceWindow = Window & { __qa27017Selection?: { writes: unknown[]; dispose: () => void } }

/** Use only the inspector owned by this QA launch, never a developer's app. */
async function ownedInspector() {
  const runDir = process.env.QA_RUN_DIR
  if (!runDir) throw new Error('The selection scenario requires an isolated QA run')
  const record = readAppRecord(getRunPaths(runDir))
  assertOwnedProcess(record, record.electronPid, 'electron')
  if (findListeningPid(record.platform, MAIN_INSPECTOR_PORT) !== record.electronPid)
    throw new Error('The QA app does not own the main-process inspector')

  const response = await fetch(`http://127.0.0.1:${MAIN_INSPECTOR_PORT}/json/list`, {
    signal: AbortSignal.timeout(5_000)
  })
  if (!response.ok) throw new Error(`Inspector discovery failed: HTTP ${response.status}`)
  const targets = (await response.json()) as { type: string; webSocketDebuggerUrl?: string }[]
  const target = targets.find(({ type }) => type === 'node')?.webSocketDebuggerUrl
  if (!target) throw new Error('No main-process debugger for the QA app')
  const address = new URL(target)
  if (address.protocol !== 'ws:' || address.hostname !== '127.0.0.1' || address.port !== String(MAIN_INSPECTOR_PORT))
    throw new Error('The inspector endpoint is not the owned loopback port')
  return address.href
}

/** Delay delivery of the real IPC result to one owned window. Do not fabricate inventory or bypass routing. */
async function installDetectionBarrier(inspector: string) {
  await evaluateCdpExpression(
    inspector,
    `(() => {
      if (globalThis.__qa27017) throw new Error('Selection fixture already active');
      const { BrowserWindow, ipcMain } = process.mainModule.require('electron');
      const windows = BrowserWindow.getAllWindows().filter((win) => {
        const url = win.webContents.getURL();
        return URL.canParse(url) && new URL(url).pathname.endsWith(${JSON.stringify(mainWindowPath)});
      });
      if (windows.length !== 1) throw new Error('Expected exactly one owned main window');
      const senderId = windows[0].webContents.id;
      const channel = 'ipc-api:request';
      const handlers = ipcMain._invokeHandlers;
      const original = handlers?.get(channel);
      if (typeof original !== 'function') throw new Error('Cannot observe the actual detector reply on this Electron');
      let release;
      const wait = new Promise((resolve) => { release = resolve });
      const state = { completed: 0, release, restore: undefined };
      const wrapper = async function (...args) {
        const result = await original.apply(this, args);
        if (args[0].sender.id === senderId && args[1] === 'ai.local_agents.detect' && result?.ok === true) {
          state.completed++;
          await wait;
        }
        return result;
      };
      state.restore = () => {
        release();
        if (handlers.get(channel) !== wrapper) throw new Error('IPC request handler changed during the fixture');
        handlers.set(channel, original);
        delete globalThis.__qa27017;
      };
      handlers.set(channel, wrapper);
      globalThis.__qa27017 = state;
    })()`
  )
}

/** Report UI expectation failures as steps-phase assertions (exit 1), not controller errors. */
export default async function agentServicesSelection(context: ScenarioContext): Promise<void> {
  try {
    await runSelectionScenario(context)
  } catch (error) {
    if (error instanceof Error && 'matcherResult' in error)
      throw new QaError('steps', 1, 'ASSERTION_FAILED', error.message)
    throw error
  }
}

async function runSelectionScenario(context: ScenarioContext): Promise<void> {
  const applicationSha = process.env.QA_SHA
  if (applicationSha !== BASE && applicationSha !== HEAD)
    throw new Error('This capture is pinned to the recorded base and PR head')
  if (process.env.QA_PROFILE !== 'authenticated' || process.env.QA_MODE !== 'branch')
    throw new Error('Use a fresh branch-mode QA profile with the repository test providers')

  const isHead = applicationSha === HEAD
  const { page } = context
  await context.ensureChinese()
  const viewport = page.viewportSize()
  const initial = await page.evaluate(
    async (key: string) => ({
      order: await window.api.preference.get('feature.code_cli.agent_order'),
      selection: await (window.api.preference as unknown as SelectionPreference).get(key)
    }),
    selectionKey
  )
  // The base predates this preference. Do not invent a database entry it cannot read.
  expect(typeof initial.selection).toBe(isHead ? 'string' : 'undefined')

  const go = (path: string) =>
    page.evaluate((route) => window.api.ipcApi.request('navigation.open_route_in_main', { path: route }), path)
  const leave = async () => {
    await go('/settings/about')
    await expect(page.locator('[data-ui~="code.view"]')).toHaveCount(0)
  }
  const content = page.locator('[data-ui~="code.content"]:visible')
  const heading = content.getByRole('heading', { level: 1 })
  const getSelection = () =>
    page.evaluate((key: string) => (window.api.preference as unknown as SelectionPreference).get(key), selectionKey)
  const setSelection = (value: string) =>
    page.evaluate(
      ({ key, value }: { key: string; value: string }) =>
        (window.api.preference as unknown as SelectionPreference).set(key, value),
      { key: selectionKey, value }
    )
  const selectionWrites = () => page.evaluate(() => (window as SelectionEvidenceWindow).__qa27017Selection?.writes)
  const inspector = await ownedInspector()

  try {
    await page.setViewportSize({ width: 1280, height: 900 })
    await page.evaluate(() => window.api.preference.set('feature.code_cli.agent_order', ['cursor', 'codex']))
    if (isHead) await setSelection('')
    await go(`${directory}?id=codex`)
    await expect(heading).toHaveText('Codex')
    if (isHead) await expect.poll(getSelection).toBe('codex')
    await context.screenshot('codex-explicit-route')

    await leave()
    await go(directory)
    await expect(heading).toHaveText(isHead ? 'Codex' : 'Claude Code')
    await context.screenshot('route-free-reentry')
    await leave()

    if (isHead) {
      await setSelection(missingEntry)
      await page.evaluate(async (key: string) => {
        const testWindow = window as SelectionEvidenceWindow
        const preferences = window.api.preference as unknown as SelectionPreference
        await preferences.subscribe([key])
        const writes: unknown[] = []
        const dispose = preferences.onChanged((changed, value) => {
          if (changed === key) writes.push(value)
        })
        testWindow.__qa27017Selection = { writes, dispose }
      }, selectionKey)
    }
    expect(await getSelection()).toBe(isHead ? missingEntry : undefined)
    await installDetectionBarrier(inspector)
    // The detect button's icon spins only while detection is in flight; it is the settled signal on both builds.
    const detecting = page.locator('[data-ui~="code.navigation"] .animate-spin')
    try {
      await go(directory)
      await context.runSteps([{ verb: 'expectVisible', selector: '[data-ui~="code.view"]:visible' }])
      await expect
        .poll(() => evaluateCdpExpression<number>(inspector, 'globalThis.__qa27017?.completed ?? 0'), {
          timeout: 30_000
        })
        .toBeGreaterThan(0)
      await expect(detecting).toHaveCount(1)
      if (isHead) await expect(heading).toHaveCount(0)
      else await expect(heading).toHaveText('Claude Code')
      expect(await getSelection()).toBe(isHead ? missingEntry : undefined)
      await context.screenshot('missing-entry-detection-pending')
      expect(await getSelection()).toBe(isHead ? missingEntry : undefined)
      if (isHead) expect(await selectionWrites()).toEqual([])
      await evaluateCdpExpression(inspector, 'globalThis.__qa27017?.restore()')
      await expect(detecting).toHaveCount(0)
    } finally {
      await evaluateCdpExpression(inspector, 'globalThis.__qa27017?.restore()')
    }
    await expect(heading).toHaveText(isHead ? 'Cursor' : 'Claude Code')
    if (isHead) {
      await expect.poll(getSelection).toBe('cursor')
      await expect.poll(selectionWrites).toEqual(['cursor'])
    } else expect(await getSelection()).toBeUndefined()
    await context.screenshot('missing-entry-detection-complete')
  } finally {
    await page.evaluate(() => {
      const testWindow = window as SelectionEvidenceWindow
      testWindow.__qa27017Selection?.dispose()
      delete testWindow.__qa27017Selection
    })
    await leave()
    await page.evaluate((order) => window.api.preference.set('feature.code_cli.agent_order', order), initial.order)
    if (initial.selection !== undefined) await setSelection(initial.selection)
    if (viewport) await page.setViewportSize(viewport)
    else {
      const cdp = await page.context().newCDPSession(page)
      await cdp.send('Emulation.clearDeviceMetricsOverride')
      await cdp.detach()
    }
  }
}
