import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { expect, test } from './fixtures/electron.fixture'

const endpoint = 'openai-chat-completions'

test('terminal Find and the first-run right-dock guide both receive pointer input', async ({
  electronApp,
  mainWindow
}, testInfo) => {
  const sessionId = await mainWindow.evaluate(
    async ({ privacyVersion, endpoint }) => {
      const succeeded = (reply: unknown): reply is { ok: true } =>
        typeof reply === 'object' && reply !== null && 'ok' in reply && reply.ok === true
      const readId = (value: unknown) => {
        if (typeof value !== 'object' || value === null || !('id' in value) || typeof value.id !== 'string') {
          throw new Error('Missing ID in setup response')
        }
        return value.id
      }
      await window.api.preference.setMultiple({
        'app.privacy.policy_version': privacyVersion,
        'app.onboarding.provider_setup.status': 'skipped',
        'app.language': 'en-US'
      })
      const providerId = 'offline-dock-guide-test'
      const provider = await window.api.dataApi.request({
        id: crypto.randomUUID(),
        method: 'POST',
        path: '/providers',
        body: {
          providerId,
          name: 'Offline Dock Guide Test',
          defaultChatEndpoint: endpoint,
          endpointConfigs: { [endpoint]: { baseUrl: 'http://127.0.0.1:1/v1' } },
          apiKeys: [{ id: 'unused', key: 'unused', isEnabled: true }]
        }
      })
      if (provider.status !== 201) throw new Error(`Provider setup failed: ${provider.status}`)
      const enabled = await window.api.dataApi.request({
        id: crypto.randomUUID(),
        method: 'PATCH',
        path: `/providers/${providerId}`,
        body: { isEnabled: true }
      })
      if (enabled.status !== 200) throw new Error(`Provider enable failed: ${enabled.status}`)
      const models = await window.api.dataApi.request({
        id: crypto.randomUUID(),
        method: 'POST',
        path: '/models',
        body: [{ providerId, modelId: 'offline', endpointTypes: [endpoint] }]
      })
      if (models.status !== 201) throw new Error(`Model setup failed: ${models.status}`)
      const created = await window.api.ipcApi.request('ai.agent.create', {
        type: 'pi-durable',
        name: 'Dock Guide Test',
        model: `${providerId}::offline`,
        instructions: 'Reply briefly.'
      })
      if (!succeeded(created) || !('data' in created)) throw new Error('Agent setup failed')
      const agentId = readId(created.data)
      const session = await window.api.dataApi.request({
        id: crypto.randomUUID(),
        method: 'POST',
        path: '/agent-sessions',
        body: { agentId, name: 'Terminal Find', workspace: { type: 'system' } }
      })
      if (session.status !== 201) throw new Error(`Session setup failed: ${session.status}`)
      const sessionId = readId(session.data)
      const opened = await window.api.ipcApi.request('tab.detach', {
        id: crypto.randomUUID(),
        url: `/app/agents?sessionId=${encodeURIComponent(sessionId)}`,
        title: 'Terminal Find',
        type: 'route'
      })
      if (!succeeded(opened)) throw new Error('Workbench window failed to open')
      return sessionId
    },
    { privacyVersion: LATEST_PRIVACY_POLICY_VERSION, endpoint }
  )
  expect(sessionId).toBeTruthy()
  const detached = () => electronApp.windows().find((page) => page.url().includes('/windows/subWindow/'))
  await expect.poll(() => Boolean(detached())).toBe(true)
  const page = detached()!
  const win = await electronApp.browserWindow(page)
  await win.evaluate((window) => {
    window.unmaximize()
    window.setContentSize(1280, 800)
  })
  await page.getByTestId('agent-workbench-toggle').click()
  await page.getByTestId('workbench-tool-tile-terminal').click()
  const hint = page.getByTestId('workbench-terminal-dock-hint')
  const term = page.getByRole('region', { name: 'Terminal', exact: true })
  const terminalInput = term.getByRole('textbox', { name: 'Terminal input' })
  await expect(hint).toBeVisible()
  await terminalInput.focus()
  await page.keyboard.press('ControlOrMeta+f')
  const bar = page.getByRole('search', { name: 'Entire terminal' })
  const input = bar.getByRole('textbox')
  await expect(input).toBeFocused()
  const dismiss = hint.getByRole('button', { name: 'Dismiss', exact: true })
  const move = hint.getByRole('button', { name: 'Move tab to bottom', exact: true })

  const checkGeometry = expect.configure({ soft: true })
  let geometryIsClear = true
  for (const size of [
    [1280, 800],
    [1040, 680]
  ] as const) {
    await win.evaluate((window, size) => window.setContentSize(...size), size)
    await expect.poll(() => page.evaluate(() => [innerWidth, innerHeight])).toEqual(size)
    const widthLabel = size.join('x')
    const pointerHits = () =>
      input.evaluate((field) => {
        const { x, y, width, height } = field.getBoundingClientRect()
        return [5, 25, 50, 75, 93].map((percent) => {
          const hit = document.elementFromPoint(x + (width * percent) / 100, y + height / 2)
          return {
            percent,
            reachesInput: hit === field,
            interceptedByGuide: Boolean(hit?.closest('[data-testid="workbench-terminal-dock-hint"]'))
          }
        })
      })
    await checkGeometry
      .poll(async () => (await pointerHits()).filter((hit) => !hit.reachesInput), {
        message: `Terminal Find receives pointer input at ${widthLabel}`,
        timeout: 3000
      })
      .toEqual([])
    const hits = await pointerHits()
    await testInfo.attach(`terminal-find-hit-test-${widthLabel}`, {
      body: JSON.stringify(hits, null, 2),
      contentType: 'application/json'
    })
    const screenshot = testInfo.outputPath(`terminal-find-${widthLabel}.png`)
    await page.screenshot({ path: screenshot, animations: 'disabled' })
    await testInfo.attach(`terminal-find-${widthLabel}`, { path: screenshot, contentType: 'image/png' })
    if (hits.some((hit) => !hit.reachesInput)) {
      geometryIsClear = false
      continue // Collect both sizes on the baseline without trying to click a covered field.
    }
    // Trial clicks use real event hit-testing without dismissing or moving the terminal.
    await move.click({ trial: true })
    await dismiss.click({ trial: true })
  }
  if (!geometryIsClear) return // The soft geometry assertion already recorded the failure.
  await input.click()
  await page.keyboard.type('dock')
  await expect(input).toHaveValue('dock')
  await dismiss.click()
  await expect(hint).toBeHidden()
  await expect(input).toHaveValue('dock')
})
