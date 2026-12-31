import type { Locator } from '@playwright/test'

import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { selectSidebarApp } from '../regression/helpers/navigation'
import { expect, test } from './fixtures/electron.fixture'
import { createSmokeAgent, createSmokeSession, deleteSmokeAgentPermanently } from './utils/agentConversation'

test('agent group drags show one insertion line and reorder cleanly', async ({ mainWindow }, testInfo) => {
  test.setTimeout(120_000)
  const shell = mainWindow.locator('[data-ui~="app.content"]')
  const onboarding = mainWindow.locator('[data-onboarding-language-select]')
  await expect(shell.or(onboarding).filter({ visible: true }).first()).toBeVisible({ timeout: 60000 })
  const previous = await mainWindow.evaluate(async () => ({
    language: await window.api.preference.get('app.language'),
    onboarding: await window.api.preference.get('app.onboarding.provider_setup.status'),
    displayMode: await window.api.preference.get('agent.session.display_mode'),
    privacyVersion: await window.api.preference.get('app.privacy.policy_version')
  }))
  const createdAgentIds: string[] = []

  try {
    await mainWindow.evaluate(async (privacyVersion) => {
      await window.api.preference.set('app.language', 'en-US')
      await window.api.preference.set('app.onboarding.provider_setup.status', 'skipped')
      await window.api.preference.set('agent.session.display_mode', 'agent')
      await window.api.preference.set('app.privacy.policy_version', privacyVersion)
    }, LATEST_PRIVACY_POLICY_VERSION)
    for (const letter of ['A', 'B', 'C']) {
      const agent = await createSmokeAgent(mainWindow, { name: `Agent ${letter}` })
      createdAgentIds.push(agent.id)
      await createSmokeSession(mainWindow, { agentId: agent.id, name: `Session ${letter}` })
    }
    await mainWindow.reload()
    await expect(shell.first()).toBeVisible({ timeout: 60000 })
    const acceptPrivacy = mainWindow.getByRole('button', { name: 'Accept and Continue', exact: true })
    if (await acceptPrivacy.isVisible()) await acceptPrivacy.click()
    await selectSidebarApp(mainWindow, 'Work')

    const list = mainWindow.getByTestId('resource-list-session').filter({ visible: true })
    await expect(list).toHaveCount(1)
    const namedButton = (name: string) => list.getByRole('button', { name, exact: true }).and(list.locator('button'))
    const header = (letter: string) => namedButton(`Agent ${letter}`)
    for (const letter of ['A', 'B', 'C']) {
      await expect(header(letter)).toBeVisible()
    }
    const orderedHeaders = list
      .getByRole('button', { name: /^Agent [ABC]$/ })
      .and(list.locator('button'))
      .getByText(/^Agent [ABC]$/, { exact: true })
    const expectOrder = async (letters: string[]) => {
      await expect(orderedHeaders).toHaveText(letters.map((letter) => `Agent ${letter}`))
    }
    const indicators = mainWindow.locator('[data-drop-indicator]')
    await expectOrder(['A', 'B', 'C'])
    await expect(indicators).toHaveCount(0)

    const dragTo = async (source: Locator, target: Locator) => {
      const sourceBox = await source.boundingBox()
      const targetBox = await target.boundingBox()
      if (!sourceBox || !targetBox) throw new Error('Drag headers must have visible bounding boxes')
      const start = { x: sourceBox.x + sourceBox.width / 2, y: sourceBox.y + sourceBox.height / 2 }
      const end = { x: targetBox.x + targetBox.width / 2, y: targetBox.y + targetBox.height / 2 }
      await mainWindow.mouse.move(start.x, start.y)
      await mainWindow.mouse.down()
      await mainWindow.mouse.move(start.x + 10, start.y)
      for (let step = 1; step <= 15; step++) {
        await mainWindow.mouse.move(
          start.x + 10 + ((end.x - start.x - 10) * step) / 15,
          start.y + ((end.y - start.y) * step) / 15
        )
        // Give the pointer sensor and collision measurement a frame between real input events.
        await mainWindow.waitForTimeout(20)
      }
    }
    const expectLineBetween = async (above: Locator, below: Locator) => {
      const box = await indicators.boundingBox()
      const aboveBox = await above.boundingBox()
      const belowBox = await below.boundingBox()
      if (!box || !aboveBox || !belowBox) throw new Error('indicator and headers must be laid out')
      expect(box.y).toBeGreaterThan(aboveBox.y + aboveBox.height - 2)
      expect(box.y + box.height).toBeLessThan(belowBox.y + 2)
    }
    const screenshot = async (filename: string) => {
      const output = testInfo.outputPath(filename)
      await mainWindow.bringToFront()
      await mainWindow.waitForTimeout(250)
      await mainWindow.screenshot({ path: output })
      await testInfo.attach(filename, { path: output, contentType: 'image/png' })
    }

    try {
      await dragTo(header('A'), header('B'))
      await expect(indicators).toHaveCount(1)
      await expect(indicators).toHaveAttribute('data-drop-indicator', 'after')
      await expect(indicators).toBeVisible()
      await expectLineBetween(header('B'), header('C'))
      await screenshot('session-list-drag-after.png')
    } finally {
      await mainWindow.mouse.up()
    }
    await expect(indicators).toHaveCount(0)
    await expectOrder(['B', 'A', 'C'])

    try {
      await dragTo(header('C'), header('B'))
      await expect(indicators).toHaveCount(1)
      await expect(indicators).toHaveAttribute('data-drop-indicator', 'before')
      await expect(indicators).toBeVisible()
      const indicatorBox = await indicators.boundingBox()
      const listBox = await list.boundingBox()
      const belowBox = await header('B').boundingBox()
      if (!indicatorBox || !listBox || !belowBox) throw new Error('indicator, list, and header must be laid out')
      expect(indicatorBox.y).toBeGreaterThanOrEqual(listBox.y - 2)
      expect(indicatorBox.y + indicatorBox.height).toBeLessThanOrEqual(belowBox.y + 2)
      await screenshot('session-list-drag-before.png')
    } finally {
      await mainWindow.mouse.up()
    }
    await expect(indicators).toHaveCount(0)
    await expectOrder(['C', 'B', 'A'])
  } finally {
    for (const agentId of createdAgentIds) {
      await deleteSmokeAgentPermanently(mainWindow, agentId).catch(() => {})
    }
    await mainWindow.evaluate(async (values) => {
      await window.api.preference.set('app.language', values.language)
      await window.api.preference.set('app.onboarding.provider_setup.status', values.onboarding)
      await window.api.preference.set('agent.session.display_mode', values.displayMode)
      await window.api.preference.set('app.privacy.policy_version', values.privacyVersion)
    }, previous)
  }
})
