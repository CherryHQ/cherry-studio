import type { Locator } from '@playwright/test'

import { AgentEntitySchema } from '../../../src/shared/data/api/schemas/agents'
import { AgentSessionEntitySchema } from '../../../src/shared/data/api/schemas/agentSessions'
import { createUniqueModelId } from '../../../src/shared/data/types/model'
import { selectSidebarApp } from '../regression/helpers/navigation'
import { expect, test } from './fixtures/electron.fixture'
import { uiLocator } from './utils/uiLocator'

test('agent sessions accept the first mouse click after a long-press menu is dismissed', async ({
  mainWindow: page
}) => {
  test.setTimeout(180_000)
  const stamp = Date.now()
  const providerId = `long-press-smoke-${stamp}`
  const agentName = `Long press smoke ${stamp}`
  const modelId = 'long-press-smoke-model'
  const view = uiLocator(page, 'agent.view').filter({ visible: true }).first()
  const rows = view.getByRole('option', { includeHidden: true }).and(view.getByTestId('agent-session-row'))
  const menu = page.getByRole('menu')
  let menuMode = await page.evaluate(() => window.api.preference.get('menu.presentation_mode'))
  const diagnostic = async (step: string) => {
    const selected = await rows
      .and(page.locator('[aria-selected="true"]'))
      .evaluateAll((options) => options.map((row) => row.id))
    return `${step} (menu.presentation_mode=${menuMode}, selected row id=${selected.join(', ') || 'none'})`
  }

  const languageSelect = page.locator('[data-onboarding-language-select]')
  await expect(
    uiLocator(page, 'chat.composer').or(languageSelect).filter({ visible: true }).first(),
    await diagnostic('Wait for Chat or onboarding')
  ).toBeVisible()
  if (await languageSelect.isVisible()) {
    await languageSelect.getByRole('combobox').click()
    await page.getByRole('option', { name: 'English', exact: false }).click()
    await page.getByRole('button', { name: 'Set up later', exact: true }).click()
  }

  const provider = await page.evaluate(
    (providerId) =>
      window.api.dataApi.request({
        id: `${providerId}-create`,
        method: 'POST',
        path: '/providers',
        body: {
          providerId,
          name: 'Long press smoke',
          defaultChatEndpoint: 'openai-chat-completions',
          endpointConfigs: { 'openai-chat-completions': { baseUrl: 'http://127.0.0.1:1/v1' } },
          apiKeys: [{ id: 'smoke-key', key: 'smoke-key', isEnabled: true }]
        }
      }),
    providerId
  )
  expect(provider.status, await diagnostic('Create provider')).toBe(201)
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
  expect(enabled.status, await diagnostic('Enable provider')).toBe(200)
  const models = await page.evaluate(
    ({ providerId, modelId }) =>
      window.api.dataApi.request({
        id: `${providerId}-model`,
        method: 'POST',
        path: '/models',
        body: [{ providerId, modelId, endpointTypes: ['openai-chat-completions'] }]
      }),
    { providerId, modelId }
  )
  expect(models.status, await diagnostic('Create model')).toBe(201)
  const created = await page.evaluate(
    ({ name, model }) => window.api.ipcApi.request('ai.agent.create', { type: 'pi-durable', name, model }),
    { name: agentName, model: createUniqueModelId(providerId, modelId) }
  )
  expect(created, await diagnostic('Create agent')).toMatchObject({ ok: true })
  const agent = AgentEntitySchema.parse((created as { data: unknown }).data)

  const createSession = async (label: string) => {
    const name = `Long press ${label} ${stamp}`
    const response = await page.evaluate(
      ({ agentId, name }) =>
        window.api.dataApi.request({
          id: `session-${name}`,
          method: 'POST',
          path: '/agent-sessions',
          body: { agentId, name, workspace: { type: 'system' } }
        }),
      { agentId: agent.id, name }
    )
    expect(response.status, await diagnostic(`Create session ${label}`)).toBe(201)
    return AgentSessionEntitySchema.parse(response.data)
  }
  const sessionA = await createSession('A')
  const sessionB = await createSession('B')

  await page.reload()
  await selectSidebarApp(page, 'Work')
  await expect(view, await diagnostic('Open Work')).toBeVisible()
  const agentHeader = view.getByText(agentName, { exact: true }).first()
  await agentHeader.click()
  const rowA = rows.filter({ has: page.getByText(sessionA.name, { exact: true }) })
  const rowB = rows.filter({ has: page.getByText(sessionB.name, { exact: true }) })
  if (!(await rowB.isVisible())) {
    await agentHeader.hover()
    const groupHeader = view.getByRole('button', { name: agentName, exact: true }).first()
    await groupHeader.locator('..').getByRole('button', { name: 'Expand', exact: true }).click()
  }

  const expectSelection = async (selected: 'A' | 'B', step: string) => {
    await expect(selected === 'A' ? rowA : rowB, await diagnostic(step)).toHaveAttribute('aria-selected', 'true')
    await expect(selected === 'A' ? rowB : rowA, await diagnostic(step)).toHaveAttribute('aria-selected', 'false')
  }
  await rowB.click()
  await expectSelection('B', 'Select B before the first long press')

  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 })
  menuMode = await page.evaluate(() => window.api.preference.get('menu.presentation_mode'))

  const snapshot = async () => {
    const visibleOrder = await rows.filter({ visible: true }).evaluateAll((options) => options.map((row) => row.id))
    const response = await page.evaluate(
      (ids) =>
        window.api.dataApi.request({ id: 'long-press-order', method: 'GET', path: '/agent-sessions', params: { ids } }),
      [sessionA.id, sessionB.id]
    )
    expect(response.status, await diagnostic('Read session order and group')).toBe(200)
    const { items } = response.data as { items: unknown[] }
    const persisted = items.map((item) => {
      const { id, orderKey, groupId } = AgentSessionEntitySchema.parse(item)
      return { id, orderKey, groupId }
    })
    expect(persisted.map(({ id }) => id).sort(), await diagnostic('Read both seeded sessions')).toEqual(
      [sessionA.id, sessionB.id].sort()
    )
    return { visibleOrder, persisted }
  }
  const bounds = async (locator: Locator, step: string) => {
    const box = await locator.boundingBox()
    if (!box) throw new Error(await diagnostic(step))
    return box
  }
  const centerOfA = async () => {
    const box = await bounds(rowA, 'Find session A bounds')
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  }
  const expectHit = async (row: Locator, point: { x: number; y: number }, step: string) => {
    await expect
      .poll(() => row.evaluate((element, { x, y }) => element.contains(document.elementFromPoint(x, y)), point), {
        message: await diagnostic(step)
      })
      .toBe(true)
  }
  const longPressA = async () => {
    const point = await centerOfA()
    await expectHit(rowA, point, 'Long press must start on A')
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
    await page.waitForTimeout(700)
    await expect(menu, await diagnostic('Long press on A opens the menu')).toBeVisible({ timeout: 10_000 })
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: point.x + 26, y: point.y }] })
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  }

  try {
    const before = await snapshot()
    await longPressA()
    await page.keyboard.press('Escape')
    await expect(menu, await diagnostic('Escape closes the menu')).toBeHidden()
    await expectSelection('B', 'Escape keeps B selected')

    const pointA = await centerOfA()
    await expectHit(rowA, pointA, 'The first mouse click after Escape must hit A')
    await page.mouse.click(pointA.x, pointA.y, { button: 'left', clickCount: 1 })
    await expectSelection('A', 'The first mouse click after Escape selects A')

    await rowB.click()
    await expectSelection('B', 'Reset the selection to B before the second long press')

    const boxB = await bounds(rowB, 'Find session B bounds')
    const pointB = { x: boxB.x + boxB.width / 4, y: boxB.y + boxB.height / 2 }
    await expectHit(rowB, pointB, 'The outside-click coordinates hit B before the menu opens')
    await longPressA()
    const menuBox = await bounds(menu, 'Find the open menu bounds')
    expect(
      pointB.x < menuBox.x ||
        pointB.x >= menuBox.x + menuBox.width ||
        pointB.y < menuBox.y ||
        pointB.y >= menuBox.y + menuBox.height,
      await diagnostic('The click on B must be outside the menu')
    ).toBe(true)
    await page.mouse.click(pointB.x, pointB.y, { button: 'left', clickCount: 1 })
    await expect(menu, await diagnostic('The outside click on B closes the menu')).toBeHidden()

    const pointAAfterDismissal = await centerOfA()
    await expectHit(rowA, pointAAfterDismissal, 'The first mouse click after outside dismissal must hit A')
    await page.mouse.click(pointAAfterDismissal.x, pointAAfterDismissal.y, { button: 'left', clickCount: 1 })
    await expectSelection('A', 'The first mouse click after outside dismissal selects A')
    expect(
      await snapshot(),
      await diagnostic('Both gestures preserve visible order and stored orderKey/groupId')
    ).toEqual(before)
  } finally {
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false })
    await cdp.detach()
  }
})
