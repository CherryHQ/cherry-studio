import { LATEST_PRIVACY_POLICY_VERSION } from '@shared/utils/constants'

import { selectSidebarApp } from '../regression/helpers/navigation'
import { expect, test } from './fixtures/electron.fixture'
import { deleteSmokeAgentPermanently, openAgentSessionRow, seedAgentConversation } from './utils/agentConversation'

test('numbered display math leaves a readable gap from the equation', async ({ mainWindow: page }) => {
  await page.evaluate(async (policyVersion) => {
    await window.api.preference.setMultiple({
      'app.language': 'en-US',
      'app.privacy.policy_version': policyVersion,
      'app.onboarding.provider_setup.status': 'skipped',
      'agent.session.display_mode': 'time'
    })
  }, LATEST_PRIVACY_POLICY_VERSION)

  const sessionName = 'Equation numbering regression'
  let agentId: string | undefined

  try {
    const seeded = await seedAgentConversation(page, {
      agent: { name: 'Equation fixture agent' },
      conversations: [
        {
          name: sessionName,
          activeSourceId: 'm0',
          messages: [
            {
              sourceId: 'm0',
              role: 'assistant',
              parts: [{ type: 'text', text: '$$\nE = mc^2 \\tag{2}\n$$' }]
            }
          ]
        }
      ]
    })
    agentId = seeded.agentId

    await page.reload()
    await selectSidebarApp(page, 'Work')
    await openAgentSessionRow(page, sessionName, 'Equation fixture agent')

    const equation = page.locator('[data-ui~="agent.view"]:visible .katex-display:visible').first()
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
  } finally {
    if (agentId) await deleteSmokeAgentPermanently(page, agentId).catch(() => {})
  }
})
