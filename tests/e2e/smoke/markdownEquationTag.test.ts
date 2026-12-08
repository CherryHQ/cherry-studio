import { LATEST_PRIVACY_POLICY_VERSION } from '@shared/utils/constants'

import { selectSidebarApp } from '../regression/helpers/navigation'
import { expect, test } from './fixtures/electron.fixture'
import { uiLocator } from './utils/uiLocator'

test('numbered display math leaves a readable gap from the equation', async ({ mainWindow: page }) => {
  await page.evaluate(async (policyVersion) => {
    await window.api.preference.setMultiple({
      'app.language': 'en-US',
      'app.privacy.policy_version': policyVersion,
      'app.onboarding.provider_setup.status': 'skipped',
      'topic.tab.display_mode': 'time'
    })
  }, LATEST_PRIVACY_POLICY_VERSION)

  const topicName = 'Equation numbering regression'
  await page.evaluate(async (name) => {
    const assistant = await window.api.dataApi.request({
      id: crypto.randomUUID(),
      method: 'POST',
      path: '/assistants',
      body: { name: 'Equation fixture assistant' }
    })
    if (assistant.status !== 201) throw new Error(JSON.stringify(assistant))
    const { id: assistantId } = assistant.data as { id: string }
    const topic = await window.api.dataApi.request({
      id: crypto.randomUUID(),
      method: 'POST',
      path: '/topics',
      body: { name, assistantId }
    })
    if (topic.status !== 201) throw new Error(JSON.stringify(topic))
    const { id } = topic.data as { id: string }
    const message = await window.api.dataApi.request({
      id: crypto.randomUUID(),
      method: 'POST',
      path: `/topics/${id}/messages`,
      body: {
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: '$$\nE = mc^2 \\tag{2}\n$$' }] }
      }
    })
    if (message.status !== 201) throw new Error(JSON.stringify(message))
  }, topicName)

  await page.reload()
  await selectSidebarApp(page, 'Chat')
  await uiLocator(page, 'chat.topic-list')
    .filter({ visible: true })
    .getByTestId('topic-list-row')
    .filter({ hasText: topicName })
    .click()

  const equation = page.locator('[data-ui~="chat.view"]:visible .katex-display:visible').first()
  const number = equation.locator('.katex-html > .tag')
  await expect(number).toHaveText('(2)')
  await expect(number).toBeVisible()
  await page.evaluate(() => document.fonts.ready.then(() => undefined))

  // Measure the rendered boxes so a present-but-overlapping label still fails.
  await expect
    .poll(() =>
      equation.evaluate((root) => {
        const tag = root.querySelector('.katex-html > .tag')?.getBoundingClientRect()
        const body = Array.from(root.querySelectorAll('.katex-html > .base'), (part) => part.getBoundingClientRect())
        if (!tag || !body.some((box) => box.top < tag.bottom && box.bottom > tag.top)) return 0
        return tag.left - Math.max(...body.map((box) => box.right))
      })
    )
    .toBeGreaterThan(0)
})
