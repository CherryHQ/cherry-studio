import { writeFile } from 'node:fs/promises'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'
import type { WebviewTag } from 'electron'

import { AssistantSchema } from '@shared/data/types/assistant'
import { MessageSchema } from '@shared/data/types/message'
import { createUniqueModelId } from '@shared/data/types/model'
import { TopicSchema } from '@shared/data/types/topic'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { startMockChatServer } from '../../../helpers/http/mockChatServer'
import { test } from '../fixture'
import { sendChatMarker } from '../helpers/chat'
import { selectSidebarApp } from '../helpers/navigation'
import { openSettingsSection } from '../helpers/settings'
import { revealVirtualized } from '../helpers/virtualList'
import type { RegressionApp } from '../RegressionApp'

const DEFAULT_VIEW_LABEL = 'Default HTML artifact view'
const COPY_SOURCE = 'Copy Source Code'
const COPIED_TOAST = 'Copied'
const VIEW_WEBPAGE = 'View webpage'
const CLIPBOARD_SENTINEL = 'MP197_CLIPBOARD_SENTINEL'
const ROW_COUNT = 120
const TITLE_LINE = 4
const STATIC_TITLE = 'MP-197 quarterly report'
const INTERACTIVE_TITLE = 'MP-197 counter page'
/** Longer than the virtualized source viewer ever has in the DOM, so a copy of the rendered lines would be short. */
const STATIC_HTML = [
  '<!doctype html>',
  '<html>',
  '  <head>',
  '    <meta charset="utf-8">',
  `    <title>${STATIC_TITLE}</title>`,
  '    <style>',
  '      body { font-family: sans-serif; margin: 16px; }',
  '      .row { padding: 4px 0; border-bottom: 1px solid #ddd; }',
  '    </style>',
  '  </head>',
  '  <body>',
  `    <h1 id="mp197-heading">${STATIC_TITLE}</h1>`,
  '    <p id="mp197-note">MP-197 编码检查 🥟</p>',
  ...Array.from(
    { length: ROW_COUNT },
    (_, index) => `    <p class="row" data-row="${String(index + 1).padStart(4, '0')}">MP-197 row ${index + 1}</p>`
  ),
  '    <!-- MP197 SOURCE END -->',
  '  </body>',
  '</html>'
].join('\n')
const INTERACTIVE_HTML = [
  '<!doctype html>',
  '<html>',
  '  <head>',
  '    <meta charset="utf-8">',
  `    <title>${INTERACTIVE_TITLE}</title>`,
  '  </head>',
  '  <body style="margin: 12px; font-family: sans-serif">',
  `    <h1 id="mp197-heading">${INTERACTIVE_TITLE}</h1>`,
  '    <button id="mp197-counter" type="button">Clicked 0 times</button>',
  '    <script>',
  "      const button = document.getElementById('mp197-counter')",
  '      let clicks = 0',
  "      button.addEventListener('click', () => {",
  '        clicks += 1',
  "        button.textContent = 'Clicked ' + clicks + ' times'",
  '      })',
  "      document.body.dataset.mp197Ready = 'true'",
  '    </script>',
  '  </body>',
  '</html>'
].join('\n')
const STATIC_PROMPT =
  'Output one complete static HTML page with a title, a heading and 120 short rows, in a single html code block.'
const INTERACTIVE_PROMPT =
  'Output one complete HTML page with a button that counts its clicks, in a single html code block.'
const reply = (marker: string, html: string) => `${marker}\n\n\`\`\`html\n${html}\n\`\`\``
const STATIC_REPLY = reply('MP197_STATIC_PAGE_READY', STATIC_HTML)
const INTERACTIVE_REPLY = reply('MP197_INTERACTIVE_PAGE_READY', INTERACTIVE_HTML)

interface PreviewMounts {
  frames: number
  webviews: number
}

interface GuestState {
  readyState: string
  title: string
  ready: string | null
  heading: string | null
}

const GUEST_STATE_SCRIPT = `(() => ({
  readyState: document.readyState,
  title: document.title,
  ready: document.body ? document.body.dataset.mp197Ready : null,
  heading: document.getElementById('mp197-heading')?.textContent ?? null
}))()`

/** Counts every preview frame or webview mounted inside an artifact view, from the moment the document loads. */
function installPreviewObserver(): void {
  const record: PreviewMounts = { frames: 0, webviews: 0 }
  ;(window as unknown as { __mp197Previews?: PreviewMounts }).__mp197Previews = record
  const count = (node: Element) => {
    if (!node.closest('[data-testid="html-artifact-view"]')) return
    if (node.tagName === 'WEBVIEW') record.webviews += 1
    else record.frames += 1
  }
  new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (!(node instanceof Element)) continue
        if (node.matches('iframe, webview')) count(node)
        node.querySelectorAll('iframe, webview').forEach(count)
      }
    }
  }).observe(document, { childList: true, subtree: true })
}

/**
 * MP-197: the `chat.code.html_artifact.default_view` preference (Settings → Appearance, default Preview) decides
 * which view a chat HTML artifact opens in. Code opens the source and mounts no preview until the user switches to
 * Preview, and every artifact surface offers "Copy Source Code", which copies the whole document.
 * Only the model boundary is mocked; the preference, the settings page, the artifact views and the clipboard are
 * the real application.
 */
export async function htmlArtifactDefaultView(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const attachScreenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const preferences = await page.evaluate(async () => ({
    namingEnabled: await window.api.preference.get('topic.naming.enabled'),
    menuMode: await window.api.preference.get('menu.presentation_mode'),
    fancyBlock: await window.api.preference.get('chat.code.fancy_block'),
    defaultView: await window.api.preference.get('chat.code.html_artifact.default_view')
  }))
  const server = await startMockChatServer()
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Loopback mock chat replies; real Electron settings, artifact views, IPC, clipboard and persisted data. ' +
      'Does not validate external model quality.'
  })
  testInfo.annotations.push({
    type: 'uncovered',
    description:
      'The non-inline HtmlArtifactsCard (the "Preview: <title>" card) is only rendered when the inline preview mode ' +
      'is off, which assistant messages never are in this build; its Copy Source Code action stays covered by the ' +
      'renderer unit tests. The clipboard is read back through the renderer clipboard API, not a native paste.'
  })
  const providerId = `regression-mp197-${Date.now()}`
  const topicName = app.resourceName('HTML artifact default view')
  const assistantName = app.resourceName('HTML artifact default view assistant')
  let assistantId: string | undefined
  let providerCreated = false
  let previewObserver: Awaited<ReturnType<Page['addInitScript']>> | undefined
  let bodyFailed = false
  const readClipboard = async () => (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n')
  const readPreference = () => page.evaluate(() => window.api.preference.get('chat.code.html_artifact.default_view'))
  const previewMounts = () =>
    page.evaluate(
      () => (window as unknown as { __mp197Previews?: PreviewMounts }).__mp197Previews ?? { frames: -1, webviews: -1 }
    )
  const settingsRow = () => page.locator('#setting-appearance-html-artifact-default-view')
  const settingsTrigger = () => settingsRow().getByRole('combobox', { name: DEFAULT_VIEW_LABEL })
  const message = (id: string) => page.locator(`[data-message-id="${id}"]`)
  const artifact = (id: string) => message(id).getByTestId('html-artifact-view')
  const surface = (id: string) => artifact(id).getByTestId('html-artifact-surface')
  const controls = (id: string) => artifact(id).getByTestId('html-artifact-controls')
  const viewToggle = (id: string) => controls(id).locator('button[aria-pressed]')
  const messageList = () => page.locator('[data-message-virtual-list-scroller]:visible').first()
  // Virtua unmounts messages outside its buffer: park the list at the edge that keeps the target mounted.
  const revealMessage = async (id: string, edge: 'top' | 'bottom') => {
    await messageList().evaluate((element, position) => {
      element.scrollTop = position === 'top' ? 0 : element.scrollHeight
    }, edge)
    await expect(artifact(id)).toBeVisible()
  }
  // The toolbar opens on hover or on a keyboard-focused control inside it (`group-has-[:focus-visible]`,
  // HtmlArtifactView.tsx). CI ignored the synthetic pointer move for the host :hover chain (run 51713603900).
  const revealControls = async (id: string) => {
    const probe = controls(id).locator('button:enabled').first()
    // Script focus only counts as keyboard focus after a key press reached the host document, and mouse focus
    // clears that again, so press before every reveal (the path MP-41's clickControl takes).
    await page.keyboard.press('Shift')
    await probe.focus()
    await expect(probe).toBeFocused()
    await expect(controls(id)).toHaveCSS('pointer-events', 'auto')
  }
  const openTopic = async () => {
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
  }
  const requestArtifact = async (prompt: string, response: string, marker: string) => {
    // Mock only the provider response; the artifact pipeline renders the real application.
    const [id] = await Promise.all([
      sendChatMarker(page, prompt, marker),
      (async () => {
        const request = await server.nextRequest()
        expect(request.body.model).toBe(server.modelId)
        expect(request.body.messages).toContainEqual(expect.objectContaining({ role: 'user', content: prompt }))
        request.complete(response)
      })()
    ])
    await expect(artifact(id)).toBeVisible()
    return id
  }
  const expectSourceView = async (id: string, html: string, label: string) => {
    const viewer = surface(id).locator('.shiki-scroller')
    await expect(viewer, `${label}: the source view must be shown`).toBeVisible()
    await expect(viewer).toContainText(html.split('\n')[TITLE_LINE].trim())
    await expect(viewToggle(id)).toHaveAttribute('aria-label', 'Preview')
    await expect(viewToggle(id)).toHaveAttribute('aria-pressed', 'true')
    await expect(artifact(id).locator('iframe, webview'), `${label}: no preview may be mounted`).toHaveCount(0)
    await expect(artifact(id).getByTestId('html-artifact-consent-card')).toHaveCount(0)
  }
  const expectStaticPreview = async (id: string, label: string) => {
    const frame = surface(id).locator('iframe')
    await expect(frame, `${label}: the preview frame must be mounted`).toBeAttached()
    await expect(surface(id).getByTestId('adaptive-html-preview'), label).toBeVisible()
    await expect
      .poll(() => frame.evaluate((element: HTMLIFrameElement) => element.contentDocument?.readyState ?? null))
      .toBe('complete')
    const rendered = await frame.evaluate((element: HTMLIFrameElement) => ({
      title: element.contentDocument?.title ?? '',
      text: element.contentDocument?.body?.innerText ?? ''
    }))
    expect(rendered.title, label).toBe(STATIC_TITLE)
    expect(rendered.text, label).toContain(STATIC_TITLE)
    expect(rendered.text, `${label}: the last row proves the whole document rendered`).toContain(
      `MP-197 row ${ROW_COUNT}`
    )
    expect(rendered.text, `${label}: the preview must render the page, not its source`).not.toMatch(/<[a-z]/i)
  }
  const copySource = async (scope: Locator, html: string, label: string) => {
    // A stale clipboard from an earlier copy must not satisfy the check.
    await page.evaluate((sentinel) => navigator.clipboard.writeText(sentinel), CLIPBOARD_SENTINEL)
    await expect.poll(readClipboard).toBe(CLIPBOARD_SENTINEL)
    await scope.getByRole('button', { name: COPY_SOURCE, exact: true }).click()
    await expect(
      page.locator('[aria-label="notifications"] [role="status"]').filter({ hasText: COPIED_TOAST }).first(),
      `${label}: the action reports the copy`
    ).toBeVisible()
    await expect
      .poll(readClipboard, {
        message: `${label}: the clipboard must hold the complete HTML source`
      })
      .toBe(html)
  }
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

  try {
    previewObserver = await page.addInitScript(installPreviewObserver)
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
            name: 'HTML artifact default view mock',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mock-key', key: 'mock-api-key', isEnabled: true }]
          }
        }),
      { providerId, baseUrl: server.baseUrl }
    )
    providerCreated = provider.status === 201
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
          id: 'mp197-assistant',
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
          id: 'mp197-topic',
          method: 'POST',
          path: '/topics',
          body: { name, assistantId }
        }),
      { name: topicName, assistantId }
    )
    expect(topic.status).toBe(201)
    TopicSchema.parse(topic.data)
    await page.reload()
    await openTopic()

    let staticMessageId = ''
    let interactiveMessageId = ''

    await test.step('1) Settings → Appearance offers "Default HTML artifact view" with Preview as the default', async () => {
      // The run profile is fresh, so the stored value is the shipped default, not a value this case wrote.
      expect(preferences.defaultView, 'the shipped default must be preview').toBe('preview')
      expect(await readPreference()).toBe('preview')
      await openSettingsSection(page, 'Appearance')
      await settingsRow().scrollIntoViewIfNeeded()
      await expect(settingsRow().getByText(DEFAULT_VIEW_LABEL, { exact: true })).toBeVisible()
      await expect(settingsTrigger()).toBeEnabled()
      await expect(settingsTrigger()).toHaveText('Preview')
      await settingsTrigger().click()
      await expect(page.getByRole('option', { name: 'Preview', exact: true })).toHaveAttribute('aria-selected', 'true')
      await expect(page.getByRole('option', { name: 'Code', exact: true })).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(page.getByRole('option', { name: 'Code', exact: true })).toBeHidden()
      await attachScreenshot('MP-197 Appearance defaults the HTML artifact view to Preview')
    })

    await test.step('2) With the default Preview, a model-generated HTML artifact opens as a rendered page', async () => {
      await openTopic()
      staticMessageId = await requestArtifact(STATIC_PROMPT, STATIC_REPLY, 'MP197_STATIC_PAGE_READY')
      const toggle = viewToggle(staticMessageId)
      await expect(toggle).toHaveAttribute('aria-label', 'Code')
      await expect(toggle).toHaveAttribute('aria-pressed', 'false')
      await expect(artifact(staticMessageId).getByTestId('html-artifact-consent-card')).toHaveCount(0)
      await expect(surface(staticMessageId).locator('.shiki-scroller')).toHaveCount(0)
      await expectStaticPreview(staticMessageId, 'default preview')
      await attachScreenshot('MP-197 default Preview renders the artifact page')
    })

    await test.step('3) Choosing Code opens artifacts in the source view without mounting a preview', async () => {
      await openSettingsSection(page, 'Appearance')
      await settingsTrigger().scrollIntoViewIfNeeded()
      await settingsTrigger().click()
      await page.getByRole('option', { name: 'Code', exact: true }).click()
      await expect(settingsTrigger()).toHaveText('Code')
      expect(await readPreference()).toBe('code')
      await attachScreenshot('MP-197 Appearance defaults the HTML artifact view to Code')

      // Reopened from the stored message: the preference, not an in-memory toggle, picks the view.
      await page.reload()
      await openTopic()
      await expectSourceView(staticMessageId, STATIC_HTML, 'reopened artifact')
      const renderedLines = await surface(staticMessageId).locator('[data-source-line]').count()
      expect(renderedLines, 'the source viewer only renders its visible window').toBeLessThan(
        STATIC_HTML.split('\n').length
      )
      // A new artifact generated under Code must end in the same place.
      interactiveMessageId = await requestArtifact(
        INTERACTIVE_PROMPT,
        INTERACTIVE_REPLY,
        'MP197_INTERACTIVE_PAGE_READY'
      )
      await expectSourceView(interactiveMessageId, INTERACTIVE_HTML, 'new artifact')
      expect(await previewMounts(), 'no preview may mount before the user asks for it').toEqual({
        frames: 0,
        webviews: 0
      })
      await attachScreenshot('MP-197 Code view shows the artifact source')
    })

    await test.step('4) "Copy Source Code" puts the complete document on the clipboard', async () => {
      await revealMessage(staticMessageId, 'top')
      const title = STATIC_HTML.split('\n')[TITLE_LINE]
      // A selection inside the viewer must not narrow what the action copies.
      await surface(staticMessageId)
        .locator('[data-source-line]')
        .filter({ hasText: title.trim() })
        .locator('.line-content')
        .first()
        .evaluate((line) => {
          const range = document.createRange()
          range.selectNodeContents(line)
          const selection = window.getSelection()!
          selection.removeAllRanges()
          selection.addRange(range)
        })
      const selected = await page.evaluate(() => window.getSelection()?.toString() ?? '')
      expect(selected.length, 'a single source line is selected').toBeGreaterThan(0)
      expect(selected.length).toBeLessThan(STATIC_HTML.length / 10)
      await revealControls(staticMessageId)
      await copySource(artifact(staticMessageId), STATIC_HTML, 'code view')
      await attachScreenshot('MP-197 Copy Source Code in the code view')

      await revealMessage(interactiveMessageId, 'bottom')
      await revealControls(interactiveMessageId)
      await copySource(artifact(interactiveMessageId), INTERACTIVE_HTML, 'new artifact code view')

      // The maximized outlet opened from the code view stays on the source and offers the same action.
      await revealMessage(staticMessageId, 'top')
      await revealControls(staticMessageId)
      await surface(staticMessageId).getByRole('button', { name: 'Maximize', exact: true }).click()
      const popup = page.getByRole('dialog', { name: STATIC_TITLE, exact: true })
      await expect(popup).toBeVisible()
      await expect(popup.getByRole('radio', { name: 'Code', exact: true })).toHaveAttribute('aria-checked', 'true')
      await expect(popup.locator('iframe, webview')).toHaveCount(0)
      await copySource(popup, STATIC_HTML, 'maximized popup')
      await page.keyboard.press('Escape')
      await expect(popup).toBeHidden()
      await expectSourceView(staticMessageId, STATIC_HTML, 'artifact after the popup closed')

      const stored = await page.evaluate(
        (id) => window.api.dataApi.request({ id: 'mp197-read', method: 'GET', path: `/messages/${id}` }),
        staticMessageId
      )
      expect(stored.status).toBe(200)
      const texts = (MessageSchema.parse(stored.data).data?.parts ?? []).flatMap((part) =>
        part.type === 'text' ? [part.text] : []
      )
      expect(texts).toEqual([STATIC_REPLY])
    })

    await test.step('5) Switching to Preview explicitly still renders the page', async () => {
      await revealMessage(staticMessageId, 'top')
      await revealControls(staticMessageId)
      await viewToggle(staticMessageId).click()
      await expect(viewToggle(staticMessageId)).toHaveAttribute('aria-label', 'Code')
      await expect(viewToggle(staticMessageId)).toHaveAttribute('aria-pressed', 'false')
      await expect(surface(staticMessageId).locator('.shiki-scroller')).toHaveCount(0)
      await expectStaticPreview(staticMessageId, 'preview after the code view')
      await attachScreenshot('MP-197 preview restored by the view toggle')

      await revealMessage(interactiveMessageId, 'bottom')
      await revealControls(interactiveMessageId)
      await viewToggle(interactiveMessageId).click()
      const consent = artifact(interactiveMessageId).getByTestId('html-artifact-consent-card')
      await expect(consent).toBeVisible()
      await expect(consent).toHaveAttribute('aria-label', VIEW_WEBPAGE)
      await expect(artifact(interactiveMessageId).locator('iframe, webview')).toHaveCount(0)
      await copySource(artifact(interactiveMessageId), INTERACTIVE_HTML, 'consent card')
      await consent.click()
      const webview = surface(interactiveMessageId).getByTestId('interactive-html-webview')
      await expect(webview).toBeAttached()
      await expect.poll(async () => (await readGuest(webview))?.readyState, { timeout: 30_000 }).toBe('complete')
      const state = await readGuest(webview)
      expect(state?.title).toBe(INTERACTIVE_TITLE)
      expect(state?.heading).toBe(INTERACTIVE_TITLE)
      expect(state?.ready).toBe('true')
      await attachScreenshot('MP-197 interactive preview after consent')

      // The recorder saw every mount since the reload: the two explicit requests above are the only ones.
      const mounts = await previewMounts()
      expect(mounts.frames, 'the static preview mounted on request').toBeGreaterThanOrEqual(1)
      expect(mounts.webviews, 'the interactive preview mounted on request').toBe(1)
    })
  } catch (error) {
    bodyFailed = true
    throw error
  } finally {
    const cleanupErrors: unknown[] = []
    const attemptCleanup = async (action: () => Promise<unknown>) => {
      try {
        await action()
      } catch (error) {
        cleanupErrors.push(error)
      }
    }
    const observer = previewObserver
    if (observer && !page.isClosed()) await attemptCleanup(() => observer.dispose())
    await attemptCleanup(async () => {
      const current = page.isClosed() ? await app.mainWindow() : page
      await attemptCleanup(() =>
        current.evaluate(
          (preferences) =>
            window.api.preference.setMultiple({
              'topic.naming.enabled': preferences.namingEnabled,
              'menu.presentation_mode': preferences.menuMode,
              'chat.code.fancy_block': preferences.fancyBlock,
              'chat.code.html_artifact.default_view': preferences.defaultView
            }),
          preferences
        )
      )
      if (assistantId) {
        await attemptCleanup(async () => {
          const deleted = (await current.evaluate(
            (assistantId) =>
              window.api.ipcApi.request('trash.assistant.delete_permanently', { assistantId, deleteTopics: true }),
            assistantId
          )) as IpcResult<{ deleted: boolean }>
          expect(deleted.ok && deleted.data.deleted, 'cleanup must permanently delete the case assistant').toBe(true)
        })
      }
      await attemptCleanup(async () => {
        const deleted = await current.evaluate(
          (providerId) =>
            window.api.dataApi.request({
              id: `${providerId}-delete`,
              method: 'DELETE',
              path: `/providers/${providerId}`
            }),
          providerId
        )
        // A failed setup may have left no provider to delete.
        if (!providerCreated && deleted.status === 404) return
        expect(deleted.status, `cleanup must delete the case provider: ${deleted.error?.message ?? providerId}`).toBe(
          204
        )
      })
    })
    await attemptCleanup(() => server.close())
    if (cleanupErrors.length) {
      const description = `cleanup failed: ${cleanupErrors.map(String).join('; ')}`
      if (!bodyFailed) throw new AggregateError(cleanupErrors, description)
      testInfo.annotations.push({ type: 'cleanup', description })
    }
  }
}
