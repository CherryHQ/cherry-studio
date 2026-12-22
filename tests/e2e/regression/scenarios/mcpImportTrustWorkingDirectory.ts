import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import type { McpServerSchemas } from '@shared/data/api/schemas/mcpServers'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { test } from '../fixture'
import { openSettingsSection } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

type McpServerRow = McpServerSchemas['/mcp-servers']['GET']['response']['items'][number]

const COMMAND = 'node server.mjs'
const WORKING_DIRECTORY = 'Working Directory'
const TRUST_TITLE = 'Trust and connect imported MCP?'
/** Loopback address that is never requested: the import is declined before any server is activated. */
const REMOTE_URL = 'http://127.0.0.1:18782/mcp'

/**
 * MP-182: the trust confirmation of an MCP JSON import lists the working directory of every stdio server, so
 * servers that only differ by `cwd` stay distinguishable. Declining leaves every imported server untrusted.
 */
export async function mcpImportTrustWorkingDirectory(
  app: RegressionApp,
  page: Page,
  testInfo: TestInfo
): Promise<void> {
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Real Electron UI, IPC and persisted MCP server rows. No model, MCP server or external service is contacted: ' +
      'the trust confirmation is declined before activation.'
  })
  const stamp = Date.now()
  const names = {
    one: app.resourceName(`cwd one ${stamp}`),
    two: app.resourceName(`cwd two ${stamp}`),
    bare: app.resourceName(`cwd none ${stamp}`),
    remote: app.resourceName(`cwd remote ${stamp}`)
  }
  const cwd = {
    one: join(app.paths.workspace, 'mcp-one'),
    two: join(app.paths.workspace, 'mcp-two'),
    remote: join(app.paths.workspace, 'mcp-remote')
  }
  for (const directory of Object.values(cwd)) await mkdir(directory, { recursive: true })
  const config = JSON.stringify({
    mcpServers: {
      [names.one]: { type: 'stdio', command: 'node', args: ['server.mjs'], cwd: cwd.one },
      [names.two]: { type: 'stdio', command: 'node', args: ['server.mjs'], cwd: cwd.two },
      [names.bare]: { type: 'stdio', command: 'node', args: ['server.mjs'] },
      [names.remote]: { type: 'streamableHttp', url: REMOTE_URL, cwd: cwd.remote }
    }
  })
  const owned = (servers: McpServerRow[]) =>
    servers.filter(({ name }) => Object.values(names).includes(name)).sort((a, b) => a.name.localeCompare(b.name))
  const listOwned = async () => {
    const response = await page.evaluate(() =>
      window.api.dataApi.request({ id: 'mp182-list', method: 'GET', path: '/mcp-servers' })
    )
    expect(response.status).toBe(200)
    return owned((response.data as McpServerSchemas['/mcp-servers']['GET']['response']).items)
  }
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const importDialog = page.getByRole('dialog', { name: 'Import from JSON', exact: true })
  const trust = page.getByRole('dialog', { name: TRUST_TITLE, exact: true })
  // The multi-server preview renders each server name directly inside its own bordered block.
  const block = (name: string): Locator => trust.getByText(name, { exact: true }).locator('..')

  try {
    await test.step('1) Open the MCP settings page and start Import from JSON', async () => {
      expect(await listOwned()).toEqual([])
      await openSettingsSection(page, 'MCP')
      await page.getByRole('button', { name: 'Add', exact: true }).click()
      await page.getByText('Import from JSON', { exact: true }).click()
      await expect(importDialog).toBeVisible()
    })

    await test.step('2) Import two stdio servers with the same command and different working directories', async () => {
      await importDialog.locator('[contenteditable="true"]').fill(config)
      await importDialog.getByRole('button', { name: 'Confirm', exact: true }).click()
      await expect(importDialog).toBeHidden()
      await expect(trust).toBeVisible()
    })

    await test.step('3) Both stdio servers show a Working Directory row with their own cwd', async () => {
      const one = block(names.one)
      const two = block(names.two)
      await expect(one.getByText('Command', { exact: true })).toBeVisible()
      await expect(one.getByText(COMMAND, { exact: true })).toBeVisible()
      await expect(one.getByText(WORKING_DIRECTORY, { exact: true })).toBeVisible()
      await expect(one.getByText(cwd.one, { exact: true })).toBeVisible()
      await expect(one).not.toContainText(cwd.two)
      await expect(two.getByText(COMMAND, { exact: true })).toBeVisible()
      await expect(two.getByText(WORKING_DIRECTORY, { exact: true })).toBeVisible()
      await expect(two.getByText(cwd.two, { exact: true })).toBeVisible()
      await expect(two).not.toContainText(cwd.one)
      await expect(trust.getByText(COMMAND, { exact: true })).toHaveCount(3)
      await expect(trust.getByText(WORKING_DIRECTORY, { exact: true })).toHaveCount(2)
      await screenshot('MP-182 trust confirmation shows each working directory')
    })

    await test.step('4) A server without cwd has no Working Directory row and a URL server hides its cwd', async () => {
      const bare = block(names.bare)
      await expect(bare.getByText(COMMAND, { exact: true })).toBeVisible()
      await expect(bare).not.toContainText(WORKING_DIRECTORY)
      const remote = block(names.remote)
      await expect(remote.getByText('URL', { exact: true })).toBeVisible()
      await expect(remote.getByText(REMOTE_URL, { exact: true })).toBeVisible()
      await expect(remote).not.toContainText(WORKING_DIRECTORY)
      await expect(remote).not.toContainText(cwd.remote)
      await expect(trust).not.toContainText(/\b(?:undefined|null)\b/)
      await remote.scrollIntoViewIfNeeded()
      await screenshot('MP-182 trust confirmation without cwd and with a URL server')
    })

    await test.step('5) Cancel keeps every imported server untrusted and inactive', async () => {
      // AddMcpServerModal persists the import before asking for trust, so the rows exist but never activate.
      await trust.getByRole('button', { name: 'Cancel', exact: true }).click()
      await expect(trust).toBeHidden()
      for (const name of Object.values(names)) {
        const row = page.locator('[data-slot="mcp-server-row"]').filter({ hasText: name })
        await expect(row).toBeVisible()
        await expect(row.getByRole('switch')).not.toBeChecked()
      }
      const servers = await listOwned()
      expect(servers.map(({ name }) => name)).toEqual(Object.values(names).sort((a, b) => a.localeCompare(b)))
      for (const server of servers) {
        expect(server, `${server.name} must stay untrusted`).toMatchObject({ isActive: false, isTrusted: false })
      }
      expect(servers.find(({ name }) => name === names.one)?.cwd).toBe(cwd.one)
      expect(servers.find(({ name }) => name === names.two)?.cwd).toBe(cwd.two)
      await screenshot('MP-182 imported servers stay disabled after cancelling trust')
    })
  } finally {
    await page.evaluate(async (names) => {
      const response = await window.api.dataApi.request({
        id: 'mp182-cleanup-list',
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
