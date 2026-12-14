import { rm } from 'node:fs/promises'

import type { ElectronApplication, Locator, Page } from '@playwright/test'

import { createUniqueModelId } from '../../../src/shared/data/types/model'
import type { IpcResult } from '../../../src/shared/ipc/errors/IpcError'
import type { OutputFor } from '../../../src/shared/ipc/types'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { startMockChatServer } from '../../helpers/http/mockChatServer'
import { expect, launchSmokeElectron, test as base } from './fixtures/electron.fixture'

const longDraft = Array.from(
  { length: 80 },
  (_, index) => `Pasted line ${index + 1}: keep this draft inside the editor.`
).join('\n')
const pasteShortcut = process.platform === 'darwin' ? 'Meta+V' : 'Control+V'

const test = base.extend({
  electronApp: async ({}, runTest, testInfo) => {
    const profileRoot = testInfo.outputPath('profile')
    const electronApp = await launchSmokeElectron({
      args: ['.'],
      env: { ...process.env, NODE_ENV: 'development', CS_DEV_PROFILE_ROOT: profileRoot },
      timeout: 60000
    })
    try {
      await runTest(electronApp)
    } finally {
      await electronApp.close()
      await rm(profileRoot, { recursive: true, force: true, maxRetries: 3 })
    }
  }
})

async function requireBox(locator: Locator) {
  const box = await locator.boundingBox()
  if (!box) throw new Error(`Expected a bounding box for ${locator.toString()}`)
  return box
}

async function settledBox(locator: Locator) {
  let previous = await requireBox(locator)
  let stableSamples = 0
  await expect
    .poll(
      async () => {
        const current = await requireBox(locator)
        stableSamples =
          Math.abs(current.height - previous.height) <= 0.1 && Math.abs(current.y - previous.y) <= 0.1
            ? stableSamples + 1
            : 0
        previous = current
        return stableSamples
      },
      { intervals: [100], timeout: 10000 }
    )
    .toBeGreaterThanOrEqual(4)
  return previous
}

async function measureAutoCap(frame: Locator, handle: Locator) {
  const { stageHeight, chromeHeight } = await frame.evaluate((element: HTMLElement) => {
    const stage = element.closest<HTMLElement>('[data-composer-stage]')
    const dock = element.closest<HTMLElement>('[data-composer-dock-surface]')
    if (!stage || !dock) throw new Error('Expected the editor to be inside a conversation stage and dock')
    return { stageHeight: stage.clientHeight, chromeHeight: dock.offsetHeight - element.offsetHeight }
  })
  const minHeight = Number(await handle.getAttribute('aria-valuemin'))
  return {
    stageHeight,
    chromeHeight,
    minHeight,
    cap: Math.max(minHeight, Math.floor(stageHeight * 0.5 - chromeHeight))
  }
}

async function expectReplyAboveDock(reference: Locator, dock: Locator) {
  const messageViewport = reference.locator('xpath=ancestor::*[@data-message-virtual-list-scroller][1]')
  await expect(async () => {
    const refBox = await requireBox(reference)
    const viewportBox = await requireBox(messageViewport)
    const dockBox = await requireBox(dock)
    expect(refBox.y).toBeGreaterThanOrEqual(viewportBox.y)
    expect(refBox.y + refBox.height).toBeLessThanOrEqual(dockBox.y)
    expect(refBox.y + refBox.height).toBeLessThanOrEqual(viewportBox.y + viewportBox.height)
  }).toPass({ timeout: 10000 })
}

async function pasteLongDraft(electronApp: ElectronApplication, page: Page, editor: Locator) {
  await electronApp.evaluate(({ clipboard }, value) => clipboard.writeText(value), longDraft)
  await page.keyboard.press(pasteShortcut)
  await expect(editor).toHaveText(longDraft, { useInnerText: true })
}

async function expectInternalWheelScroll(page: Page, viewport: Locator) {
  await expect
    .poll(() => viewport.evaluate((element) => element.scrollHeight - element.clientHeight))
    .toBeGreaterThan(0)
  await viewport.evaluate((element) => {
    element.scrollTop = 0
  })
  await expect.poll(() => viewport.evaluate((element) => element.scrollTop)).toBe(0)
  await viewport.hover()
  await page.mouse.wheel(0, 200)
  await expect.poll(() => viewport.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
}

test('manual composer height survives paste and typing while auto sizing still grows', async ({
  electronApp,
  mainWindow: page
}, testInfo) => {
  test.setTimeout(150_000)

  await page.evaluate(async (policyVersion) => {
    await window.api.preference.setMultiple({
      'app.language': 'en-US',
      'app.onboarding.provider_setup.status': 'skipped',
      'app.privacy.policy_version': policyVersion,
      'chat.narrow_mode': false,
      'chat.input.paste_long_text_as_file': false,
      'chat.input.send_message_shortcut': ['CommandOrControl', 'Enter']
    })
  }, LATEST_PRIVACY_POLICY_VERSION)
  await page.reload()
  await page.waitForSelector('#root')

  const referenceText = 'Reference message above the manually resized composer.'
  const topicId = await page.evaluate(async (text) => {
    const assistantResponse = await window.api.dataApi.request({
      id: crypto.randomUUID(),
      method: 'POST',
      path: '/assistants',
      body: { name: 'Composer manual height smoke' }
    })
    if (assistantResponse.error) throw new Error(assistantResponse.error.message)
    const assistant = assistantResponse.data as { id: string }
    const topicResponse = await window.api.dataApi.request({
      id: crypto.randomUUID(),
      method: 'POST',
      path: '/topics',
      body: { name: 'Composer manual height smoke', assistantId: assistant.id }
    })
    if (topicResponse.error) throw new Error(topicResponse.error.message)
    const topic = topicResponse.data as { id: string }
    const messageResponse = await window.api.dataApi.request({
      id: crypto.randomUUID(),
      method: 'POST',
      path: `/topics/${topic.id}/messages`,
      body: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text }] } }
    })
    if (messageResponse.error) throw new Error(messageResponse.error.message)
    return topic.id
  }, referenceText)

  await page.reload()
  await page.waitForSelector('#root')
  await page.evaluate(
    (id) => window.api.ipcApi.request('navigation.open_route_in_main', { path: `/app/chat?topicId=${id}` }),
    topicId
  )
  await page.bringToFront()

  const composer = page.locator('[data-ui~="chat.composer"]').filter({ visible: true }).first()
  const frame = composer.locator('[data-composer-editor-frame]')
  const handle = composer.locator('[data-composer-resize-handle]')
  const editor = frame.locator('[contenteditable="true"]')
  const viewport = frame.locator('[data-slot="scroll-area-viewport"]')
  const dock = frame.locator('xpath=ancestor::*[@data-composer-dock-surface][1]')
  const stage = dock.locator('xpath=ancestor::*[@data-composer-stage][1]')
  const reference = stage
    .locator('[data-message-virtual-list-scroller]:visible')
    .getByText(referenceText, { exact: true })
  await expect(editor).toBeVisible()
  await expect(reference).toBeVisible()

  const initial = await settledBox(frame)
  const { cap: expectedAutoCap, minHeight } = await measureAutoCap(frame, handle)
  expect(Math.abs(initial.height - minHeight)).toBeLessThanOrEqual(2)
  const targetHeight = Math.round((initial.height + expectedAutoCap) / 2)
  const grip = await requireBox(handle)
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2)
  await page.mouse.down()
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2 - (targetHeight - initial.height), {
    steps: 10
  })
  await page.mouse.up()
  await expect(composer.getByRole('button', { name: 'Restore', exact: true })).toHaveAttribute('aria-pressed', 'true')
  const [f0, referenceBefore] = await Promise.all([settledBox(frame), settledBox(reference)])
  expect(Math.abs(f0.height - targetHeight)).toBeLessThanOrEqual(1)
  expect(f0.height).toBeGreaterThan(initial.height)
  expect(f0.height).toBeLessThan(expectedAutoCap)

  await editor.click()
  await pasteLongDraft(electronApp, page, editor)
  const [pasted, referenceAfter] = await Promise.all([settledBox(frame), settledBox(reference)])
  expect(Math.abs(pasted.height - f0.height)).toBeLessThanOrEqual(1)
  expect(Math.abs(pasted.y - f0.y)).toBeLessThanOrEqual(1)
  expect(Math.abs(pasted.y - referenceAfter.y - (f0.y - referenceBefore.y))).toBeLessThanOrEqual(1)

  await page.keyboard.type('\nTyped after paste\nand another line')
  await expect(editor).toContainText('and another line')
  const typed = await settledBox(frame)
  expect(Math.abs(typed.height - f0.height)).toBeLessThanOrEqual(1)
  expect(Math.abs(typed.y - f0.y)).toBeLessThanOrEqual(1)
  await page.screenshot({ path: testInfo.outputPath('manual-height-after-paste.png') })

  await expectInternalWheelScroll(page, viewport)
  await page.screenshot({ path: testInfo.outputPath('manual-height-scrolled-inside.png') })

  await composer.locator('[data-composer-expand-corner]').hover()
  await composer.getByRole('button', { name: 'Restore', exact: true }).click()
  await expect(composer.getByRole('button', { name: 'Expand', exact: true })).toHaveAttribute('aria-pressed', 'false')
  await editor.click()
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A')
  await page.keyboard.press('Backspace')
  await expect(editor).toHaveText('')
  const emptyAuto = await settledBox(frame)
  expect(emptyAuto.height).toBeLessThan(f0.height)
  expect(Math.abs(emptyAuto.height - initial.height)).toBeLessThanOrEqual(2)

  await pasteLongDraft(electronApp, page, editor)
  const auto = await settledBox(frame)
  const maxHeight = Number(await handle.getAttribute('aria-valuemax'))
  expect(Math.abs(auto.height - expectedAutoCap)).toBeLessThanOrEqual(2)
  expect(auto.height + 2).toBeLessThan(maxHeight)
  await page.keyboard.type('\nMore after reaching the cap\nand one more line')
  await expect(editor).toContainText('and one more line')
  expect(Math.abs((await settledBox(frame)).height - auto.height)).toBeLessThanOrEqual(1)
  await expectReplyAboveDock(reference, dock)
  await page.screenshot({ path: testInfo.outputPath('auto-fit-grows.png') })
  await expectInternalWheelScroll(page, viewport)

  const corner = composer.locator('[data-composer-expand-corner]')
  await corner.hover()
  await composer.getByRole('button', { name: 'Expand', exact: true }).click()
  const expanded = await settledBox(frame)
  expect(Math.abs(expanded.height - maxHeight)).toBeLessThanOrEqual(2)
  expect(expanded.height).toBeGreaterThan(expectedAutoCap)
  await corner.hover()
  await composer.getByRole('button', { name: 'Restore', exact: true }).click()
  await expect(composer.getByRole('button', { name: 'Expand', exact: true })).toHaveAttribute('aria-pressed', 'false')
  expect(Math.abs((await settledBox(frame)).height - expectedAutoCap)).toBeLessThanOrEqual(2)

  const beforeResize = await measureAutoCap(frame, handle)
  const mainWindow = await electronApp.browserWindow(page)
  await mainWindow.evaluate((window) => {
    const [width, height] = window.getSize()
    window.setSize(width, height - 160)
  })
  await expect
    .poll(async () => (await measureAutoCap(frame, handle)).stageHeight)
    .toBeLessThan(beforeResize.stageHeight)
  const resized = await settledBox(frame)
  const afterResize = await measureAutoCap(frame, handle)
  expect(afterResize.cap).toBeLessThan(beforeResize.cap)
  expect(Math.abs(resized.height - afterResize.cap)).toBeLessThanOrEqual(2)
  expect(resized.height).toBeLessThanOrEqual(afterResize.stageHeight - afterResize.chromeHeight)
  await expectReplyAboveDock(reference, dock)
})

test('Work composer caps a long draft and keeps the assistant reply visible', async ({
  electronApp,
  mainWindow: page
}) => {
  test.setTimeout(90_000)
  const server = await startMockChatServer()
  try {
    const providerId = 'composer-height-mock'
    const sessionId = await page.evaluate(
      async ({ providerId, baseUrl, modelId, model, policyVersion }) => {
        await window.api.preference.setMultiple({
          'app.language': 'en-US',
          'app.onboarding.provider_setup.status': 'skipped',
          'app.privacy.policy_version': policyVersion,
          'chat.input.paste_long_text_as_file': false,
          'topic.naming.enabled': false
        })

        const write = async (method: 'POST' | 'PATCH', path: string, body: unknown, status: number) => {
          const response = await window.api.dataApi.request({ id: crypto.randomUUID(), method, path, body })
          if (response.status !== status) throw new Error(`Setup failed for ${path}: ${JSON.stringify(response)}`)
          return response.data
        }
        await write(
          'POST',
          '/providers',
          {
            providerId,
            name: 'Composer height mock',
            defaultChatEndpoint: 'openai-chat-completions',
            endpointConfigs: { 'openai-chat-completions': { baseUrl } },
            apiKeys: [{ id: 'mock-key', key: 'mock-key', isEnabled: true }]
          },
          201
        )
        await write('PATCH', `/providers/${providerId}`, { isEnabled: true }, 200)
        await write('POST', '/models', [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }], 201)
        const agent = (await window.api.ipcApi.request('ai.agent.create', {
          type: 'pi-durable',
          name: 'Composer height agent',
          model,
          instructions: 'Answer briefly without using tools.'
        })) as IpcResult<OutputFor<'ai.agent.create'>>
        if (!agent.ok) throw new Error(`Agent setup failed: ${JSON.stringify(agent)}`)
        const session = await write(
          'POST',
          '/agent-sessions',
          { agentId: agent.data.id, name: 'Composer height session', workspace: { type: 'system' } },
          201
        )
        return (session as { id: string }).id
      },
      {
        providerId,
        baseUrl: server.baseUrl,
        modelId: server.modelId,
        model: createUniqueModelId(providerId, server.modelId),
        policyVersion: LATEST_PRIVACY_POLICY_VERSION
      }
    )
    await page.reload()
    await page.waitForSelector('#root')
    await page.evaluate(
      (id) => window.api.ipcApi.request('navigation.open_route_in_main', { path: `/app/agents?sessionId=${id}` }),
      sessionId
    )
    await page.bringToFront()

    const work = page.locator('[data-ui~="agent.view"]:visible')
    const composer = work.locator('[data-ui~="chat.composer"]:visible').first()
    const frame = composer.locator('[data-composer-editor-frame]')
    const handle = composer.locator('[data-composer-resize-handle]')
    const editor = frame.locator('[contenteditable="true"]')
    const viewport = frame.locator('[data-slot="scroll-area-viewport"]')
    const dock = frame.locator('xpath=ancestor::*[@data-composer-dock-surface][1]')
    await expect(editor).toBeVisible()
    const initial = await settledBox(frame)
    const { minHeight } = await measureAutoCap(frame, handle)
    expect(Math.abs(initial.height - minHeight)).toBeLessThanOrEqual(2)
    const prompt = 'Send a short reference reply.'
    await editor.fill(prompt)
    expect(Math.abs((await settledBox(frame)).height - initial.height)).toBeLessThanOrEqual(2)
    const send = work.getByRole('button', { name: 'Send', exact: true })
    await send.click()
    const request = await server.nextRequest(30_000)
    expect(request.body.model).toBe(server.modelId)
    expect(
      request.body.messages.some((message) => {
        const value = message as { role?: string; content?: unknown }
        return value.role === 'user' && JSON.stringify(value.content)?.includes(prompt)
      })
    ).toBe(true)
    const reply = 'Reference reply in the Work conversation.'
    request.complete(reply)
    const reference = work.locator('[data-message-virtual-list-scroller]:visible').getByText(reply, { exact: true })
    await expect(reference).toBeVisible({ timeout: 30_000 })
    await expect(send).toBeVisible()
    await expect(editor).toHaveText('')

    await editor.click()
    await pasteLongDraft(electronApp, page, editor)
    const auto = await settledBox(frame)
    const { cap } = await measureAutoCap(frame, handle)
    expect(Math.abs(auto.height - cap)).toBeLessThanOrEqual(2)
    expect(auto.height + 2).toBeLessThan(Number(await handle.getAttribute('aria-valuemax')))
    // The fresh profile sends on Enter, so use its Shift+Enter newline shortcut.
    await page.keyboard.press('Shift+Enter')
    await page.keyboard.type('More Work draft text')
    await page.keyboard.press('Shift+Enter')
    await page.keyboard.type('and one more Work line')
    await expect(editor).toHaveText(`${longDraft}\nMore Work draft text\nand one more Work line`, {
      useInnerText: true
    })
    expect(Math.abs((await settledBox(frame)).height - auto.height)).toBeLessThanOrEqual(1)
    await expectReplyAboveDock(reference, dock)
    await expectInternalWheelScroll(page, viewport)
  } finally {
    await server.close()
  }
})
