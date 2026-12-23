import { writeFile } from 'node:fs/promises'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import type { McpServerSchemas } from '@shared/data/api/schemas/mcpServers'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { AssistantSchema } from '../../../../src/shared/data/types/assistant'
import { TopicSchema } from '../../../../src/shared/data/types/topic'
import { test } from '../fixture'
import { openAssistantEditor } from '../helpers/assistants'
import { selectSidebarApp, showConversationSidebar } from '../helpers/navigation'
import { openMcpServers } from '../helpers/settings'
import { revealVirtualized } from '../helpers/virtualList'
import type { RegressionApp } from '../RegressionApp'

type Rect = { top: number; bottom: number; left: number; right: number }

interface DialogGeometry {
  innerHeight: number
  /** The dialog ceiling is `calc(100dvh - 2rem)`. */
  ceiling: number
  dialog: Rect
  viewport: Rect & { scrollHeight: number; clientHeight: number; scrollTop: number; overflowY: string }
  footer: Rect
  footerIsDirectChild: boolean
  message: Rect
}

interface ImportDialog {
  dialog: Locator
  /** Add in the Extensions dialog; Confirm in the assistant editor's import modal. */
  submit: string
}

const ENTRY_COUNT = 24
const INVALID_TYPE_MESSAGE = 'Server type is inMemory but this is not a builtin MCP server, which is not allowed'
const INVALID_JSON_TITLE = 'Invalid input, please check JSON format'
const TRUST_TITLE = 'Trust and connect imported MCP?'
const CANCEL = 'Cancel'
const CONFIRM = 'Confirm'
const ADD = 'Add'
/** Loopback address that is never requested: the corrected import is declined before any server is activated. */
const REMOTE_URL = 'http://127.0.0.1:18782/mcp'
/** A short window makes the long error list overflow the dialog on every runner display. */
const VIEWPORT = { width: 1280, height: 720 }

const measureImportDialog = (dialog: Locator): Promise<DialogGeometry> =>
  dialog.evaluate((element) => {
    const rect = (node: Element): Rect => {
      const { top, bottom, left, right } = node.getBoundingClientRect()
      return { top, bottom, left, right }
    }
    const message = element.querySelector('[data-slot="form-message"]')
    const viewport = message?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')
    const footer = element.querySelector('[data-slot="dialog-footer"]')
    if (!message || !viewport || !footer) {
      throw new Error('The import dialog must render its message inside a scroll area above a footer')
    }
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize)
    return {
      innerHeight,
      ceiling: innerHeight - 2 * rem,
      dialog: rect(element),
      viewport: {
        ...rect(viewport),
        scrollHeight: viewport.scrollHeight,
        clientHeight: viewport.clientHeight,
        scrollTop: viewport.scrollTop,
        overflowY: getComputedStyle(viewport).overflowY
      },
      footer: rect(footer),
      footerIsDirectChild: footer.parentElement === element,
      message: rect(message)
    }
  })

/** Step 2: both actions sit in a footer outside the scroll area, inside the window and clickable. */
async function assertActionsReachable(dialog: Locator, submit: string): Promise<void> {
  const geometry = await measureImportDialog(dialog)
  // #28451: the dialog used to grow past the window; the overflowing list now stops at the viewport ceiling.
  expect(geometry.dialog.top).toBeGreaterThanOrEqual(0)
  expect(geometry.dialog.bottom).toBeLessThanOrEqual(geometry.innerHeight)
  expect(geometry.dialog.bottom - geometry.dialog.top).toBeGreaterThanOrEqual(geometry.ceiling - 1)
  expect(geometry.dialog.bottom - geometry.dialog.top).toBeLessThanOrEqual(geometry.ceiling + 1)
  expect(geometry.footerIsDirectChild).toBe(true)
  expect(geometry.footer.top).toBeGreaterThanOrEqual(0)
  expect(geometry.footer.bottom).toBeLessThanOrEqual(geometry.innerHeight)

  const footer = dialog.locator('[data-slot="dialog-footer"]')
  const scrollArea = dialog.locator('[data-slot="scroll-area-viewport"]')
  for (const name of [CANCEL, submit]) {
    const action = dialog.getByRole('button', { name, exact: true })
    await expect(footer.getByRole('button', { name, exact: true })).toBeVisible()
    await expect(scrollArea.getByRole('button', { name, exact: true })).toHaveCount(0)
    await expect(action).toBeVisible()
    await expect(action).toBeEnabled()
    await expect(action).toBeInViewport({ ratio: 1 })
    await action.click({ trial: true })
  }
}

/** Step 3: the errors overflow a bounded scroll area, and a real wheel scroll reaches the last one. */
async function assertErrorsScroll(page: Page, dialog: Locator, submit: string, lastAlias: string): Promise<void> {
  const before = await measureImportDialog(dialog)
  expect(['auto', 'scroll']).toContain(before.viewport.overflowY)
  expect(before.viewport.scrollHeight).toBeGreaterThan(before.viewport.clientHeight)
  expect(before.viewport.top).toBeGreaterThanOrEqual(before.dialog.top)
  expect(before.viewport.bottom).toBeLessThanOrEqual(before.footer.top)
  // The list is taller than its window, so the last errors are only readable after scrolling.
  expect(before.message.bottom).toBeGreaterThan(before.viewport.bottom)

  // Wheel over the error text; before it is in view, the point falls on the label right above the list.
  const pointer = await dialog.evaluate((element) => {
    const message = element.querySelector('[data-slot="form-message"]')
    const viewport = message?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')
    if (!message || !viewport) throw new Error('The validation message must be inside the scroll area')
    const box = viewport.getBoundingClientRect()
    const y = Math.min(Math.max(message.getBoundingClientRect().top + 4, box.top + 4), box.bottom - 4)
    return { x: box.left + box.width / 2, y }
  })
  await page.mouse.move(pointer.x, pointer.y)
  const scrolledToEnd = (initialScrollTop: number) =>
    dialog.evaluate((element, initial) => {
      const viewport = element
        .querySelector('[data-slot="form-message"]')
        ?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')
      if (!viewport) return false
      return viewport.scrollTop > initial && viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - 1
    }, initialScrollTop)
  await expect
    .poll(
      async () => {
        await page.mouse.wheel(0, 480)
        return scrolledToEnd(before.viewport.scrollTop)
      },
      { timeout: 10_000, message: 'Wheel scrolling must reach the end of the validation errors' }
    )
    .toBe(true)

  const last = await dialog.evaluate((element, alias) => {
    const message = element.querySelector('[data-slot="form-message"]')
    const textNode = Array.from(message?.childNodes ?? []).find(
      (node): node is Text => node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').includes(alias)
    )
    if (!message || !textNode) throw new Error(`The validation message has no line for ${alias}`)
    const text = textNode.textContent ?? ''
    const range = document.createRange()
    range.setStart(textNode, text.lastIndexOf(`mcpServers.${alias}`))
    range.setEnd(textNode, text.length)
    const line = range.getBoundingClientRect()
    const viewport = message.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')
    if (!viewport) throw new Error('The validation message must be inside the scroll area')
    const box = viewport.getBoundingClientRect()
    return { line: { top: line.top, bottom: line.bottom }, viewport: { top: box.top, bottom: box.bottom } }
  }, lastAlias)
  expect(last.line.top).toBeGreaterThanOrEqual(last.viewport.top - 1)
  expect(last.line.bottom).toBeLessThanOrEqual(last.viewport.bottom + 1)

  // Scrolling the errors never moves the actions out of the window.
  for (const name of [CANCEL, submit]) {
    const action = dialog.getByRole('button', { name, exact: true })
    await expect(action).toBeInViewport({ ratio: 1 })
    await action.click({ trial: true })
  }
}

/** Paste a config and press the primary action; returns the rendered validation message. */
async function submitConfig(dialog: Locator, submit: string, config: string): Promise<Locator> {
  await dialog.locator('[contenteditable="true"]').fill(config)
  await dialog.getByRole('button', { name: submit, exact: true }).click()
  const message = dialog.locator('[data-slot="form-message"]')
  await expect(message).toBeVisible()
  return message
}

/**
 * MP-190: with many validation errors the MCP JSON import dialog stays inside the viewport, keeps its action
 * buttons reachable outside the scrolling error list, and still submits a corrected config.
 * Covers the Extensions `AddCustomMcpDialog` and the assistant editor's `AddMcpServerModal`.
 */
export async function mcpImportDialogLongErrors(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Real Electron UI, IPC and persisted MCP server rows. No model, MCP server or external service is contacted: ' +
      'invalid entries are rejected by the renderer validator and the corrected import is declined before activation.'
  })
  const aliases = Array.from(
    { length: ENTRY_COUNT },
    (_, index) => `mp190-invalid-${String(index + 1).padStart(2, '0')}`
  )
  const lastAlias = aliases[aliases.length - 1]
  const invalidConfig = JSON.stringify({
    mcpServers: Object.fromEntries(aliases.map((alias) => [alias, { type: 'inMemory' }]))
  })
  const acceptedName = app.resourceName(`accepted ${Date.now()}`)
  const validConfig = JSON.stringify({
    mcpServers: { [acceptedName]: { type: 'streamableHttp', url: REMOTE_URL } }
  })
  const originalViewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
  let assistantId: string | undefined
  const listOwned = async () => {
    const response = await page.evaluate(() =>
      window.api.dataApi.request({ id: 'mp190-list', method: 'GET', path: '/mcp-servers' })
    )
    expect(response.status).toBe(200)
    const rows = (response.data as McpServerSchemas['/mcp-servers']['GET']['response']).items
    return {
      accepted: rows.filter(({ name }) => name === acceptedName),
      rejected: rows.filter(({ name }) => aliases.includes(name))
    }
  }
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  /** Add → Import from JSON: current builds open the Extensions dialog, older releases the settings modal. */
  const openImportDialog = async (management: Locator): Promise<ImportDialog> => {
    await management.getByRole('button', { name: ADD, exact: true }).click()
    await page.getByText('Import from JSON', { exact: true }).click()
    const custom = page.getByTestId('add-custom-mcp-dialog')
    const legacy = page.getByRole('dialog', { name: 'Import from JSON', exact: true })
    await expect(custom.or(legacy)).toBeVisible()
    const isCustom = await custom.isVisible()
    return { dialog: isCustom ? custom : legacy, submit: isCustom ? ADD : CONFIRM }
  }
  try {
    await page.setViewportSize(VIEWPORT)
    let management: Locator
    let current: ImportDialog

    await test.step('1) Open Import from JSON from the MCP list and paste 24 invalid servers', async () => {
      expect(await listOwned()).toEqual({ accepted: [], rejected: [] })
      management = await openMcpServers(page)
      current = await openImportDialog(management)
      const message = await submitConfig(current.dialog, current.submit, invalidConfig)
      const lines = (await message.textContent())?.split('\n')
      expect(lines?.[0]).toBe(`${INVALID_JSON_TITLE}: `)
      expect(lines?.slice(1)).toEqual(aliases.map((alias) => `mcpServers.${alias}: ${INVALID_TYPE_MESSAGE}`))
      expect(await listOwned()).toEqual({ accepted: [], rejected: [] })
    })

    await test.step('2) Both actions stay inside the viewport and clickable below the dialog ceiling', async () => {
      await assertActionsReachable(current.dialog, current.submit)
      await screenshot('MP-190 actions visible below the long error list')
    })

    await test.step('3) The errors scroll inside a bounded area while the actions stay fixed', async () => {
      await assertErrorsScroll(page, current.dialog, current.submit, lastAlias)
      await screenshot('MP-190 last error reachable by scrolling')
    })

    await test.step('4) Cancel closes the dialog without importing, and a corrected config still submits', async () => {
      await current.dialog.getByRole('button', { name: CANCEL, exact: true }).click()
      await expect(current.dialog).toBeHidden()
      expect(await listOwned()).toEqual({ accepted: [], rejected: [] })

      current = await openImportDialog(management)
      await submitConfig(current.dialog, current.submit, invalidConfig)
      await current.dialog.locator('[contenteditable="true"]').fill(validConfig)
      await current.dialog.getByRole('button', { name: current.submit, exact: true }).click()
      await expect(current.dialog).toBeHidden()
      const trust = page.getByRole('dialog', { name: TRUST_TITLE, exact: true })
      await expect(trust).toBeVisible()
      await trust.getByRole('button', { name: CANCEL, exact: true }).click()
      await expect(trust).toBeHidden()
      const row = page.locator('[data-slot="mcp-server-row"]').filter({ hasText: acceptedName })
      await expect(row).toBeVisible()
      await expect(row.getByRole('switch')).not.toBeChecked()
      expect(await listOwned()).toEqual({
        accepted: [expect.objectContaining({ isActive: false, isTrusted: false })],
        rejected: []
      })
      await screenshot('MP-190 corrected import declined for trust')
    })

    await test.step('5) The assistant editor Import from JSON modal keeps the same bounds', async () => {
      const stamp = Date.now()
      const assistantName = app.resourceName(`long errors ${stamp}`)
      const topicName = app.resourceName(`long errors topic ${stamp}`)
      const seeded = await page.evaluate(
        async ({ assistantName, topicName }) => {
          const assistant = await window.api.dataApi.request({
            id: 'mp190-assistant',
            method: 'POST',
            path: '/assistants',
            body: { name: assistantName }
          })
          const topic =
            assistant.status === 201
              ? await window.api.dataApi.request({
                  id: 'mp190-topic',
                  method: 'POST',
                  path: '/topics',
                  body: { name: topicName, assistantId: (assistant.data as { id: string }).id }
                })
              : undefined
          return { assistant, topic }
        },
        { assistantName, topicName }
      )
      expect(seeded.assistant.status).toBe(201)
      assistantId = AssistantSchema.parse(seeded.assistant.data).id
      expect(seeded.topic?.status).toBe(201)
      TopicSchema.parse(seeded.topic?.data)

      await page.reload()
      await selectSidebarApp(page, 'Chat')
      const chat = page.locator('[data-ui~="chat.view"]:visible')
      const topics = await showConversationSidebar(chat)
      const group = topics.locator('[data-ui~="chat.group-header"]').filter({ hasText: assistantName }).first()
      // The topic list is virtualized: the group row only exists once scrolled into the window.
      await revealVirtualized(page, chat.locator('[data-virtual-scrolling]').first(), group)
      const editor = await openAssistantEditor(page, assistantName)
      await editor.getByRole('button', { name: /^MCP servers:/ }).click()
      const serversDialog = page.getByRole('dialog', { name: 'MCP servers', exact: true })
      await serversDialog.getByRole('button', { name: 'Add MCP server', exact: true }).click()
      await page.getByRole('menuitem', { name: 'Import from JSON', exact: true }).click()
      const modal = page.getByRole('dialog', { name: 'Import from JSON', exact: true })
      await expect(modal).toBeVisible()
      const message = await submitConfig(modal, CONFIRM, invalidConfig)
      expect((await message.textContent())?.split('\n')).toHaveLength(ENTRY_COUNT + 1)

      await assertActionsReachable(modal, CONFIRM)
      await assertErrorsScroll(page, modal, CONFIRM, lastAlias)
      await screenshot('MP-190 assistant editor import modal keeps its actions reachable')

      await modal.getByRole('button', { name: CANCEL, exact: true }).click()
      await expect(modal).toBeHidden()
      await serversDialog.getByRole('button', { name: 'Close', exact: true }).click()
      await expect(serversDialog).toBeHidden()
      await page.keyboard.press('Escape')
      await expect(editor).toBeHidden()
      expect(await listOwned()).toEqual({
        accepted: [expect.objectContaining({ isActive: false, isTrusted: false })],
        rejected: []
      })
    })
  } finally {
    await page.setViewportSize(originalViewport)
    await page.evaluate(
      async ({ names, assistantId }) => {
        const response = await window.api.dataApi.request({
          id: 'mp190-cleanup-list',
          method: 'GET',
          path: '/mcp-servers'
        })
        if (response.status === 200) {
          const items = (response.data as { items?: { id: string; name: string }[] }).items ?? []
          for (const { id } of items.filter(({ name }) => names.includes(name))) {
            await window.api.ipcApi.request('mcp.server.remove', { serverId: id })
          }
        }
        if (assistantId) {
          const removed = (await window.api.ipcApi.request('trash.assistant.delete_permanently', {
            assistantId,
            deleteTopics: true
          })) as IpcResult<{ deleted: boolean }>
          if (!removed.ok || !removed.data.deleted) throw new Error('MP-190 cleanup left its assistant in the trash')
        }
      },
      { names: [acceptedName, ...aliases], assistantId }
    )
  }
}
