import type { Locator } from '@playwright/test'

import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { expect, test } from './fixtures/electron.fixture'
import { deleteSmokeAgentPermanently, openAgentSessionRow, seedAgentConversation } from './utils/agentConversation'

// Playwright visibility alone accepts opacity: 0, including transparent ancestors.
async function expectPainted(control: Locator) {
  await expect(control).toBeVisible()
  await expect
    .poll(() =>
      control.evaluate((element) => {
        let opacity = 1
        for (let current: Element | null = element; current; current = current.parentElement) {
          opacity *= Number(getComputedStyle(current).opacity)
        }
        return opacity
      })
    )
    .toBe(1)
}

test('message and conversation actions remain usable without hover', async ({ mainWindow }) => {
  const sessionName = `Touch actions ${Date.now()}`
  const question = 'Touch action regression question'
  const historicalAnswer = 'Historical answer for touch actions'
  const preferences = await mainWindow.evaluate(async (policyVersion) => {
    const previous = {
      'app.privacy.policy_version': await window.api.preference.get('app.privacy.policy_version'),
      'app.language': await window.api.preference.get('app.language'),
      'app.onboarding.provider_setup.status': await window.api.preference.get('app.onboarding.provider_setup.status'),
      'chat.message.style': await window.api.preference.get('chat.message.style'),
      'agent.session.display_mode': await window.api.preference.get('agent.session.display_mode')
    }
    await window.api.preference.setMultiple({
      'app.privacy.policy_version': policyVersion,
      'app.language': 'en-US',
      'app.onboarding.provider_setup.status': 'skipped',
      'chat.message.style': 'plain',
      'agent.session.display_mode': 'time'
    })
    return previous
  }, LATEST_PRIVACY_POLICY_VERSION)
  const { agentId } = await seedAgentConversation(mainWindow, {
    agent: { name: sessionName },
    conversations: [
      {
        name: sessionName,
        activeSourceId: 'm3',
        messages: [
          { sourceId: 'm0', role: 'user', parts: [{ type: 'text', text: question }] },
          {
            sourceId: 'm1',
            parentSourceId: 'm0',
            role: 'assistant',
            parts: [{ type: 'text', text: historicalAnswer }]
          },
          { sourceId: 'm2', parentSourceId: 'm1', role: 'user', parts: [{ type: 'text', text: 'Follow-up question' }] },
          { sourceId: 'm3', parentSourceId: 'm2', role: 'assistant', parts: [{ type: 'text', text: 'Latest answer' }] }
        ]
      }
    ]
  })
  const cdp = await mainWindow.context().newCDPSession(mainWindow)
  const tap = async (control: Locator) => {
    await expectPainted(control)
    await control.scrollIntoViewIfNeeded()
    const bounds = await control.boundingBox()
    if (!bounds) throw new Error('Touch target has no bounds')
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }]
    })
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  }

  try {
    await mainWindow.reload()
    await mainWindow.getByRole('button', { name: 'Work', exact: true }).first().click()
    await openAgentSessionRow(mainWindow, sessionName, sessionName)
    const row = mainWindow.getByTestId('agent-session-row').filter({ hasText: sessionName }).first()
    await expect(mainWindow.getByRole('region', { name: 'Messages', exact: true })).toContainText(question)

    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 })
    expect(await mainWindow.evaluate(() => matchMedia('(hover: none)').matches)).toBe(true)
    await mainWindow.mouse.move(1, 1)

    for (const style of ['plain', 'bubble'] as const) {
      await mainWindow.evaluate((style) => window.api.preference.set('chat.message.style', style), style)
      const message = mainWindow.locator('[data-ui~="chat.message"]').filter({ hasText: question }).first()
      const copy = message.getByRole('button', { name: 'Copy', exact: true })
      await tap(copy)
      await expect.poll(() => mainWindow.evaluate(() => navigator.clipboard.readText())).toBe(question)

      const answer = mainWindow.locator('[data-ui~="chat.message"]').filter({ hasText: historicalAnswer }).first()
      const more = answer.getByRole('button', { name: 'More actions', exact: true })
      await tap(more)
      await expect(mainWindow.getByRole('menu')).toBeVisible()
      await mainWindow.keyboard.press('Escape')
    }

    const pin = row.getByRole('button', { name: 'Pin task', exact: true })
    await expectPainted(pin)
    await expect(pin).toHaveCSS('pointer-events', 'auto')
    await tap(pin)
    const unpin = row.getByRole('button', { name: 'Unpin task', exact: true })
    await tap(unpin)
    await expect(pin).toBeVisible()

    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false })
    expect(await mainWindow.evaluate(() => matchMedia('(hover: hover)').matches)).toBe(true)
    await mainWindow.mouse.move(1, 1)
    await mainWindow
      .locator('[data-ui~="chat.composer"] [contenteditable="true"]')
      .filter({ visible: true })
      .first()
      .focus()
    await expect(pin).toHaveCSS('opacity', '0')
    await row.hover()
    await expectPainted(pin)
    await mainWindow.mouse.move(1, 1)
    await row.focus()
    await mainWindow.keyboard.press('Tab')
    await expect(pin).toBeFocused()
    await expectPainted(pin)
    await mainWindow.keyboard.press('Enter')
    await expect(unpin).toBeVisible()
  } finally {
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false })
    await cdp.detach()
    try {
      await deleteSmokeAgentPermanently(mainWindow, agentId)
    } finally {
      await mainWindow.evaluate((values) => window.api.preference.setMultiple(values), preferences)
    }
  }
})
