import { writeFile } from 'node:fs/promises'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import type { McpServerSchemas } from '@shared/data/api/schemas/mcpServers'
import { ThemeMode } from '@shared/data/preference/preferenceTypes'
import { isBuiltinMcpServerName } from '@shared/utils/mcp'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { openSettingsSection } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

type ListedMcpServer = McpServerSchemas['/mcp-servers']['GET']['response']['items'][number]

function isCustomMcpServer(server: ListedMcpServer): boolean {
  return server.type !== 'inMemory' && server.installSource !== 'builtin' && !isBuiltinMcpServerName(server.name)
}

async function listMcpServers(page: Page): Promise<ListedMcpServer[]> {
  const response = await page.evaluate(() =>
    window.api.dataApi.request({
      id: `mp180-list-${Date.now()}`,
      method: 'GET',
      path: '/mcp-servers',
      params: { limit: 200 }
    })
  )
  expect(response.status).toBe(200)
  return (response.data as McpServerSchemas['/mcp-servers']['GET']['response']).items
}

async function assertInViewport(locator: Locator, viewport: { width: number; height: number }, label: string) {
  await expect(locator, `${label} must be visible`).toBeVisible()
  const box = await locator.boundingBox()
  expect(box, `${label} must have a bounding box`).not.toBeNull()
  expect(box!.width, `${label} width`).toBeGreaterThan(0)
  expect(box!.height, `${label} height`).toBeGreaterThan(0)
  expect(box!.x, `${label} left edge`).toBeGreaterThanOrEqual(-1)
  expect(box!.y, `${label} top edge`).toBeGreaterThanOrEqual(-1)
  expect(box!.x + box!.width, `${label} right edge`).toBeLessThanOrEqual(viewport.width + 1)
  expect(box!.y + box!.height, `${label} bottom edge`).toBeLessThanOrEqual(viewport.height + 1)
  return box!
}

export async function mcpSettingsPage(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Local offline MCP server JSON config (loopback placeholder URL) with real Electron UI, DataApi persistence, theme preference, and viewport layout checks.'
  })

  const serverName = app.resourceName(`MP180 Local MCP ${Date.now()}`)
  const originalTheme = await page.evaluate(() => window.api.preference.get('ui.theme_mode'))
  const originalViewport = page.viewportSize()
  const removedPreexisting: ListedMcpServer[] = []

  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }

  try {
    // Ensure a clean custom-server list so empty state and disabled Export as JSON are deterministic.
    const preexisting = (await listMcpServers(page)).filter(isCustomMcpServer)
    for (const server of preexisting) {
      const deleted = await page.evaluate(
        (id) =>
          window.api.dataApi.request({
            id: `mp180-clear-${id}`,
            method: 'DELETE',
            path: `/mcp-servers/${id}`
          }),
        server.id
      )
      expect(deleted.status).toBe(204)
      removedPreexisting.push(server)
    }

    await openSettingsSection(page, 'MCP')
    const content = page.locator('[data-ui~="settings.content"]:visible')
    const title = content.getByText('MCP', { exact: true }).first()
    const filterButton = content.getByRole('button', { name: 'Filter', exact: true })
    const searchTrigger = content.getByRole('button', { name: 'Search MCP servers', exact: true })
    const addButton = content.getByRole('button', { name: 'Add', exact: true })

    // 1) Top-level MCP settings page renders server list & controls directly without a secondary submenu.
    await expect(title).toBeVisible()
    await expect(filterButton).toBeVisible()
    await expect(searchTrigger).toBeVisible()
    await expect(addButton).toBeVisible()
    await expect(content.getByText('No servers configured', { exact: true })).toBeVisible()

    // 2) Add menu has Quick Create / Import from JSON / Export as JSON; Export is disabled when empty.
    await addButton.click()
    const quickCreateItem = page.getByRole('menuitem', { name: 'Quick Create', exact: true })
    const importJsonItem = page.getByRole('menuitem', { name: 'Import from JSON', exact: true })
    const exportJsonItem = page.getByRole('menuitem', { name: 'Export as JSON', exact: true })
    await expect(quickCreateItem).toBeVisible()
    await expect(importJsonItem).toBeVisible()
    await expect(exportJsonItem).toBeVisible()
    await expect(exportJsonItem).toHaveAttribute('aria-disabled', 'true')

    // 3) Import a minimal offline MCP server config via Import from JSON.
    await importJsonItem.click()
    const importDialog = page.getByRole('dialog', { name: 'Import from JSON', exact: true })
    await expect(importDialog).toBeVisible()
    const minimalConfig = JSON.stringify({
      mcpServers: {
        [serverName]: {
          type: 'sse',
          url: 'http://127.0.0.1:1/mcp-offline-placeholder'
        }
      }
    })
    await importDialog.locator('[contenteditable="true"]').fill(minimalConfig)
    await importDialog.getByRole('button', { name: 'Confirm', exact: true }).click()
    await expect(importDialog).toBeHidden()

    const serverRow = content.locator('[data-slot="mcp-server-row"]').filter({ hasText: serverName })
    await expect(serverRow).toBeVisible({ timeout: 15_000 })

    // Verify enable/disable toggle on the imported server row.
    const rowSwitch = serverRow.getByRole('switch')
    const initialChecked = (await rowSwitch.getAttribute('aria-checked')) === 'true'
    await rowSwitch.click()
    await expect(rowSwitch).toHaveAttribute('aria-checked', String(!initialChecked))
    await rowSwitch.click()
    await expect(rowSwitch).toHaveAttribute('aria-checked', String(initialChecked))

    // Verify header search filters the server list by name.
    await searchTrigger.click()
    const searchInput = content.getByRole('searchbox', { name: 'Search MCP servers', exact: true })
    await expect(searchInput).toBeVisible()
    await searchInput.fill(serverName)
    await expect(serverRow).toBeVisible()
    await searchInput.fill('mp180-no-such-server-xyz')
    await expect(serverRow).toBeHidden()
    await expect(content.getByText('No results', { exact: true })).toBeVisible()
    await searchInput.fill('')
    await searchInput.press('Escape')
    await expect(serverRow).toBeVisible()

    // With at least one exportable server present, Export as JSON becomes enabled.
    await addButton.click()
    await expect(exportJsonItem).toBeVisible()
    await expect(exportJsonItem).not.toHaveAttribute('aria-disabled', 'true')
    await page.keyboard.press('Escape')

    // 4) Narrow window (~900px) + dark theme: toolbar alignment and scrollable content area stay intact.
    await page.evaluate((theme) => window.api.preference.set('ui.theme_mode', theme), ThemeMode.dark)
    await expect
      .poll(() => page.evaluate(() => document.documentElement.classList.contains('dark')), { timeout: 10_000 })
      .toBe(true)

    for (const viewport of [
      { width: 900, height: 640 },
      { width: 900, height: 480 }
    ]) {
      await page.setViewportSize(viewport)
      const titleBox = await assertInViewport(title, viewport, 'MCP title')
      const filterBox = await assertInViewport(filterButton, viewport, 'Filter button')
      const searchBox = await assertInViewport(searchTrigger, viewport, 'Search trigger')
      const addBox = await assertInViewport(addButton, viewport, 'Add button')

      const titleCenterY = titleBox.y + titleBox.height / 2
      for (const [label, box] of [
        ['Filter button', filterBox],
        ['Search trigger', searchBox],
        ['Add button', addBox]
      ] as const) {
        const centerY = box.y + box.height / 2
        expect(Math.abs(centerY - titleCenterY), `${label} aligned with MCP title`).toBeLessThanOrEqual(24)
      }

      const scrollViewport = content.locator('[data-slot="scroll-area-viewport"]').first()
      await assertInViewport(scrollViewport, viewport, 'MCP list scroll area')
      const overflow = await scrollViewport.evaluate((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth
      }))
      expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 2)

      if (viewport.height === 640) {
        await screenshot('MP-180 narrow dark MCP settings')
      }
    }

    if (originalViewport) await page.setViewportSize(originalViewport)
    await page.evaluate((theme) => window.api.preference.set('ui.theme_mode', theme), originalTheme)

    // 5) Delete the imported server -> list returns to empty state and Export as JSON is disabled again.
    await serverRow.click()
    await page.getByRole('button', { name: 'Delete', exact: true }).click()
    const confirmDialog = page.getByRole('dialog', { name: 'Delete Server', exact: true })
    await expect(confirmDialog).toBeVisible()
    await confirmDialog.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect(confirmDialog).toBeHidden()

    await expect(content.getByText('No servers configured', { exact: true })).toBeVisible({ timeout: 15_000 })
    await expect.poll(async () => (await listMcpServers(page)).some((s) => s.name === serverName)).toBe(false)

    await addButton.click()
    await expect(exportJsonItem).toBeVisible()
    await expect(exportJsonItem).toHaveAttribute('aria-disabled', 'true')
    await page.keyboard.press('Escape')
  } finally {
    if (originalViewport) {
      await page.setViewportSize(originalViewport).catch(() => undefined)
    }
    await page
      .evaluate((theme) => window.api.preference.set('ui.theme_mode', theme), originalTheme)
      .catch(() => undefined)

    // Remove the test server if it was left behind on failure.
    const remaining = await listMcpServers(page).catch(() => [] as ListedMcpServer[])
    for (const server of remaining) {
      if (server.name === serverName) {
        await page
          .evaluate(
            (id) =>
              window.api.dataApi.request({
                id: `mp180-cleanup-${id}`,
                method: 'DELETE',
                path: `/mcp-servers/${id}`
              }),
            server.id
          )
          .catch(() => undefined)
      }
    }

    // Restore any pre-existing custom servers we temporarily cleared.
    for (const server of removedPreexisting) {
      await page
        .evaluate(
          (body) =>
            window.api.dataApi.request({
              id: `mp180-restore-${Date.now()}`,
              method: 'POST',
              path: '/mcp-servers',
              body
            }),
          {
            name: server.name,
            type: server.type,
            description: server.description,
            baseUrl: server.baseUrl,
            command: server.command,
            args: server.args,
            env: server.env,
            headers: server.headers,
            isActive: server.isActive
          }
        )
        .catch(() => undefined)
    }
  }
}
