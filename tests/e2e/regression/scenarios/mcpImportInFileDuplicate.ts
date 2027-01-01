import { writeFile } from 'node:fs/promises'

import { expect, type JSHandle, type Locator, type Page, type TestInfo } from '@playwright/test'

import type { McpServerSchemas } from '@shared/data/api/schemas/mcpServers'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { test } from '../fixture'
import { openMcpServers } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

type McpServerRow = McpServerSchemas['/mcp-servers']['GET']['response']['items'][number]
type ToastEntry = { role: string; text: string }
type ToastLog = JSHandle<{ entries: ToastEntry[]; stop: () => void }>
/** Add in the Extensions dialog; Confirm in the settings import modal of older releases. */
type ImportDialog = { dialog: Locator; submit: string }

const ADD = 'Add'
const CANCEL = 'Cancel'
const CONFIRM = 'Confirm'
const ADDED = 'Server added successfully'
const TRUST_TITLE = 'Trust and connect imported MCP?'
/** Loopback addresses that are never requested: every accepted import is declined for trust before activation. */
const REMOTE_URL = 'http://127.0.0.1:18786/mcp'

const conflict = (name: string) => `MCP server already exists: ${name}`
/**
 * The export format: each record carries its display name, so a second record that shares that name is written
 * under a `<name>-2` key and both records convert to the same server on import.
 */
const exportedConfig = (records: Array<[key: string, name: string, url: string]>) =>
  JSON.stringify({
    mcpServers: Object.fromEntries(records.map(([key, name, url]) => [key, { name, type: 'streamableHttp', url }]))
  })

/** Toasts auto-dismiss after 3 s; record each one as it mounts so a transient error cannot escape. */
const recordToasts = (page: Page): Promise<ToastLog> =>
  page.evaluateHandle(() => {
    const entries: { role: string; text: string }[] = []
    const known = new Map<Element, number>()
    const record = () => {
      for (const node of document.querySelectorAll<HTMLElement>(
        '[aria-label="notifications"] [role="status"], [aria-label="notifications"] [role="alert"]'
      )) {
        let index = known.get(node)
        if (index === undefined) {
          index = entries.length
          known.set(node, index)
          entries.push({ role: node.getAttribute('role') ?? '', text: '' })
        }
        entries[index].text = (node.textContent ?? '').trim()
      }
    }
    const observer = new MutationObserver(record)
    observer.observe(document.documentElement, { childList: true, subtree: true })
    return { entries, stop: () => observer.disconnect() }
  })

/**
 * MP-230: a pasted MCP JSON batch that repeats one configuration under two keys (how the export writes two records
 * with the same display name) imports that server once instead of rejecting the batch as a conflict, and the other
 * servers of the batch are kept. A batch that repeats a server installed on this machine is still rejected as a
 * whole: the dialog names the installed server and the new server ahead of it is not created.
 */
export async function mcpImportInFileDuplicate(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Real Electron UI, IPC and persisted MCP server rows. No model, MCP server or external service is contacted: ' +
      'the streamableHttp entries point at loopback addresses that are never requested because each accepted import ' +
      'is declined for trust before activation.'
  })
  const stamp = Date.now()
  const names = {
    duplicate: app.resourceName(`MP230 duplicate ${stamp}`),
    control: app.resourceName(`MP230 control ${stamp}`),
    fresh: app.resourceName(`MP230 fresh ${stamp}`)
  }
  const duplicateKey = `${names.duplicate}-2`
  const urls = {
    duplicate: `${REMOTE_URL}/duplicate`,
    control: `${REMOTE_URL}/control`,
    fresh: `${REMOTE_URL}/fresh`
  }
  const config = {
    /** The repeated record under both export keys, followed by an unrelated server. */
    backup: exportedConfig([
      [names.duplicate, names.duplicate, urls.duplicate],
      [duplicateKey, names.duplicate, urls.duplicate],
      [names.control, names.control, urls.control]
    ]),
    /** A new server ahead of the now-installed record, which the file still repeats. */
    installedRepeat: exportedConfig([
      [names.fresh, names.fresh, urls.fresh],
      [names.duplicate, names.duplicate, urls.duplicate],
      [duplicateKey, names.duplicate, urls.duplicate]
    ]),
    freshOnly: exportedConfig([[names.fresh, names.fresh, urls.fresh]])
  }
  const imported = (url: string) => ({
    type: 'streamableHttp',
    baseUrl: url,
    installSource: 'manual',
    isActive: false,
    isTrusted: false
  })
  const listOwned = async () => {
    const response = await page.evaluate(() =>
      window.api.dataApi.request({ id: 'mp230-list', method: 'GET', path: '/mcp-servers' })
    )
    expect(response.status).toBe(200)
    const rows = (response.data as McpServerSchemas['/mcp-servers']['GET']['response']).items
    return Object.fromEntries(
      Object.entries(names).map(([key, name]) => [key, rows.filter((row) => row.name === name)])
    ) as Record<keyof typeof names, McpServerRow[]>
  }
  const card = (name: string) => page.locator('[data-slot="mcp-server-row"]').filter({ hasText: name })
  const trust = page.getByRole('dialog', { name: TRUST_TITLE, exact: true })
  const declineTrust = async () => {
    await expect(trust).toBeVisible()
    await trust.getByRole('button', { name: CANCEL, exact: true }).click()
    await expect(trust).toBeHidden()
  }
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  let toasts: ToastLog | undefined
  /** Toasts recorded since `since`, so an earlier step's success toast is not mistaken for this step's. */
  const toastEntries = async (since = 0) =>
    ((await toasts?.evaluate(({ entries }) => entries.slice())) ?? []).slice(since)
  let installedRows: McpServerRow[] | undefined
  let controlRows: McpServerRow[] | undefined
  try {
    const management = await openMcpServers(page)
    /** Add → Import from JSON: current builds open the Extensions dialog, older releases the settings modal. */
    const openImport = async (): Promise<ImportDialog> => {
      await management.getByRole('button', { name: ADD, exact: true }).click()
      await page.getByText('Import from JSON', { exact: true }).click()
      const custom = page.getByTestId('add-custom-mcp-dialog')
      const legacy = page.getByRole('dialog', { name: 'Import from JSON', exact: true })
      await expect(custom.or(legacy)).toBeVisible()
      const isCustom = await custom.isVisible()
      return { dialog: isCustom ? custom : legacy, submit: isCustom ? ADD : CONFIRM }
    }
    const submit = async (current: ImportDialog, config: string) => {
      await current.dialog.locator('[contenteditable="true"]').fill(config)
      await current.dialog.getByRole('button', { name: current.submit, exact: true }).click()
    }
    let current: ImportDialog
    let baseline = 0
    toasts = await recordToasts(page)

    await test.step('1) A backup that repeats one record under a second key imports it once and keeps the other server', async () => {
      expect(await listOwned()).toEqual({ duplicate: [], control: [], fresh: [] })
      current = await openImport()
      await submit(current, config.backup)
      await expect(current.dialog).toBeHidden()
      await expect(trust).toBeVisible()
      // The trust confirmation lists every created server once: the repeated record did not create a second one.
      await expect(trust.getByText(names.duplicate, { exact: true })).toHaveCount(1)
      await expect(trust.getByText(urls.duplicate, { exact: true })).toHaveCount(1)
      await expect(trust.getByText(names.control, { exact: true })).toHaveCount(1)
      await expect(trust.getByText(urls.control, { exact: true })).toHaveCount(1)
      await screenshot('MP-230 trust confirmation lists the deduplicated import')
      await declineTrust()
      const owned = await listOwned()
      expect(owned.duplicate).toEqual([expect.objectContaining(imported(urls.duplicate))])
      expect(owned.control).toEqual([expect.objectContaining(imported(urls.control))])
      expect(owned.fresh).toEqual([])
      installedRows = owned.duplicate
      controlRows = owned.control
      await expect(card(names.duplicate)).toHaveCount(1)
      await expect(card(names.duplicate)).toBeVisible()
      await expect(card(names.control)).toBeVisible()
      await expect
        .poll(async () => (await toastEntries()).some((entry) => entry.role === 'status' && entry.text === ADDED))
        .toBe(true)
      expect((await toastEntries()).filter((entry) => entry.role === 'alert')).toEqual([])
      await screenshot('MP-230 repeated record imported once')
    })

    await test.step('2) Import a batch led by a new server that repeats the installed record', async () => {
      // The success toast of step 1 auto-dismisses after ~3 s; let it disappear so only this step's toasts remain.
      await expect(page.locator('[aria-label="notifications"] [role="status"]')).toHaveCount(0)
      baseline = (await toastEntries()).length
      current = await openImport()
      await submit(current, config.installedRepeat)
    })

    await test.step('3) The batch is rejected as a whole: the installed server is named and the new server is not created', async () => {
      const message = conflict(names.duplicate)
      await expect(current.dialog).toBeVisible()
      await expect(current.dialog.locator('[data-slot="form-message"]')).toHaveText(message)
      await expect
        .poll(async () =>
          (await toastEntries(baseline)).some((entry) => entry.role === 'alert' && entry.text === message)
        )
        .toBe(true)
      // The conflict is the only notification: nothing reports a partial success for the leading new server.
      expect((await toastEntries(baseline)).filter((entry) => entry.role === 'status')).toEqual([])
      expect(
        (await toastEntries(baseline)).filter((entry) => entry.role === 'alert' && entry.text !== message)
      ).toEqual([])
      const owned = await listOwned()
      expect(owned.duplicate).toEqual(installedRows)
      expect(owned.control).toEqual(controlRows)
      expect(owned.fresh).toEqual([])
      await expect(card(names.fresh)).toHaveCount(0)
      await screenshot('MP-230 batch repeating an installed server rejected without partial import')
    })

    await test.step('4) The new server alone imports through the same dialog', async () => {
      baseline = (await toastEntries()).length
      await submit(current, config.freshOnly)
      await expect(current.dialog).toBeHidden()
      await expect(trust).toBeVisible()
      await expect(trust.getByText(urls.fresh, { exact: true })).toBeVisible()
      await declineTrust()
      const owned = await listOwned()
      expect(owned.fresh).toEqual([expect.objectContaining(imported(urls.fresh))])
      expect(owned.duplicate).toEqual(installedRows)
      expect(owned.control).toEqual(controlRows)
      await expect(card(names.fresh)).toBeVisible()
      await expect(card(names.duplicate)).toHaveCount(1)
      await expect
        .poll(async () =>
          (await toastEntries(baseline)).some((entry) => entry.role === 'status' && entry.text === ADDED)
        )
        .toBe(true)
      await screenshot('MP-230 new server imported alone after the rejected batch')
    })
  } finally {
    if (toasts) {
      await toasts.evaluate(({ stop }) => stop()).catch(() => undefined)
      await toasts.dispose().catch(() => undefined)
    }
    await page.evaluate(async (names) => {
      const response = await window.api.dataApi.request({
        id: 'mp230-cleanup-list',
        method: 'GET',
        path: '/mcp-servers'
      })
      if (response.status !== 200) return
      const items = (response.data as { items?: { id: string; name: string }[] }).items ?? []
      for (const { id } of items.filter(({ name }) => names.includes(name))) {
        await window.api.ipcApi.request('mcp.server.remove', { serverId: id })
      }
    }, Object.values(names))
  }
}
