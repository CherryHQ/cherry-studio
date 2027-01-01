import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'

import { expect, type JSHandle, type Page, type TestInfo } from '@playwright/test'

import { McpServerSchema } from '@shared/data/types/mcpServer'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { test } from '../fixture'
import { openSettingsSection } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

// en-US catalog (the scenario pins app.language): settings.mcp.startError, deleteSuccess, deleteServer,
// deleteServerConfirm and settings.mcp.runtimeStatus.*.
const START_FAILED = 'Start failed'
const DELETED = 'Server deleted successfully'
const DELETE_SERVER = 'Delete Server'
const DELETE_SERVER_CONFIRM = 'Are you sure you want to delete this server?'
const CONNECTING = 'Connecting'
const DISABLED = 'Disabled'
const ERROR = 'Error'

/** Comfortably longer than the delete confirmation needs; an expired hold refuses the request, so startup never completes. */
const HOLD_MS = 30_000

type HeldRequest = { closedByClient: boolean }

/** The same refusal the MP-17 offline MCP server answers with. */
const refuse = (res: ServerResponse, error: string) => {
  res.writeHead(503, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ error }))
}

/**
 * Loopback stand-in for the external MCP server: `/slow` accepts the activation's POSTs (the version negotiation
 * probe, then initialize) and keeps each response open until the client goes away, so the activation stays in
 * flight; `/failing` refuses every request with 503. Only the external server is a fixture: activation, removal,
 * status handling and navigation are the real application's.
 */
async function startStartupServer() {
  const held: HeldRequest[] = []
  const refused: string[] = []
  const timers = new Set<NodeJS.Timeout>()
  const server = createServer((req, res) => {
    if (req.url === '/slow') {
      if (req.method !== 'POST') {
        res.writeHead(405).end()
        return
      }
      req.resume()
      const entry: HeldRequest = { closedByClient: false }
      held.push(entry)
      const timer = setTimeout(() => {
        timers.delete(timer)
        refuse(res, 'MP237 fixture: held initialize expired')
      }, HOLD_MS)
      timers.add(timer)
      res.on('close', () => {
        if (timers.delete(timer)) entry.closedByClient = true
      })
      return
    }
    refused.push(`${req.method} ${req.url}`)
    refuse(res, 'MP237 fixture: startup refused')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No MCP fixture port')
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    held,
    refused,
    async close() {
      for (const timer of timers) clearTimeout(timer)
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

type Notification = { kind: 'status' | 'alert' | 'startFailure'; text: string }
type NotificationLog = JSHandle<{ entries: Notification[]; stop: () => void }>

/** Toasts auto-dismiss and dialogs close on their own; record each as it mounts so a transient one cannot escape. */
const recordNotifications = (page: Page): Promise<NotificationLog> =>
  page.evaluateHandle(
    ({ startFailed }) => {
      const entries: { kind: Notification['kind']; text: string }[] = []
      const known = new Map<Element, number>()
      const record = () => {
        for (const node of document.querySelectorAll<HTMLElement>(
          '[aria-label="notifications"] [role="status"], [aria-label="notifications"] [role="alert"], [role="dialog"]'
        )) {
          const role = node.getAttribute('role') ?? ''
          const text = (node.textContent ?? '').trim()
          const kind: Notification['kind'] | null =
            role === 'dialog' ? (text.includes(startFailed) ? 'startFailure' : null) : (role as Notification['kind'])
          if (!kind) continue
          let index = known.get(node)
          if (index === undefined) {
            index = entries.length
            known.set(node, index)
            entries.push({ kind, text: '' })
          }
          entries[index].text = text
        }
      }
      const observer = new MutationObserver(record)
      observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true })
      return { entries, stop: () => observer.disconnect() }
    },
    { startFailed: START_FAILED }
  )

/**
 * MP-237: removing an MCP server from its detail page while its activation is still connecting closes the
 * connection, which rejects the startup before the removal IPC settles. A removal that succeeds must not surface
 * that rejection as the Start failed dialog: the deletion toast appears and the page returns to the server list
 * without the server. Without a removal the same startup failure still opens the dialog.
 */
export async function mcpRemoveDuringStartup(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Real Electron UI, IPC, runtime and persisted MCP server rows. The only fixture is a loopback stand-in for the ' +
      'external MCP server: it holds the activation requests for the removed server and refuses the control with 503. ' +
      'No model or external service is contacted.'
  })
  testInfo.annotations.push({
    type: 'uncovered',
    description:
      'A removal that itself fails (the mcp.server.remove IPC rejecting) cannot be produced from this UI: the Delete ' +
      'button is absent for plugin-managed servers and the runtime removal has no injectable failure. That branch ' +
      'stays covered by the McpSettings renderer test.'
  })
  const fixture = await startStartupServer()
  const stamp = Date.now()
  const names = {
    removed: app.resourceName(`removed while starting ${stamp}`),
    control: app.resourceName(`start failure ${stamp}`)
  }
  const serverIds: string[] = []
  const readServer = (id: string) =>
    page.evaluate(
      (id) => window.api.dataApi.request({ id: 'mp237-read', method: 'GET', path: `/mcp-servers/${id}` }),
      id
    )
  const row = (name: string) => page.locator('[data-slot="mcp-server-row"]').filter({ hasText: name })
  const detailForm = page.locator('#mcp-settings-form')
  const startFailure = page.getByRole('dialog', { name: START_FAILED, exact: true })
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  let log: NotificationLog | undefined
  const entries = async (): Promise<Notification[]> => (await log?.evaluate(({ entries }) => entries.slice())) ?? []
  try {
    for (const [name, path] of [
      [names.removed, 'slow'],
      [names.control, 'failing']
    ] as const) {
      const created = await page.evaluate(
        ({ name, baseUrl }) =>
          window.api.dataApi.request({
            id: 'mp237-seed',
            method: 'POST',
            path: '/mcp-servers',
            body: { name, type: 'streamableHttp', baseUrl, isActive: false, isTrusted: true, timeout: 60 }
          }),
        { name, baseUrl: `${fixture.baseUrl}/${path}` }
      )
      expect(created.status).toBe(201)
      serverIds.push(McpServerSchema.parse(created.data).id)
    }
    await openSettingsSection(page, 'MCP')
    await row(names.removed).click()
    await expect(detailForm.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue(names.removed)
    await expect(page.getByText(DISABLED, { exact: true })).toBeVisible()
    log = await recordNotifications(page)

    await test.step('1) Delete while the activation is still connecting', async () => {
      await page.getByRole('switch').first().click()
      await expect(page.getByText(CONNECTING, { exact: true })).toBeVisible()
      await expect
        .poll(() => fixture.held.length, { message: 'The activation must reach the MCP server' })
        .toBeGreaterThan(0)
      await page.getByRole('button', { name: 'Delete', exact: true }).click()
      const confirmation = page.getByRole('dialog', { name: DELETE_SERVER, exact: true })
      await expect(confirmation).toContainText(DELETE_SERVER_CONFIRM)
      expect((await readServer(serverIds[0])).status).toBe(200)
      // The activation is still pending when the removal is confirmed: nothing was closed before this point.
      expect(fixture.held.filter(({ closedByClient }) => closedByClient)).toHaveLength(0)
      await confirmation.getByRole('button', { name: 'Delete', exact: true }).click()
      await expect(confirmation).toBeHidden()
      await expect(
        page.locator('[aria-label="notifications"] [role="status"]').filter({ hasText: DELETED })
      ).toBeVisible()
      await expect.poll(async () => (await readServer(serverIds[0])).status).toBe(404)
      await expect(row(names.removed)).toHaveCount(0)
      await expect(row(names.control)).toBeVisible()
      await expect(detailForm).toHaveCount(0)
      await screenshot('MP-237 server removed while connecting returns to the list')
      // The removal closed the in-flight connection: the held activation request was abandoned by the client.
      await expect
        .poll(() => fixture.held.filter(({ closedByClient }) => closedByClient).length, {
          message: 'Removing the server must tear down its pending startup'
        })
        .toBeGreaterThan(0)
      // The rejection that the teardown causes lands right after the removal settles, which the toast and the
      // navigation already announce; allow a grace window before declaring that no dialog was raised.
      await page.waitForTimeout(3_000)
      await expect(startFailure).toHaveCount(0)
      const recorded = await entries()
      expect(recorded.filter(({ kind }) => kind === 'startFailure')).toEqual([])
      expect(recorded.filter(({ kind }) => kind === 'alert')).toEqual([])
      expect(recorded.filter(({ kind }) => kind === 'status').map(({ text }) => text)).toContain(DELETED)
    })

    await test.step('2) Without a removal the same startup failure still opens Start failed', async () => {
      const baseline = (await entries()).length
      await row(names.control).click()
      await expect(detailForm.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue(names.control)
      await expect(page.getByText(DISABLED, { exact: true })).toBeVisible()
      await page.getByRole('switch').first().click()
      await expect(startFailure).toBeVisible({ timeout: 60_000 })
      await expect(startFailure).toContainText('503')
      expect(fixture.refused.length).toBeGreaterThan(0)
      await screenshot('MP-237 Start failed dialog without removal')
      await startFailure.getByRole('button', { name: 'Confirm', exact: true }).click()
      await expect(startFailure).toBeHidden()
      await expect(page.getByText(ERROR, { exact: true })).toBeVisible()
      expect((await readServer(serverIds[1])).status).toBe(200)
      await expect(detailForm.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue(names.control)
      await expect(row(names.removed)).toHaveCount(0)
      const recorded = (await entries()).slice(baseline)
      expect(recorded.filter(({ kind }) => kind === 'startFailure').length).toBe(1)
      expect(recorded.filter(({ kind }) => kind === 'status').map(({ text }) => text)).not.toContain(DELETED)
    })
  } finally {
    if (log) {
      await log.evaluate(({ stop }) => stop()).catch(() => undefined)
      await log.dispose().catch(() => undefined)
    }
    await page.evaluate(async (serverIds) => {
      for (const serverId of serverIds) {
        const response = await window.api.dataApi.request({
          id: 'mp237-cleanup-read',
          method: 'GET',
          path: `/mcp-servers/${serverId}`
        })
        if (response.status === 200) await window.api.ipcApi.request('mcp.server.remove', { serverId })
      }
    }, serverIds)
    await fixture.close()
  }
}
