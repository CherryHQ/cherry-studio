import { readFile, writeFile } from 'node:fs/promises'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'
import type { WebviewTag } from 'electron'

import { AssistantSchema } from '@shared/data/types/assistant'
import { MessageSchema } from '@shared/data/types/message'
import { createUniqueModelId } from '@shared/data/types/model'
import { TopicSchema } from '@shared/data/types/topic'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { evaluateCdpExpression } from '../../../../scripts/e2e/regression/cdpClient'
import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { MAIN_INSPECTOR_PORT } from '../../../../scripts/e2e/regression/process'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { startMockChatServer } from '../../../helpers/http/mockChatServer'
import { test } from '../fixture'
import { sendChatMarker } from '../helpers/chat'
import { selectSidebarApp } from '../helpers/navigation'
import { revealVirtualized } from '../helpers/virtualList'
import type { RegressionApp } from '../RegressionApp'

interface ConsoleEntry {
  level: number
  message: string
  line: number
  sourceId: string
}

interface ConsoleRecord {
  observed: number
  entries: ConsoleEntry[]
  disconnect: () => void
}

interface GuestState {
  readyState: string
  contentType: string
  ready: string | null
  error: string | null
  heading: string | null
  buttonText: string | null
  clicks: string | null
  buttonRect: { x: number; y: number; width: number; height: number } | null
  bodyText: string
}

const TITLE = 'MP-41 counter page'
const UNDEFINED_FUNCTION = 'mp41UndefinedFunction'
/**
 * The uncaught error runs after the click handler is wired, so the page stays usable:
 * the error must reach the console without taking the artifact or the application down.
 */
const ARTIFACT_HTML = [
  '<!doctype html>',
  '<html>',
  '  <head>',
  '    <meta charset="utf-8">',
  `    <title>${TITLE}</title>`,
  '  </head>',
  '  <body style="margin: 12px; font-family: sans-serif">',
  `    <h1 id="mp41-heading">${TITLE}</h1>`,
  '    <button id="mp41-counter" type="button" style="padding: 8px 16px; font-size: 16px">Clicked 0 times</button>',
  '    <p id="mp41-note">Click the button to count.</p>',
  '    <script>',
  "      window.addEventListener('error', (event) => { document.body.dataset.mp41Error = event.message })",
  "      const button = document.getElementById('mp41-counter')",
  '      let clicks = 0',
  "      button.addEventListener('click', () => {",
  '        clicks += 1',
  "        button.textContent = clicks === 1 ? 'Clicked 1 time' : 'Clicked ' + clicks + ' times'",
  '        button.dataset.mp41Clicks = String(clicks)',
  '      })',
  "      document.body.dataset.mp41Ready = 'true'",
  `      ${UNDEFINED_FUNCTION}()`,
  '    </script>',
  '  </body>',
  '</html>'
].join('\n')
const PROMPT = 'Output one complete HTML page with a button that counts its clicks, in a single html code block.'
const GUEST_STATE_SCRIPT = `(() => {
  const button = document.getElementById('mp41-counter')
  const heading = document.getElementById('mp41-heading')
  return {
    readyState: document.readyState,
    contentType: document.contentType,
    ready: document.body ? document.body.dataset.mp41Ready : null,
    error: document.body ? document.body.dataset.mp41Error : null,
    heading: heading ? heading.textContent : null,
    buttonText: button ? button.textContent : null,
    clicks: button ? (button.dataset.mp41Clicks ?? '0') : null,
    buttonRect: button ? button.getBoundingClientRect().toJSON() : null,
    bodyText: document.body ? document.body.innerText : ''
  }
})()`

/**
 * MP-41: a model-generated HTML artifact previews as a rendered page with a working button, hands the
 * same document to the operating system through the external-browser action, keeps its content across
 * code/preview switching, and confines its script errors to the artifact console.
 * Only the model boundary is mocked; the artifact gate, webview, shell dispatch, popup and the stored
 * message are the real application.
 */
export async function htmlArtifactPreview(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  const attachScreenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const preferences = await page.evaluate(async () => ({
    namingEnabled: await window.api.preference.get('topic.naming.enabled'),
    menuMode: await window.api.preference.get('menu.presentation_mode'),
    fancyBlock: await window.api.preference.get('chat.code.fancy_block')
  }))
  const server = await startMockChatServer()
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Loopback mock chat replies; real Electron UI, IPC and persisted data. Does not validate external model quality.'
  })
  testInfo.annotations.push({
    type: 'uncovered',
    description:
      'The system browser window is not inspected on CI: `shell.openPath` is captured at the main-process ' +
      'dispatch boundary, so the host default browser rendering the exported file is not exercised. Script ' +
      'errors are observed through the artifact webview `console-message` stream instead of a DevTools window.'
  })
  // Observe the OS dispatch boundary only; the temp-file write and the IPC route stay real.
  const inspectorArg = app.record.args.find((arg) => /^--inspect(?:-brk)?=/.test(arg))
  const inspectorPort = inspectorArg?.split('=').at(-1)?.split(':').at(-1) ?? String(MAIN_INSPECTOR_PORT)
  const targets = (await (await fetch(`http://127.0.0.1:${inspectorPort}/json/list`)).json()) as Array<{
    type: string
    webSocketDebuggerUrl: string
  }>
  const inspectorUrl = targets.find((target) => target.type === 'node')?.webSocketDebuggerUrl
  if (!inspectorUrl) throw new Error('Owned main-process inspector is unavailable for shell dispatch capture')
  const openPathCalls = () => evaluateCdpExpression<string[]>(inspectorUrl, 'globalThis.__mp41?.openPath ?? []')
  const patchOpenPath = () =>
    evaluateCdpExpression(
      inspectorUrl,
      `(() => {
        const { shell } = process.mainModule.require('electron')
        const record = (globalThis.__mp41 = { openPath: [], original: shell.openPath })
        shell.openPath = async (target) => { record.openPath.push(target); return '' }
      })()`
    )
  const restoreOpenPath = () =>
    evaluateCdpExpression(
      inspectorUrl,
      `(() => {
        const record = globalThis.__mp41
        if (!record) return
        const { shell } = process.mainModule.require('electron')
        shell.openPath = record.original
        delete globalThis.__mp41
      })()`
    )
  const providerId = `regression-mp41-${Date.now()}`
  const topicName = app.resourceName('HTML artifact preview')
  const assistantName = app.resourceName('HTML artifact preview assistant')
  let assistantId: string | undefined
  let messageId: string | undefined
  let shellPatched = false

  try {
    await page.evaluate(() =>
      window.api.preference.setMultiple({
        'topic.naming.enabled': false,
        'menu.presentation_mode': 'cherry',
        'chat.code.fancy_block': true
      })
    )
    const provider = await page.evaluate(
      ({ providerId, baseUrl }) =>
        window.api.dataApi.request({
          id: `${providerId}-create`,
          method: 'POST',
          path: '/providers',
          body: {
            providerId,
            name: 'HTML artifact preview mock',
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
      ({ providerId, modelId }) =>
        window.api.dataApi.request({
          id: `${providerId}-model`,
          method: 'POST',
          path: '/models',
          body: [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }]
        }),
      { providerId, modelId: server.modelId }
    )
    expect(models.status).toBe(201)
    const assistant = await page.evaluate(
      ({ name, modelId }) =>
        window.api.dataApi.request({
          id: 'mp41-assistant',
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
          id: 'mp41-topic',
          method: 'POST',
          path: '/topics',
          body: { name, assistantId }
        }),
      { name: topicName, assistantId }
    )
    expect(topic.status).toBe(201)
    TopicSchema.parse(topic.data)

    await page.reload()
    await selectSidebarApp(page, 'Chat')
    const chat = page.locator('[data-ui~="chat.view"]:visible')
    const topics = chat.locator('[data-ui~="chat.topic-list"]:visible')
    if (!(await topics.isVisible())) await chat.getByRole('button', { name: 'Show Sidebar', exact: true }).click()
    await expect(topics).toBeVisible()
    const assistantRow = chat.locator('[data-ui~="chat.group-header"]').filter({ hasText: assistantName }).first()
    await revealVirtualized(page, chat.locator('[data-virtual-scrolling]').first(), assistantRow)
    await expect(assistantRow).toBeVisible({ timeout: 30_000 })
    await assistantRow.hover()
    const expandButton = assistantRow.getByRole('button', { name: 'Expand', exact: true })
    if (await expandButton.isVisible().catch(() => false)) await expandButton.click()
    const topicRow = chat.getByTestId('topic-list-row').filter({ hasText: topicName })
    await expect(topicRow).toBeVisible({ timeout: 30_000 })
    await topicRow.click()
    await expect(page.getByRole('button', { name: 'Selected models', exact: true })).toContainText(server.modelId)

    await test.step('1) The model returns an HTML page with a button', async () => {
      const reply = ['```html', ARTIFACT_HTML, '```'].join('\n')
      // Mock only the provider response; the artifact pipeline renders the real application.
      const [generatedMessageId] = await Promise.all([
        sendChatMarker(page, PROMPT, TITLE, false),
        (async () => {
          const request = await server.nextRequest()
          expect(request.body.model).toBe(server.modelId)
          expect(request.body.messages).toContainEqual(expect.objectContaining({ role: 'user', content: PROMPT }))
          request.complete(reply)
        })()
      ])
      messageId = generatedMessageId
      const artifact = page.locator(`[data-message-id="${messageId}"]`).getByTestId('html-artifact-view')
      await expect(artifact).toBeVisible()
      const consent = artifact.getByTestId('html-artifact-consent-card')
      await expect(consent).toBeVisible()
      await expect(consent).toHaveAttribute('aria-label', 'View webpage')
      await attachScreenshot('MP-41 HTML artifact gated behind the preview consent')
    })

    const artifact = page.locator(`[data-message-id="${messageId}"]`).getByTestId('html-artifact-view')
    const surface = artifact.getByTestId('html-artifact-surface')
    const webview = artifact.getByTestId('interactive-html-webview')
    const consoleEntries = () =>
      page.evaluate(() => (window as unknown as { __mp41Console?: ConsoleRecord }).__mp41Console?.entries ?? [])
    // Polled callbacks must resolve instead of throwing while the artifact view is still switching.
    const readGuest = async (target: Locator): Promise<GuestState | null> => {
      try {
        return (await target.evaluate(async (element, script) => {
          try {
            return await (element as WebviewTag).executeJavaScript(script)
          } catch {
            return null
          }
        }, GUEST_STATE_SCRIPT)) as GuestState | null
      } catch {
        return null
      }
    }
    // Electron guest input must go to its own webContents rather than the host's CDP input target.
    const clickGuestButton = async (target: Locator) => {
      const rect = (await readGuest(target))?.buttonRect
      if (!rect || rect.width === 0 || rect.height === 0)
        throw new Error('MP-41 artifact button has no layout box to click')
      await target.evaluate(
        async (element, point) => {
          const guest = element as WebviewTag
          const zoom = guest.getZoomFactor()
          const position = { x: Math.round(point.x * zoom), y: Math.round(point.y * zoom) }
          await guest.sendInputEvent({ type: 'mouseMove', ...position })
          await guest.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...position })
          await guest.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...position })
        },
        { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
      )
    }
    const expectPageRendered = async (target: Locator, label: string) => {
      await expect.poll(async () => (await readGuest(target))?.readyState, { timeout: 30_000 }).toBe('complete')
      const state = await readGuest(target)
      expect(state, label).not.toBeNull()
      expect(state!.contentType, label).toBe('text/html')
      expect(state!.ready, label).toBe('true')
      expect(state!.heading, label).toBe(TITLE)
      expect(state!.bodyText, label).toContain(TITLE)
      expect(state!.bodyText, `${label}: the preview must render the page, not its source`).not.toMatch(/<[a-z]/i)
      return state!
    }
    const expectSurfacePainted = async () => {
      await page.mouse.move(1, 1)
      await surface.scrollIntoViewIfNeeded()
      const box = await surface.boundingBox()
      expect(box).not.toBeNull()
      expect(box!.height, 'the preview surface must keep its height').toBeGreaterThan(40)
      const painted = await surface.evaluate((element) => {
        const rect = element.getBoundingClientRect()
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
        return hit !== null && element.contains(hit)
      })
      expect(painted, 'the preview surface must be painted, not covered by a blank layer').toBe(true)
    }
    const controls = artifact.getByTestId('html-artifact-controls')
    const guestOwnsFocus = () => webview.evaluate((element) => element === document.activeElement)
    const focusInsideControls = () => controls.evaluate((element) => element.contains(document.activeElement))
    // CDP pointer moves over the <webview> guest never update the host :hover chain, and :focus-visible cannot
    // match while the guest owns page focus. Tab hands focus from the guest to its embedder, which opens the toolbar.
    const tabOutOfGuest = async () => {
      for (let attempt = 1; attempt <= 3 && (await guestOwnsFocus()); attempt += 1) {
        await webview.evaluate((element) => {
          const guest = element as WebviewTag
          guest.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' })
          guest.sendInputEvent({ type: 'keyUp', keyCode: 'Tab' })
        })
        await expect
          .poll(guestOwnsFocus, { timeout: 3_000 })
          .toBe(false)
          .catch(() => undefined)
      }
      expect(await guestOwnsFocus(), 'Tab must move keyboard focus from the artifact guest back to the host').toBe(
        false
      )
    }
    // Never retry around Enter: a second activation would toggle the view again or reopen the popup.
    const clickControl = async (control: Locator) => {
      await expect(control).toBeEnabled()
      if (await guestOwnsFocus()) await tabOutOfGuest()
      if (!(await focusInsideControls())) {
        // Script focus only counts as keyboard focus after a key press reached the host document.
        await page.keyboard.press('Shift')
        await controls.locator('button:enabled').first().focus()
        await expect(controls).toHaveCSS('pointer-events', 'auto')
      }
      for (let presses = 0; !(await control.evaluate((element) => element === document.activeElement));) {
        if (presses >= 8) throw new Error('MP-41 toolbar control is not reachable with Tab navigation')
        presses += 1
        const backwards = await control.evaluate((element) =>
          Boolean(
            element.compareDocumentPosition(document.activeElement ?? document.body) & Node.DOCUMENT_POSITION_FOLLOWING
          )
        )
        await page.keyboard.press(backwards ? 'Shift+Tab' : 'Tab')
        await expect(controls).toHaveCSS('pointer-events', 'auto')
      }
      await expect(control).toBeFocused()
      await expect(controls).toHaveCSS('pointer-events', 'auto')
      await control.press('Enter')
    }

    await test.step('2) Preview renders the page instead of the source and the button is clickable', async () => {
      // Record the artifact's own console output from the moment its webview mounts, before any script runs.
      await page.evaluate(() => {
        const record: ConsoleRecord = { observed: 0, entries: [], disconnect: () => undefined }
        ;(window as unknown as { __mp41Console: ConsoleRecord }).__mp41Console = record
        const attached = new WeakSet<Element>()
        const observe = (webview: Element) => {
          if (attached.has(webview)) return
          attached.add(webview)
          record.observed += 1
          webview.addEventListener('console-message', (event) => {
            const { level, message, line, sourceId } = event as unknown as ConsoleEntry
            record.entries.push({ level, message, line, sourceId })
          })
        }
        const scan = () => {
          document.querySelectorAll('webview[data-testid="interactive-html-webview"]').forEach(observe)
        }
        const observer = new MutationObserver(scan)
        observer.observe(document.body, { childList: true, subtree: true })
        record.disconnect = () => observer.disconnect()
        scan()
      })
      await artifact.getByTestId('html-artifact-consent-card').click()
      await expect(surface).toBeVisible()
      await expect(webview).toBeAttached()
      await surface.scrollIntoViewIfNeeded()
      const rendered = await expectPageRendered(webview, 'inline preview')
      expect(rendered.clicks).toBe('0')
      expect(rendered.buttonText).toBe('Clicked 0 times')
      expect(rendered.buttonRect!.width).toBeGreaterThan(0)
      expect(rendered.buttonRect!.height).toBeGreaterThan(0)
      await expectSurfacePainted()
      await attachScreenshot('MP-41 artifact preview renders the page')

      await page.bringToFront()
      await clickGuestButton(webview)
      await expect.poll(async () => (await readGuest(webview))?.clicks).toBe('1')
      expect((await readGuest(webview))!.buttonText).toBe('Clicked 1 time')
      await attachScreenshot('MP-41 artifact button clicked inside the preview')
    })

    await test.step('3) Open in external browser hands the same page to the operating system', async () => {
      await patchOpenPath()
      shellPatched = true
      const openExternal = artifact.getByRole('button', { name: 'Open in external browser', exact: true })
      await expect(openExternal).toBeEnabled()
      await clickControl(openExternal)
      await expect.poll(openPathCalls).toHaveLength(1)
      const [path] = await openPathCalls()
      expect(path).toMatch(/\.html$/)
      expect(await readFile(path, 'utf8')).toBe(ARTIFACT_HTML)
      await attachScreenshot('MP-41 external open dispatched the artifact file')
    })

    await test.step('4) Switching to the code view and back keeps the same page without a blank preview', async () => {
      const codeToggle = () => artifact.getByRole('button', { name: 'Code', exact: true })
      const previewToggle = () => artifact.getByRole('button', { name: 'Preview', exact: true })
      const codeViewer = surface.locator('.shiki-scroller')
      await clickControl(codeToggle())
      await expect(previewToggle()).toHaveAttribute('aria-pressed', 'true')
      await expect(codeViewer).toBeVisible()
      await expect(codeViewer).toContainText(UNDEFINED_FUNCTION)
      await expect(codeViewer).toContainText('mp41-counter')
      await expect(webview).toBeHidden()
      await attachScreenshot('MP-41 code view shows the artifact source')

      await clickControl(previewToggle())
      await expect(codeToggle()).toHaveAttribute('aria-pressed', 'false')
      await expect(codeViewer).toHaveCount(0)
      await expect(webview).toBeVisible()
      await expectSurfacePainted()
      const restored = await expectPageRendered(webview, 'inline preview after code view')
      // The preview was hidden, not reloaded: the earlier click is still counted.
      expect(restored.clicks).toBe('1')
      expect(restored.buttonText).toBe('Clicked 1 time')
      await attachScreenshot('MP-41 preview restored after the code view')

      await clickControl(artifact.getByRole('button', { name: 'Maximize', exact: true }))
      const popup = page.getByRole('dialog', { name: TITLE, exact: true })
      await expect(popup).toBeVisible()
      const popupWebview = popup.getByTestId('interactive-html-webview')
      const popupCode = popup.locator('.cm-content, .shiki-scroller')
      const radio = (name: string) => popup.getByRole('radio', { name, exact: true })
      await expect(radio('Preview')).toHaveAttribute('aria-checked', 'true')
      // Maximizing is the explicit viewing action: the outlet opens the interactive tier directly, without a second
      // consent surface (HtmlArtifactPopupOutlet), in a fresh guest that starts again from zero clicks.
      await expect(popupWebview).toBeAttached()
      const maximized = await expectPageRendered(popupWebview, 'maximized preview')
      expect(maximized.clicks).toBe('0')

      await radio('Code').click()
      await expect(radio('Code')).toHaveAttribute('aria-checked', 'true')
      await expect(popupCode).toBeVisible()
      await expect(popupCode).toContainText(UNDEFINED_FUNCTION)
      await expect(popupWebview).toBeHidden()
      await attachScreenshot('MP-41 maximized code view')

      await radio('Preview').click()
      await expect(popupWebview).toBeVisible()
      await expect(popupCode).toHaveCount(0)
      const popupState = await expectPageRendered(popupWebview, 'maximized preview after code view')
      expect(popupState.clicks).toBe('0')
      await attachScreenshot('MP-41 maximized preview restored')

      await page.keyboard.press('Escape')
      await expect(popup).toBeHidden()
      await expect(surface).toBeVisible()
      await expect(webview).toBeAttached()
      await expectPageRendered(webview, 'inline preview after the maximized view closed')
    })

    await test.step('5) The script error reaches the artifact console without affecting the application', async () => {
      const state = await readGuest(webview)
      expect(state!.error).toMatch(new RegExp(`${UNDEFINED_FUNCTION} is not defined`))
      await expect
        .poll(async () => (await consoleEntries()).filter((entry) => entry.level === 3))
        .toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              message: expect.stringMatching(new RegExp(`${UNDEFINED_FUNCTION} is not defined`))
            })
          ])
        )
      const entries = await consoleEntries()
      await testInfo.attach('MP-41 artifact console messages', {
        body: JSON.stringify({ entries, guest: state }, null, 2),
        contentType: 'application/json'
      })

      const stored = await page.evaluate(
        (id) => window.api.dataApi.request({ id: 'mp41-read', method: 'GET', path: `/messages/${id}` }),
        messageId
      )
      expect(stored.status).toBe(200)
      const texts = (MessageSchema.parse(stored.data).data?.parts ?? []).flatMap((part) =>
        part.type === 'text' ? [part.text] : []
      )
      expect(texts).toEqual([['```html', ARTIFACT_HTML, '```'].join('\n')])

      const composer = chat.locator('[data-ui~="chat.composer"] [contenteditable="true"]').first()
      await composer.fill('MP41 composer still accepts input')
      await expect(composer).toHaveText('MP41 composer still accepts input')
      await composer.fill('')
      const unrelated = errors.filter((message) => !message.includes(UNDEFINED_FUNCTION))
      expect(unrelated, 'the artifact script error must stay inside the preview').toEqual([])
    })
  } finally {
    if (shellPatched) await restoreOpenPath().catch(() => undefined)
    if (!page.isClosed())
      await page
        .evaluate(() => (window as unknown as { __mp41Console?: ConsoleRecord }).__mp41Console?.disconnect())
        .catch(() => undefined)
    await server.close()
    if (page.isClosed()) return
    await page.evaluate(
      async ({ assistantId, providerId, preferences }) => {
        await window.api.preference.setMultiple({
          'topic.naming.enabled': preferences.namingEnabled,
          'menu.presentation_mode': preferences.menuMode,
          'chat.code.fancy_block': preferences.fancyBlock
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
  }
}
