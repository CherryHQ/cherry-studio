import { execFileSync } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { join } from 'node:path'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import { AssistantSchema } from '@shared/data/types/assistant'
import { createUniqueModelId } from '@shared/data/types/model'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import type { Platform } from '../../../../scripts/e2e/regression/types'
import { startMockChatServer } from '../../../helpers/http/mockChatServer'
import { sendChatMarker } from '../helpers/chat'
import { selectVisibleModel } from '../helpers/models'
import { selectSidebarApp } from '../helpers/navigation'
import type { RegressionApp } from '../RegressionApp'

const SAVE_TO_NOTES = 'Save to Notes'

type Point = { x: number; y: number }
type Rect = { top: number; bottom: number; left: number; right: number }

const MESSAGE_LIST_SCROLLER = '[data-message-virtual-list-scroller]'

interface SelectionPoints {
  from: Point
  to: Point
  text: string
}

interface ScopeGeometry {
  rect: Rect
  /** On-screen part of the nearest vertical scroll container; the viewport itself when nothing scrolls. */
  clip: Rect
  scrollTop: number | null
  /** A point inside the scroll container whose wheel input reaches the container instead of a nested one. */
  wheelPoint: Point | null
  /** Whether the element (or a descendant) is the top-most hit at its own center. */
  uncovered: boolean
}

const scopeGeometry = (scope: Locator): Promise<ScopeGeometry> =>
  scope.evaluate((element, scrollerSelector) => {
    const toRect = (domRect: DOMRect): Rect => ({
      top: domRect.top,
      bottom: domRect.bottom,
      left: domRect.left,
      right: domRect.right
    })
    const scrolls = (node: Element | null): boolean =>
      node instanceof HTMLElement &&
      node.scrollHeight > node.clientHeight + 1 &&
      /^(auto|scroll)$/.test(getComputedStyle(node).overflowY)
    const list = element.closest<HTMLElement>(scrollerSelector)
    const findScroller = (): HTMLElement | null => {
      if (list && scrolls(list)) return list
      let node = element.parentElement
      while (node) {
        if (scrolls(node)) return node
        node = node.parentElement
      }
      return null
    }
    const scroller = findScroller()
    const rect = toRect(element.getBoundingClientRect())
    const scrollerRect = scroller ? toRect(scroller.getBoundingClientRect()) : null
    const clip: Rect = scrollerRect
      ? {
          top: Math.max(scrollerRect.top, 0),
          bottom: Math.min(scrollerRect.bottom, window.innerHeight),
          left: Math.max(scrollerRect.left, 0),
          right: Math.min(scrollerRect.right, window.innerWidth)
        }
      : { top: 0, bottom: window.innerHeight, left: 0, right: window.innerWidth }
    const hit = document.elementsFromPoint((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2)
    const reachesScroller = (point: Point) => {
      const target = document.elementFromPoint(point.x, point.y)
      if (!target || !scroller?.contains(target)) return false
      for (let node: Element | null = target; node && node !== scroller; node = node.parentElement) {
        if (scrolls(node)) return false
      }
      return true
    }
    let wheelPoint: Point | null = null
    for (const x of [clip.left + 8, (clip.left + clip.right) / 2]) {
      for (const share of [0.5, 0.3, 0.7]) {
        const point = { x, y: clip.top + (clip.bottom - clip.top) * share }
        if (reachesScroller(point)) {
          wheelPoint = point
          break
        }
      }
      if (wheelPoint) break
    }
    return {
      rect,
      clip,
      scrollTop: scroller?.scrollTop ?? null,
      wheelPoint,
      uncovered: hit.some((node) => node === element || element.contains(node))
    }
  }, MESSAGE_LIST_SCROLLER)

const contains = (outer: Rect, inner: Rect) =>
  inner.top >= outer.top && inner.bottom <= outer.bottom && inner.left >= outer.left && inner.right <= outer.right

/** Waits until `scope` has stopped moving: wheel scrolling is animated and the virtualizer re-measures rows. */
async function settleScope(page: Page, scope: Locator): Promise<void> {
  let previous = await scopeGeometry(scope)
  let still = 0
  for (let attempt = 0; attempt < 25; attempt += 1) {
    await page.waitForTimeout(120)
    const current = await scopeGeometry(scope)
    still = current.rect.top === previous.rect.top && current.scrollTop === previous.scrollTop ? still + 1 : 0
    if (still >= 2) return
    previous = current
  }
  throw new Error('MP-149 target kept moving after the wheel input')
}

/**
 * Moves `scope` to the middle of the visible list with real wheel input before its text is measured.
 * The message list undoes a programmatic `scrollIntoView` while it follows the newest reply
 * (`chatVirtualizerRuntime` re-asserts the live edge on scrolls without preceding user input), so the
 * drag coordinates would otherwise describe whatever the list snapped back to.
 */
async function wheelScopeIntoView(page: Page, scope: Locator): Promise<void> {
  const onScreen = (geometry: ScopeGeometry) => contains(geometry.clip, geometry.rect)
  const covered = (geometry: ScopeGeometry) =>
    new Error(`MP-149 target is covered by another element: ${JSON.stringify(geometry)}`)
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const geometry = await scopeGeometry(scope)
    if (onScreen(geometry) && geometry.uncovered) return
    if (!geometry.wheelPoint || geometry.scrollTop === null) {
      // An on-screen scope under the scroll-to-bottom button can only be freed by scrolling it to the centre.
      throw onScreen(geometry)
        ? covered(geometry)
        : new Error(`MP-149 target is off-screen without a scroll container: ${JSON.stringify(geometry)}`)
    }
    await page.mouse.move(geometry.wheelPoint.x, geometry.wheelPoint.y)
    const center = (rect: Rect) => (rect.top + rect.bottom) / 2
    await page.mouse.wheel(0, center(geometry.rect) - center(geometry.clip))
    await settleScope(page, scope)
    const settled = await scopeGeometry(scope)
    if (onScreen(settled) && settled.uncovered) return
    if (settled.scrollTop === geometry.scrollTop) {
      // Nothing scrolled: the list is at its end or the scope already sits at the clip centre.
      throw onScreen(settled)
        ? covered(settled)
        : new Error(`MP-149 wheel input did not move the list: ${JSON.stringify(settled)}`)
    }
  }
  throw new Error('MP-149 target did not come into view')
}

/** Resolves drag endpoints that select `text.slice(start, end)` inside the first text node of `scope` holding it. */
async function selectionPoints(scope: Locator, text: string, start: number, end: number): Promise<SelectionPoints> {
  await wheelScopeIntoView(scope.page(), scope)
  return scope.evaluate(
    (root, { text, start, end }) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const data = node.textContent ?? ''
        const index = data.indexOf(text)
        if (index < 0) continue
        const range = document.createRange()
        range.setStart(node, index + start)
        range.setEnd(node, index + end)
        const rect = range.getBoundingClientRect()
        if (rect.width === 0 || rect.height === 0) continue
        const y = rect.top + rect.height / 2
        return {
          from: { x: rect.left + 0.5, y },
          to: { x: rect.right - 0.5, y },
          text: data.slice(index + start, index + end)
        }
      }
      throw new Error(`MP-149 could not find "${text}" inside the scope`)
    },
    { text, start, end }
  )
}

const selectedText = (page: Page) => page.evaluate(() => window.getSelection()?.toString() ?? '')

const selectionRect = (page: Page) =>
  page.evaluate(() => {
    const selection = window.getSelection()
    if (!selection?.rangeCount) return null
    const rect = selection.getRangeAt(0).getBoundingClientRect()
    return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right }
  })

const clipboardText = (page: Page) =>
  page.evaluate(async () => (await navigator.clipboard.readText()).replace(/\r\n/g, '\n'))

async function dragSelect(page: Page, scope: Locator, text: string, start = 0, end = text.length): Promise<string> {
  let last = ''
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const points = await selectionPoints(scope, text, start, end)
    await page.mouse.move(points.from.x, points.from.y)
    await page.mouse.down()
    await page.mouse.move(points.to.x, points.to.y, { steps: 12 })
    await page.mouse.up()
    const matched = await expect
      .poll(() => selectedText(page), { timeout: 3000 })
      .toBe(points.text)
      .then(
        () => true,
        () => false
      )
    if (matched) return points.text
    last = await selectedText(page)
  }
  throw new Error(`MP-149 drag selected ${JSON.stringify(last)} instead of ${JSON.stringify(text.slice(start, end))}`)
}

/**
 * Extends a one-character drag with Shift+ArrowRight. Chromium ignores Shift+Arrow on a bare caret in
 * non-editable text (`EnabledVisibleSelection` needs an editable caret or an existing range), so a click
 * alone cannot start a keyboard selection inside a reply.
 */
async function shiftSelect(
  page: Page,
  scope: Locator,
  text: string,
  collapse: () => Promise<void>,
  length = text.length
): Promise<string> {
  await collapse()
  await dragSelect(page, scope, text, 0, 1)
  await page.keyboard.down('Shift')
  try {
    // One verified character per press pins a failure to the key press that caused it.
    for (let index = 1; index < length; index += 1) {
      await page.keyboard.press('ArrowRight')
      await expect.poll(() => selectedText(page), { timeout: 3000 }).toBe(text.slice(0, index + 1))
    }
  } finally {
    await page.keyboard.up('Shift')
  }
  return text.slice(0, length)
}

/**
 * Finds a point inside the visible chat surface that is neither message, composer, list row nor control.
 * Chromium only moves the selection on a mousedown whose target can start one (`Node::CanStartSelection`):
 * clicks on `user-select: none` areas, which cover everything outside the list, leave it untouched.
 */
async function blankPoint(page: Page): Promise<Point | null> {
  return page.evaluate(() => {
    const visible = (element: Element) => element.getBoundingClientRect().width > 0
    const chat = [...document.querySelectorAll<HTMLElement>('[data-ui~="chat.view"]')].find(visible)
    const composer = [...document.querySelectorAll<HTMLElement>('[data-ui~="chat.composer"]')].find(visible)
    const list = [...document.querySelectorAll<HTMLElement>('[data-ui~="chat.message-list"]')].find(visible)
    if (!chat || !composer || !list) throw new Error('MP-149 chat surface is not rendered')
    const canStartSelection = (element: Element) => {
      for (let node: Element | null = element; node; node = node.parentElement) {
        if (node instanceof HTMLElement && node.isContentEditable) return true
        const userSelect = getComputedStyle(node).userSelect
        if (userSelect === 'none') return false
        if (userSelect === 'text' || userSelect === 'all') return true
      }
      return true
    }
    const blockers = [
      '[data-ui~="chat.message"]',
      '[data-ui~="chat.message.group"]',
      '[data-ui~="chat.composer"]',
      '[data-slot="popover-content"]',
      '[role="menu"]',
      '[role="dialog"]',
      'a',
      'button',
      'input',
      'textarea',
      'select',
      '[contenteditable="true"]',
      '[role="textbox"]'
    ].join(',')
    const accept = (x: number, y: number) => {
      const target = document.elementFromPoint(x, y)
      return target && chat.contains(target) && !target.closest(blockers) && canStartSelection(target) ? { x, y } : null
    }
    const composerRect = composer.getBoundingClientRect()
    for (const share of [0.5, 0.25, 0.75]) {
      const point = accept(composerRect.left + composerRect.width * share, composerRect.top - 3)
      if (point) return point
    }
    const rect = list.getBoundingClientRect()
    for (let row = 24; row >= 0; row -= 1) {
      for (let column = 0; column <= 24; column += 1) {
        const point = accept(rect.left + (rect.width * column) / 24, rect.top + (rect.height * row) / 24)
        if (point) return point
      }
    }
    return null
  })
}

/**
 * Makes note creation fail inside `directory` while it still passes the product's writability check
 * (`access(W_OK)`): Windows ACLs are not consulted by that check, and the macOS immutable flag leaves
 * the mode bits untouched.
 */
function denyDirectoryWrites(platform: Platform, directory: string): () => Promise<void> {
  if (platform === 'windows') {
    const account = userInfo().username
    execFileSync('icacls', [directory, '/deny', `${account}:(OI)(CI)(WD)`], { stdio: 'pipe' })
    return async () => {
      execFileSync('icacls', [directory, '/remove:d', account], { stdio: 'pipe' })
    }
  }
  execFileSync('chflags', ['uchg', directory], { stdio: 'pipe' })
  return async () => {
    execFileSync('chflags', ['nouchg', directory], { stdio: 'pipe' })
  }
}

export async function textSelectionToolbar(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const attachScreenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const preferences = await page.evaluate(async () => ({
    namingEnabled: await window.api.preference.get('topic.naming.enabled'),
    menuMode: await window.api.preference.get('menu.presentation_mode'),
    notesPath: await window.api.preference.get('feature.notes.path'),
    groupStyle: await window.api.preference.get('chat.message.multi_model.style'),
    gridTrigger: await window.api.preference.get('chat.message.multi_model.grid_popover_trigger')
  }))
  const server = await startMockChatServer()
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Loopback mock chat replies; real Electron text selection, clipboard, composer, SQLite and notes files. Does not validate external model quality.'
  })
  const providerId = `regression-mp149-${Date.now()}`
  const peerModelId = `${server.modelId}-peer`
  const topicName = app.resourceName('MP149 selection toolbar')
  const assistantName = app.resourceName('MP149 selection toolbar assistant')
  const notesDirectory = await mkdtemp(join(app.paths.evidence, 'mp149-notes-'))
  let assistantId: string | undefined
  let restoreWrites: (() => Promise<void>) | undefined

  try {
    await page.evaluate(
      ({ notesDirectory }) =>
        window.api.preference.setMultiple({
          'topic.naming.enabled': false,
          'menu.presentation_mode': 'cherry',
          'feature.notes.path': notesDirectory,
          'chat.message.multi_model.style': 'grid',
          'chat.message.multi_model.grid_popover_trigger': 'click'
        }),
      { notesDirectory }
    )
    const provider = await page.evaluate(
      ({ providerId, baseUrl }) =>
        window.api.dataApi.request({
          id: `${providerId}-create`,
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'MP149 selection toolbar mock',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mock-key', key: 'mock-api-key', isEnabled: true }]
          }
        }),
      { providerId, baseUrl: server.baseUrl }
    )
    expect(provider.status).toBe(201)
    const enabled = await page.evaluate(
      (providerId) =>
        window.api.dataApi.request({
          id: `${providerId}-enable`,
          method: 'PATCH',
          path: `/providers/${providerId}`,
          body: { isEnabled: true }
        }),
      providerId
    )
    expect(enabled.status).toBe(200)
    const models = await page.evaluate(
      ({ providerId, modelId, peerModelId }) =>
        window.api.dataApi.request({
          id: `${providerId}-models`,
          method: 'POST',
          path: '/models',
          body: [modelId, peerModelId].map((id) => ({
            providerId,
            modelId: id,
            endpointTypes: ['openai-chat-completions']
          }))
        }),
      { providerId, modelId: server.modelId, peerModelId }
    )
    expect(models.status).toBe(201)
    const assistant = await page.evaluate(
      ({ name, modelId }) =>
        window.api.dataApi.request({
          id: 'mp149-assistant',
          method: 'POST',
          path: '/assistants',
          body: { name, modelId }
        }),
      { name: assistantName, modelId: createUniqueModelId(providerId, server.modelId) }
    )
    expect(assistant.status).toBe(201)
    assistantId = AssistantSchema.parse(assistant.data).id
    const topic = await page.evaluate(
      ({ name, assistantId }) =>
        window.api.dataApi.request({
          id: 'mp149-topic',
          method: 'POST',
          path: '/topics',
          body: { name, assistantId }
        }),
      { name: topicName, assistantId }
    )
    expect(topic.status).toBe(201)

    await page.reload()
    await selectSidebarApp(page, 'Chat')
    const chat = page.locator('[data-ui~="chat.view"]:visible')
    await expect(chat).toBeVisible({ timeout: 30_000 })
    const assistantRow = chat.locator('[data-ui~="chat.group-header"]').filter({ hasText: assistantName }).first()
    await expect(assistantRow).toBeVisible({ timeout: 30_000 })
    await assistantRow.hover()
    const expandButton = assistantRow.getByRole('button', { name: 'Expand', exact: true })
    if (await expandButton.isVisible().catch(() => false)) await expandButton.click()
    const topicRow = chat.getByTestId('topic-list-row').filter({ hasText: topicName })
    await expect(topicRow).toBeVisible({ timeout: 30_000 })
    await topicRow.click()
    await expect(topicRow).toHaveAttribute('data-selected', 'true')
    const modelsTrigger = page.getByRole('button', { name: 'Selected models', exact: true })
    await expect(modelsTrigger).toContainText(server.modelId)
    const messages = chat.locator('[data-ui~="chat.message"][data-message-id]:visible')
    const messageList = chat.locator('[data-message-virtual-list-scroller]:visible')
    const composer = chat.locator('[data-ui~="chat.composer"] [contenteditable="true"]').first()
    const composerQuotes = chat.locator('[data-ui~="chat.composer"] [data-composer-token-kind="quote"]')
    const clearComposer = async () => {
      await composer.click()
      await page.keyboard.press('ControlOrMeta+A')
      await page.keyboard.press('Backspace')
      await expect(composer).toHaveText('')
      await expect(composerQuotes).toHaveCount(0)
    }
    const reply = async (prompt: string, answer: string, marker: string) => {
      const [id] = await Promise.all([
        sendChatMarker(page, prompt, marker),
        (async () => {
          const request = await server.nextRequest()
          expect(request.body.messages).toContainEqual(expect.objectContaining({ role: 'user', content: prompt }))
          request.complete(answer)
        })()
      ])
      return id
    }
    const firstAnswer = 'MP149 first reply.\n\nThe orchard gate code is 4711.\n\nClosing paragraph of the first answer.'
    const filler = (index: number) => `MP149 filler paragraph ${index} keeps the conversation scrolling.`
    const secondAnswer = [
      'MP149 second reply.',
      'Selection toolbar paragraphs stay readable',
      ...Array.from({ length: 24 }, (_, index) => filler(index + 1))
    ].join('\n\n')
    const firstReplyId = await reply('Describe the orchard gate.', firstAnswer, 'MP149 first reply.')
    const secondReplyId = await reply('Describe the selection toolbar.', secondAnswer, 'MP149 second reply.')
    await expect(messages).toHaveCount(4)
    const firstReply = chat.locator(`[data-ui~="chat.message"][data-message-id="${firstReplyId}"]`)
    const secondReply = chat.locator(`[data-ui~="chat.message"][data-message-id="${secondReplyId}"]`)
    await expect(composer).toHaveText('')

    const toolbarContents = page
      .locator('[data-slot="popover-content"]')
      .filter({ has: page.getByRole('button', { name: SAVE_TO_NOTES, exact: true }) })
    const toolbar = toolbarContents.last()
    const settle = () =>
      page.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      )
    const expectToolbarClosed = async () => {
      await settle()
      await page.waitForTimeout(400)
      await expect(toolbarContents).toHaveCount(0)
    }
    const collapseSelection = async () => {
      const point = await blankPoint(page)
      if (!point) throw new Error('MP-149 found no selectable blank area in the chat view')
      await page.mouse.click(point.x, point.y)
      const collapsed = await expect
        .poll(() => selectedText(page), { timeout: 5000 })
        .toBe('')
        .then(
          () => true,
          () => false
        )
      if (!collapsed) {
        const target = await page.evaluate(
          ({ x, y }) => document.elementFromPoint(x, y)?.outerHTML.slice(0, 160) ?? 'nothing',
          point
        )
        throw new Error(
          `MP-149 clicking the blank point ${JSON.stringify(point)} on ${target} left ${JSON.stringify(await selectedText(page))} selected`
        )
      }
    }
    // Clicking blank space would close the expanded reply; clearing the ranges keeps it open.
    const clearSelection = () => page.evaluate(() => window.getSelection()?.removeAllRanges())
    const expectToolbarActions = async () => {
      await expect(toolbar).toBeVisible()
      await expect(toolbar.getByRole('button', { name: 'Copy', exact: true })).toBeVisible()
      await expect(toolbar.getByRole('button', { name: 'Quote', exact: true })).toBeVisible()
      await expect(toolbar.getByRole('button', { name: SAVE_TO_NOTES, exact: true })).toBeVisible()
    }
    // A mousedown inside an existing selection would drag the text instead of selecting it again.
    const openToolbarByDrag = async (scope: Locator, text: string, range: [number, number] = [0, text.length]) => {
      await collapseSelection()
      const selected = await dragSelect(page, scope, text, ...range)
      await expectToolbarActions()
      return selected
    }
    const within = (text: string, part: string): [number, number] => {
      const start = text.indexOf(part)
      expect(start).toBeGreaterThanOrEqual(0)
      return [start, start + part.length]
    }

    // 1. Mouse selection in a model reply opens Copy / Quote above the selection.
    const orchardText = 'The orchard gate code is 4711.'
    const orchardParagraph = firstReply.getByText(orchardText, { exact: true })
    const copyPhrase = 'orchard gate code is 4711'
    const copied = await openToolbarByDrag(orchardParagraph, orchardText, within(orchardText, copyPhrase))
    expect(copied).toBe(copyPhrase)
    const anchor = await selectionRect(page)
    const toolbarBox = await toolbar.boundingBox()
    if (!anchor || !toolbarBox) throw new Error('MP-149 selection or toolbar is not laid out')
    const gapAbove = anchor.top - toolbarBox.y - toolbarBox.height
    const gap = gapAbove >= 0 ? gapAbove : toolbarBox.y - anchor.bottom
    expect(gap, 'the toolbar must sit directly above or below the selection').toBeGreaterThanOrEqual(0)
    expect(gap, 'the toolbar must sit directly above or below the selection').toBeLessThanOrEqual(32)
    expect(toolbarBox.x + toolbarBox.width, 'the toolbar must overlap the selection horizontally').toBeGreaterThan(
      anchor.left
    )
    expect(toolbarBox.x).toBeLessThan(anchor.right)
    await attachScreenshot('MP-149 toolbar anchored to the dragged selection')

    // 2. Copy reports success and the clipboard matches the selection when pasted.
    await toolbar.getByRole('button', { name: 'Copy', exact: true }).click()
    const copiedToast = page.getByRole('status').filter({ hasText: 'Copied!' })
    await expect(copiedToast).toBeVisible()
    await expectToolbarClosed()
    await expect.poll(() => clipboardText(page)).toBe(copyPhrase)
    await attachScreenshot('MP-149 copy feedback')
    await copiedToast.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(copiedToast).toBeHidden()
    await composer.click()
    await page.keyboard.press('ControlOrMeta+V')
    await expect(composer).toHaveText(copyPhrase)
    await attachScreenshot('MP-149 copied passage pasted into the composer')
    await clearComposer()

    // 3. Quote puts the selection into the composer and the sent message links back to its source.
    const closingParagraph = firstReply.getByText('Closing paragraph of the first answer.', { exact: true })
    const quoted = await openToolbarByDrag(closingParagraph, 'Closing paragraph of the first answer.')
    await toolbar.getByRole('button', { name: 'Quote', exact: true }).click()
    await expectToolbarClosed()
    await expect(composerQuotes).toHaveCount(1)
    await expect(composerQuotes).toHaveAttribute('role', 'link')
    await expect(composerQuotes).toHaveAccessibleName('Locate original message')
    await composerQuotes.hover()
    await expect(page.getByRole('tooltip').filter({ hasText: quoted })).toBeVisible()
    await attachScreenshot('MP-149 quoted passage in the composer')
    await composer.focus()
    await composer.press('ControlOrMeta+End')
    const followUpPrompt = 'Please compare the quoted passage.'
    const quotedAnswer = 'MP149 reply to the quoted passage.'
    await page.keyboard.type(followUpPrompt)
    await expect(composer).toContainText(followUpPrompt)
    await expect(composerQuotes).toHaveCount(1)
    await Promise.all([
      page.getByRole('button', { name: 'Send', exact: true }).click(),
      (async () => {
        const request = await server.nextRequest()
        const sent = request.body.messages
          .filter((message) => (message as { role: string }).role === 'user')
          .map((message) => String((message as { content: unknown }).content))
        expect(sent[sent.length - 1]).toContain(followUpPrompt)
        expect(sent[sent.length - 1]).toContain(quoted)
        request.complete(quotedAnswer)
      })()
    ])
    await expect(messages).toHaveCount(6)
    await expect(chat.getByText(quotedAnswer, { exact: true })).toBeVisible()
    const quotedUserMessage = messages.filter({ hasText: followUpPrompt })
    await expect(quotedUserMessage).toHaveCount(1)
    const sentQuote = quotedUserMessage.locator('[data-composer-token-kind="quote"]')
    await expect(sentQuote).toHaveCount(1)
    await expect(sentQuote).toHaveAttribute('role', 'link')
    await expect(sentQuote).toHaveAccessibleName('Locate original message')
    const visibleShare = () =>
      page.evaluate((id) => {
        const source = document.querySelector(`[data-ui~="chat.message"][data-message-id="${id}"]`)
        const list = source?.closest('[data-message-virtual-list-scroller]')
        if (!source || !list) return 0
        const a = source.getBoundingClientRect()
        const b = list.getBoundingClientRect()
        return Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)) / a.height
      }, firstReplyId)
    await sentQuote.click()
    await expect
      .poll(visibleShare, { message: 'the quote source must be scrolled back into view' })
      .toBeGreaterThan(0.6)
    await attachScreenshot('MP-149 quote source located from the sent message')

    // 4. Selections inside the composer never open the toolbar.
    await composer.fill('Draft text in composer')
    await dragSelect(page, composer, 'Draft text in composer', 0, 5)
    await expectToolbarClosed()
    expect(await shiftSelect(page, composer, 'Draft text in composer', collapseSelection, 5)).toBe('Draft')
    await expectToolbarClosed()
    await collapseSelection()
    const editorBox = await composer.boundingBox()
    if (!editorBox) throw new Error('MP-149 composer is not laid out')
    const crossing = await selectionPoints(closingParagraph, 'Closing paragraph of the first answer.', 0, 7)
    await page.mouse.move(crossing.from.x, crossing.from.y)
    await page.mouse.down()
    await page.mouse.move(editorBox.x + editorBox.width / 2, editorBox.y + editorBox.height / 2, { steps: 15 })
    await page.mouse.up()
    expect(await selectedText(page)).toContain('Closing')
    await expectToolbarClosed()
    await clearComposer()

    // 5. Escape, a click on blank space, scrolling and window blur all dismiss the toolbar.
    const fillerParagraph = (index: number) => secondReply.getByText(filler(index), { exact: true })
    await openToolbarByDrag(fillerParagraph(3), filler(3), within(filler(3), 'filler paragraph 3'))
    await page.keyboard.press('Escape')
    await expectToolbarClosed()
    await openToolbarByDrag(fillerParagraph(5), filler(5), within(filler(5), 'filler paragraph 5'))
    await collapseSelection()
    await expectToolbarClosed()
    await openToolbarByDrag(fillerParagraph(7), filler(7), within(filler(7), 'filler paragraph 7'))
    const scrollTop = () => messageList.evaluate((element) => element.scrollTop)
    const beforeScroll = await scrollTop()
    const maxScroll = await messageList.evaluate((element) => element.scrollHeight - element.clientHeight)
    const listBox = await messageList.boundingBox()
    const currentSelection = await selectionRect(page)
    if (!listBox || !currentSelection) throw new Error('MP-149 message list or selection is not laid out')
    // Wheel over the list but away from the selection so the pointer never rests on the toolbar.
    const selectionCenter = (currentSelection.top + currentSelection.bottom) / 2
    const wheelY =
      Math.abs(listBox.y + 24 - selectionCenter) > Math.abs(listBox.y + listBox.height - 24 - selectionCenter)
        ? 24
        : listBox.height - 24
    await messageList.hover({ position: { x: listBox.width / 2, y: wheelY } })
    await page.mouse.wheel(0, beforeScroll + 200 <= maxScroll ? 200 : -200)
    await expect.poll(scrollTop).not.toBe(beforeScroll)
    await expectToolbarClosed()
    await openToolbarByDrag(fillerParagraph(9), filler(9), within(filler(9), 'filler paragraph 9'))
    await page.evaluate(() => window.dispatchEvent(new Event('blur')))
    await expectToolbarClosed()
    testInfo.annotations.push({
      type: 'uncovered',
      description:
        'Switching to another OS window is not exercised on hosted runners; the blur dismissal was verified through the window blur event the product handles.'
    })

    // 6. Keyboard selection shows the toolbar too and the context menu Copy / Quote keep working.
    const secondParagraph = secondReply.getByText('MP149 second reply.', { exact: true })
    const keyboardSelection = await shiftSelect(page, secondParagraph, 'MP149 second reply.', collapseSelection)
    await expect(toolbar).toBeVisible()
    await expect(toolbar.getByRole('button', { name: SAVE_TO_NOTES, exact: true })).toBeVisible()
    await attachScreenshot('MP-149 toolbar after Shift+Arrow selection')
    await secondParagraph.click({ button: 'right' })
    await expectToolbarClosed()
    await page.getByRole('menuitem', { name: 'Copy', exact: true }).click()
    await expect(page.getByRole('menuitem', { name: 'Copy', exact: true })).toBeHidden()
    await expect.poll(() => clipboardText(page)).toBe(keyboardSelection)
    const menuCopiedToast = page.getByRole('status').filter({ hasText: 'Copied!' })
    await menuCopiedToast.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(menuCopiedToast).toBeHidden()
    await shiftSelect(page, secondParagraph, 'MP149 second reply.', collapseSelection)
    await expect(toolbar).toBeVisible()
    await secondParagraph.click({ button: 'right' })
    await expectToolbarClosed()
    await expect(page.getByRole('menuitem', { name: SAVE_TO_NOTES, exact: true })).toBeVisible()
    await page.getByRole('menuitem', { name: 'Quote', exact: true }).click()
    await expect(composerQuotes).toHaveCount(1)
    await expect(composerQuotes).toHaveAttribute('role', 'link')
    await attachScreenshot('MP-149 context-menu quote in the composer')
    await clearComposer()

    // Grid replies (multi-model) follow the same contract inside the expanded reply popover.
    const firstGridReply = 'MP149 grid reply from the first model.'
    const peerGridReply = 'MP149 grid reply from the peer model.'
    await modelsTrigger.click()
    const multiSelectSwitch = page.locator('[data-testid="model-selector-multi-select-switch"]:visible')
    await expect(multiSelectSwitch).toBeVisible()
    await multiSelectSwitch.click()
    await expect(multiSelectSwitch).toHaveAttribute('aria-pressed', 'true')
    await selectVisibleModel(page, peerModelId, providerId)
    await page.keyboard.press('Escape')
    await expect(page.locator('[data-testid="model-selector-content"]:visible')).toHaveCount(0)
    await expect(page.getByTestId('selected-models-trigger-icons')).toBeVisible()
    const countBeforeGrid = await messages.count()
    await composer.fill('Answer with your own view.')
    const pendingRequests = Promise.all([server.nextRequest(), server.nextRequest()])
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    const [firstRequest, peerRequest] = await pendingRequests
    const replies: Record<string, string> = { [server.modelId]: firstGridReply, [peerModelId]: peerGridReply }
    expect(new Set([firstRequest.body.model, peerRequest.body.model])).toEqual(new Set([server.modelId, peerModelId]))
    firstRequest.complete(replies[firstRequest.body.model]!)
    peerRequest.complete(replies[peerRequest.body.model]!)
    await expect(messages).toHaveCount(countBeforeGrid + 3)
    const gridCards = chat.locator('[data-ui~="chat.message"].grid:visible')
    await expect(gridCards).toHaveCount(2)
    await gridCards.filter({ hasText: firstGridReply }).click()
    const expandedReply = page
      .locator('[data-slot="popover-content"]')
      .filter({ has: page.locator('[data-ui~="chat.message"].in-popover') })
    await expect(expandedReply).toBeVisible()
    const expandedParagraph = expandedReply.getByText(firstGridReply, { exact: true })
    await clearSelection()
    await dragSelect(page, expandedParagraph, firstGridReply, ...within(firstGridReply, 'grid reply from the first'))
    await expectToolbarActions()
    await attachScreenshot('MP-149 toolbar inside the expanded grid reply')
    await toolbar.getByRole('button', { name: 'Copy', exact: true }).click()
    await expectToolbarClosed()
    await expect.poll(() => clipboardText(page)).toBe('grid reply from the first')
    // Interacting with the toast would count as an outside click for the popover; let it expire.
    await expect(page.getByRole('status').filter({ hasText: 'Copied!' })).toBeHidden({ timeout: 10_000 })
    await expect(expandedReply).toBeVisible()
    await shiftSelect(page, expandedParagraph, firstGridReply, clearSelection, 'grid reply'.length)
    await expect(toolbar).toBeVisible()
    await toolbar.getByRole('button', { name: 'Quote', exact: true }).click()
    await expectToolbarClosed()
    await expect(composerQuotes).toHaveCount(1)
    await expect(composerQuotes).toHaveAttribute('role', 'link')
    // The grid card is the popover trigger: clicking it again collapses the expanded reply.
    await gridCards.filter({ hasText: firstGridReply }).click()
    await expect(expandedReply).toHaveCount(0)
    await clearComposer()

    // 7. Save to Notes: failure keeps the conversation, success offers the saved note.
    const noteSelection = 'Selection toolbar paragraphs stay readable'
    const notesParagraph = secondReply.getByText(noteSelection, { exact: true })
    restoreWrites = denyDirectoryWrites(app.record.platform, notesDirectory)
    const probe = join(notesDirectory, 'mp149-write-probe')
    const writesDenied = await writeFile(probe, 'probe').then(
      () => false,
      () => true
    )
    if (!writesDenied) {
      await rm(probe, { force: true })
      await restoreWrites()
      testInfo.annotations.push({
        type: 'uncovered',
        description: `The notes directory could not be made read-only for the Electron process, so the write-failure toast was not exercised (${notesDirectory}).`
      })
    } else {
      await openToolbarByDrag(notesParagraph, noteSelection)
      await toolbar.getByRole('button', { name: SAVE_TO_NOTES, exact: true }).click()
      const failureToast = page.getByRole('alert').filter({ hasText: 'Failed to export notes' })
      await expect(failureToast).toBeVisible()
      await expectToolbarClosed()
      await expect(page.getByRole('button', { name: 'Open note', exact: true })).toHaveCount(0)
      await expect(await readdir(notesDirectory)).toEqual([])
      await expect(chat).toBeVisible()
      await attachScreenshot('MP-149 save to notes failure without an open action')
      await failureToast.getByRole('button', { name: 'Close', exact: true }).click()
      await expect(failureToast).toBeHidden()
      await restoreWrites()
    }
    await openToolbarByDrag(notesParagraph, noteSelection)
    await toolbar.getByRole('button', { name: SAVE_TO_NOTES, exact: true }).click()
    const successToast = page.getByRole('status').filter({ hasText: 'Successfully exported to notes' })
    await expect(successToast).toBeVisible()
    const openNote = successToast.getByRole('button', { name: 'Open note', exact: true })
    await expect(openNote).toBeVisible()
    const noteFile = join(notesDirectory, `${noteSelection}.md`)
    await expect.poll(() => readFile(noteFile, 'utf8').catch(() => null)).toBe(noteSelection)
    // Hovering the toast pauses its timer; the conversation must stay untouched until the action is used.
    await successToast.hover()
    await page.waitForTimeout(1200)
    await expect(chat).toBeVisible()
    await expect(composer).toBeEditable()
    await expect(topicRow).toHaveAttribute('data-selected', 'true')
    await expect(messages).toHaveCount(countBeforeGrid + 3)
    await attachScreenshot('MP-149 save to notes success toast with the open action')
    await openNote.click()
    await expect(successToast).toBeHidden()
    const notesView = page.locator('[data-ui~="notes.view"]:visible')
    await expect(notesView).toBeVisible()
    const noteEditor = notesView.locator('[data-ui~="notes.editor"][data-file-edit]')
    await expect(noteEditor).toHaveAttribute('data-note-id', noteFile.replaceAll('\\', '/'))
    await expect(noteEditor).toContainText(noteSelection)
    await attachScreenshot('MP-149 saved note opened from the toast action')
    await selectSidebarApp(page, 'Chat')
    await expect(chat).toBeVisible()
    await expect(topicRow).toHaveAttribute('data-selected', 'true')
    await expect(messages).toHaveCount(countBeforeGrid + 3)
  } finally {
    await server.close()
    await restoreWrites?.().catch(() => undefined)
    await page.evaluate(
      async ({ assistantId, providerId, preferences }) => {
        await window.api.preference.setMultiple({
          'topic.naming.enabled': preferences.namingEnabled,
          'menu.presentation_mode': preferences.menuMode,
          'feature.notes.path': preferences.notesPath,
          'chat.message.multi_model.style': preferences.groupStyle,
          'chat.message.multi_model.grid_popover_trigger': preferences.gridTrigger
        })
        if (assistantId) {
          const permanentlyDeletedAssistant = (await window.api.ipcApi.request('trash.assistant.delete_permanently', {
            assistantId,
            deleteTopics: true
          })) as IpcResult<{ deleted: boolean }>
          if (!permanentlyDeletedAssistant.ok || !permanentlyDeletedAssistant.data.deleted)
            throw new Error('cleanup left the case assistant in the trash')
        }
        await window.api.dataApi.request({
          id: `${providerId}-delete`,
          method: 'DELETE',
          path: `/providers/${providerId}`
        })
      },
      { assistantId, providerId, preferences }
    )
    await rm(notesDirectory, { recursive: true, force: true }).catch(() => undefined)
  }
}
