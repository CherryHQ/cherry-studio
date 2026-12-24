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
const CONFIRM = 'Confirm'
const CANCEL = 'Cancel'
const ADDED = 'Server added successfully'
const TRUST_TITLE = 'Trust and connect imported MCP?'
/** Loopback address that is never requested: every accepted import is declined for trust before activation. */
const REMOTE_URL = 'http://127.0.0.1:18784/mcp'

const conflict = (name: string) => `MCP server already exists: ${name}`
const jsonConfig = (names: string[]) =>
  JSON.stringify({
    mcpServers: Object.fromEntries(names.map((name) => [name, { type: 'streamableHttp', url: REMOTE_URL }]))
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
 * MP-192: Import from JSON submits one atomic batch. A batch that repeats an existing server is rejected as a
 * whole — the dialog stays open, names the conflicting server as a field error and as an error toast, and the new
 * servers ahead of the conflict are not created — while a corrected batch of new servers is imported together.
 */
export async function mcpImportAtomicBatch(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Real Electron UI, IPC and persisted MCP server rows. No model, MCP server or external service is contacted: ' +
      'the streamableHttp entries point at a loopback address that is never requested because each accepted import ' +
      'is declined for trust before activation.'
  })
  const stamp = Date.now()
  const names = {
    existing: app.resourceName(`MP192 existing ${stamp}`),
    blocked: app.resourceName(`MP192 blocked ${stamp}`),
    first: app.resourceName(`MP192 first ${stamp}`),
    second: app.resourceName(`MP192 second ${stamp}`)
  }
  const allNames = Object.values(names)
  let existingRow: McpServerRow | undefined
  let toasts: ToastLog | undefined
  const listOwned = async () => {
    const response = await page.evaluate(() =>
      window.api.dataApi.request({ id: 'mp192-list', method: 'GET', path: '/mcp-servers' })
    )
    expect(response.status).toBe(200)
    const rows = (response.data as McpServerSchemas['/mcp-servers']['GET']['response']).items
    return Object.fromEntries(
      Object.entries(names).map(([key, name]) => [key, rows.filter((row) => row.name === name)])
    ) as Record<keyof typeof names, McpServerRow[]>
  }
  const card = (name: string) => page.locator('[data-slot="mcp-server-row"]').filter({ hasText: name })
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const trust = page.getByRole('dialog', { name: TRUST_TITLE, exact: true })
  const declineTrust = async () => {
    await expect(trust).toBeVisible()
    await trust.getByRole('button', { name: CANCEL, exact: true }).click()
    await expect(trust).toBeHidden()
  }
  const toastEntries = async () => (await toasts?.evaluate(({ entries }) => entries.slice())) ?? []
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

    await test.step('1) Import server A through Import from JSON and decline trust', async () => {
      expect(await listOwned()).toEqual({ existing: [], blocked: [], first: [], second: [] })
      current = await openImport()
      await submit(current, jsonConfig([names.existing]))
      await expect(current.dialog).toBeHidden()
      await declineTrust()
      const owned = await listOwned()
      expect(owned.existing).toEqual([expect.objectContaining({ isActive: false, isTrusted: false })])
      existingRow = owned.existing[0]
      await expect(card(names.existing)).toBeVisible()
    })

    await test.step('2) Import a batch that starts with a new server and then repeats server A', async () => {
      // The success toast of step 1 auto-dismisses after ~3 s; let it disappear so the recorder only sees this step.
      await expect(page.locator('[aria-label="notifications"] [role="status"]')).toHaveCount(0)
      toasts = await recordToasts(page)
      current = await openImport()
      await submit(current, jsonConfig([names.blocked, names.existing]))
    })

    await test.step('3) The rejected batch names the conflict in the dialog and as a toast, and creates nothing', async () => {
      const message = conflict(names.existing)
      await expect(current.dialog).toBeVisible()
      await expect(current.dialog.locator('[data-slot="form-message"]')).toHaveText(message)
      await expect
        .poll(async () => (await toastEntries()).some((entry) => entry.role === 'alert' && entry.text === message))
        .toBe(true)
      // The conflict is the only notification: nothing reports a partial success for the leading new server.
      expect((await toastEntries()).filter((entry) => entry.role === 'status')).toEqual([])
      expect((await toastEntries()).filter((entry) => entry.role === 'alert' && entry.text !== message)).toEqual([])
      // The new server ahead of the conflict is not created and the existing row is left untouched.
      const owned = await listOwned()
      expect(owned.existing).toEqual([existingRow])
      expect(owned.blocked).toEqual([])
      await expect(card(names.blocked)).toHaveCount(0)
      await screenshot('MP-192 conflicting batch rejected without partial import')
    })

    await test.step('4) A corrected batch of two new servers is imported together and the dialog closes', async () => {
      await submit(current, jsonConfig([names.first, names.second]))
      await expect(current.dialog).toBeHidden()
      await expect(trust).toBeVisible()
      await expect(trust.getByText(names.first, { exact: true })).toBeVisible()
      await expect(trust.getByText(names.second, { exact: true })).toBeVisible()
      await declineTrust()
      const owned = await listOwned()
      expect(owned.first).toEqual([expect.objectContaining({ isActive: false, isTrusted: false })])
      expect(owned.second).toEqual([expect.objectContaining({ isActive: false, isTrusted: false })])
      expect(owned.existing).toEqual([existingRow])
      expect(owned.blocked).toEqual([])
      await expect(card(names.first)).toBeVisible()
      await expect(card(names.second)).toBeVisible()
      await expect
        .poll(async () => (await toastEntries()).some((entry) => entry.role === 'status' && entry.text === ADDED))
        .toBe(true)
      await screenshot('MP-192 corrected batch imported together')
    })
  } finally {
    if (toasts) {
      await toasts.evaluate(({ stop }) => stop()).catch(() => undefined)
      await toasts.dispose().catch(() => undefined)
    }
    await page.evaluate(async (allNames) => {
      const response = await window.api.dataApi.request({
        id: 'mp192-cleanup-list',
        method: 'GET',
        path: '/mcp-servers'
      })
      if (response.status !== 200) return
      const items = (response.data as { items?: { id: string; name: string }[] }).items ?? []
      for (const { id } of items.filter(({ name }) => allNames.includes(name))) {
        await window.api.ipcApi.request('mcp.server.remove', { serverId: id })
      }
    }, allNames)
  }
}
