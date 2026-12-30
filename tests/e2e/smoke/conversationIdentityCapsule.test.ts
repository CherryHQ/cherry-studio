import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { selectSidebarApp } from '../regression/navigation'
import { expect, test } from './fixtures/electron.fixture'
import { uiLocator } from './utils/uiLocator'

const CAPSULE = '[data-ui~="chat.identity-capsule"]'
const TOP_BAR = '[data-conversation-shell-topbar]'
const TOP_BAR_CONTROLS = '[data-conversation-topbar-controls]'

test('top bar names the assistant and conversation in a capsule while bubble messages hide their headers', async ({
  mainWindow: page
}, testInfo) => {
  test.setTimeout(120_000)
  const assistantName = 'Capsule Assistant'
  const namedTitle = 'Capsule conversation Alpha'
  const clippedTitle =
    'Capsule conversation with a deliberately long title that cannot fit in the capsule and gets clipped'
  const answer = 'Capsule answer whose bubble does not name its author'

  await page.evaluate(async (policyVersion) => {
    await window.api.preference.setMultiple({
      'app.language': 'en-US',
      'app.privacy.policy_version': policyVersion,
      'app.privacy.data_collection.enabled': false,
      'app.onboarding.provider_setup.status': 'skipped',
      'feature.quick_assistant.enabled': false,
      'feature.selection.enabled': false,
      'chat.message.style': 'bubble',
      'chat.message.show_header': false,
      'topic.tab.display_mode': 'assistant'
    })
  }, LATEST_PRIVACY_POLICY_VERSION)

  const topicIds = await page.evaluate(
    async ({ assistantName, namedTitle, clippedTitle, answer }) => {
      const create = async (path: string, body: Record<string, unknown>) => {
        const response = await window.api.dataApi.request({ id: crypto.randomUUID(), method: 'POST', path, body })
        if (response.error) throw new Error(`Seeding ${path} failed: ${response.error.message}`)
        return (response.data as { id: string }).id
      }
      const assistantId = await create('/assistants', { name: assistantName, emoji: '🤖' })
      const named = await create('/topics', { name: namedTitle, assistantId })
      await create(`/topics/${named}/messages`, {
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: answer }] }
      })
      return {
        named,
        // A topic without a name has nothing to add to the capsule.
        untitled: await create('/topics', { assistantId }),
        clipped: await create('/topics', { name: clippedTitle, assistantId })
      }
    },
    { assistantName, namedTitle, clippedTitle, answer }
  )

  await page.reload()
  await selectSidebarApp(page, 'Chat')
  const chatView = uiLocator(page, 'chat.view').filter({ visible: true })
  const topicList = uiLocator(page, 'chat.topic-list').filter({ visible: true })
  const capsule = page.locator(CAPSULE)
  // An inactive/hidden view can keep its own capsule in the DOM, so presence is asserted on the visible one.
  const capsuleInView = capsule.filter({ visible: true })
  const capsuleButton = capsuleInView.getByRole('button').filter({ hasText: assistantName })
  const controls = chatView.locator(TOP_BAR_CONTROLS)
  const answerMessage = page.locator('[data-ui~="chat.message"]').filter({ hasText: answer }).first()
  // The author is named in the message header, which renders only while that header is shown.
  const answerAuthor = answerMessage.getByText(assistantName, { exact: true })
  const tooltip = page.getByRole('tooltip')
  const messageList = uiLocator(page, 'chat.message-list').filter({ visible: true }).first()
  // A hover tooltip only closes once a pointer move lands outside the grace area around the capsule,
  // so walk the pointer into the message area in steps instead of teleporting it in one jump.
  const leaveCapsule = async () => {
    const box = await messageList.boundingBox()
    if (!box) throw new Error('chat.message-list is not visible, cannot move the pointer off the capsule')
    await page.mouse.move(box.x + box.width / 2, box.y + box.height - 24, { steps: 10 })
  }

  const groupHeader = topicList.getByRole('button', { name: assistantName, exact: true })
  const openTopic = async (topicId: string) => {
    const row = topicList.getByTestId('topic-list-row').and(page.locator(`[id="resource-list-option-${topicId}"]`))
    // Assistant grouping starts collapsed, and the group header is the button named after the assistant.
    await expect(groupHeader).toBeVisible()
    if (!(await row.isVisible())) await groupHeader.click()
    await row.click()
  }

  await openTopic(topicIds.named)
  // Bubble messages without headers leave the author unstated, so the top bar names them instead.
  await expect(capsuleInView).toHaveCount(1)
  await expect(chatView.locator(`${TOP_BAR} ${CAPSULE}`).filter({ visible: true })).toBeVisible()
  await expect(capsuleInView).toContainText(assistantName)
  await expect(capsuleInView).toContainText(namedTitle)
  await expect(capsuleButton).toBeVisible()
  await expect(answerAuthor).toHaveCount(0)
  await expect(controls).toBeAttached()
  await expect(controls).not.toContainText(namedTitle)

  // The top bar omits the duplicated topic title while the conversation sidebar is open, so close the
  // sidebar before asserting that the top bar takes the title back once the capsule steps aside.
  const hideSidebar = chatView.getByRole('button', { name: 'Hide Sidebar', exact: true }).filter({ visible: true })
  const showSidebar = chatView.getByRole('button', { name: 'Show Sidebar', exact: true }).filter({ visible: true })
  await hideSidebar.click()
  await expect(showSidebar).toBeVisible()

  // Once messages show who wrote them, the capsule steps aside and the regular controls return.
  // In assistant-grouped chat the top bar only regains the topic title; the assistant name is in each message header.
  await page.evaluate(() => window.api.preference.set('chat.message.show_header', true))
  await expect(answerAuthor).toBeVisible()
  await expect(capsuleInView).toHaveCount(0)
  await expect(controls).toContainText(namedTitle)

  await page.evaluate(() => window.api.preference.set('chat.message.show_header', false))
  await expect(answerAuthor).toHaveCount(0)
  await expect(capsuleInView).toHaveCount(1)
  await expect(controls).not.toContainText(namedTitle)

  // Plain messages always carry their header, so the capsule must not survive the style change.
  await page.evaluate(() => window.api.preference.set('chat.message.style', 'plain'))
  await expect(answerAuthor).toBeVisible()
  await expect(capsuleInView).toHaveCount(0)
  await expect(controls).toContainText(namedTitle)

  await page.evaluate(() => window.api.preference.set('chat.message.style', 'bubble'))
  await expect(answerAuthor).toHaveCount(0)
  await expect(capsuleInView).toHaveCount(1)
  await expect(capsuleInView).toContainText(namedTitle)
  await expect(controls).not.toContainText(namedTitle)

  await showSidebar.click()
  await expect(hideSidebar).toBeVisible()

  await openTopic(topicIds.untitled)
  await expect(capsuleInView).not.toContainText(namedTitle)
  await expect(capsuleInView).toContainText(assistantName)
  await expect(capsuleInView).not.toContainText('New Chat')
  expect(await capsuleInView.textContent()).toBe(await capsuleButton.textContent())

  // Clipped text is announced by a tooltip on hover.
  await openTopic(topicIds.clipped)
  const clippedLabel = capsuleInView.getByText(clippedTitle, { exact: true })
  await expect(clippedLabel).toBeVisible()
  expect(await clippedLabel.evaluate((element) => element.scrollWidth > element.clientWidth + 1)).toBe(true)
  await capsuleInView.hover()
  const clippedTooltip = tooltip.filter({ hasText: clippedTitle })
  await expect(clippedTooltip).toBeVisible()
  await expect(clippedTooltip).toContainText(assistantName)
  await leaveCapsule()
  await expect(clippedTooltip).toHaveCount(0)

  // Readable text keeps the tooltip closed, even on hover: the capsule advertises no tooltip description.
  await openTopic(topicIds.named)
  await expect(capsuleInView).toContainText(namedTitle)
  await expect(capsuleInView).not.toContainText(clippedTitle)
  await capsuleInView.hover()
  await expect(capsuleInView).toHaveAccessibleDescription('')
  await expect(tooltip).toHaveCount(0)
  await leaveCapsule()

  // Beside the time list the capsule names only the assistant.
  await page.evaluate(() => window.api.preference.set('topic.tab.display_mode', 'time'))
  await expect(capsuleInView).not.toContainText(namedTitle)
  await expect(capsuleInView).toContainText(assistantName)

  await page.evaluate(() => window.api.preference.set('topic.tab.display_mode', 'assistant'))
  await expect(capsuleInView).toContainText(namedTitle)
  await expect(capsuleButton).toHaveAttribute('aria-label', `Edit Assistant: ${assistantName}`)
  await capsuleButton.click()
  const dialog = page.getByRole('dialog', { name: 'Edit Assistant', exact: true })
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(capsuleInView).toContainText(namedTitle)

  const screenshot = testInfo.outputPath('conversation-identity-capsule.png')
  await page.screenshot({ path: screenshot })
  await testInfo.attach('conversation-identity-capsule', { path: screenshot, contentType: 'image/png' })
})
