import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { selectSidebarApp } from '../regression/helpers/navigation'
import { expect, test } from './fixtures/electron.fixture'

test('expanded assistant lists preserve scrolling and keyboard access through both viewports', async ({
  mainWindow
}) => {
  test.setTimeout(120_000)
  const shell = mainWindow.locator('[data-ui~="app.content"]')
  const onboarding = mainWindow.locator('[data-onboarding-language-select]')
  await expect(shell.or(onboarding).filter({ visible: true }).first()).toBeVisible({ timeout: 60000 })

  const assistantIds = await mainWindow.evaluate(async (privacyVersion) => {
    await window.api.preference.set('app.language', 'en-US')
    await window.api.preference.set('app.onboarding.provider_setup.status', 'skipped')
    await window.api.preference.set('app.privacy.policy_version', privacyVersion)
    await window.api.preference.set('topic.tab.display_mode', 'assistant')
    await window.api.preference.set('assistant.tab.sort_type', 'list')
    await window.api.preference.set('chat.topics.sort', { by: 'orderKey' })
    const create = async (path: string, body: Record<string, string>) => {
      const response = await window.api.dataApi.request({ id: crypto.randomUUID(), method: 'POST', path, body })
      const entity = response.data as { id?: string } | undefined
      if (response.status !== 201 || !entity?.id) throw new Error(`Seed ${path} failed: ${JSON.stringify(response)}`)
      return entity.id
    }
    const ids: Record<string, string> = {}
    for (const letter of ['A', 'B']) {
      const assistantId = await create('/assistants', { name: `Scroll assistant ${letter}` })
      ids[letter] = assistantId
      for (let start = 1; start <= 220; start += 10) {
        await Promise.all(
          Array.from({ length: 10 }, (_, index) =>
            create('/topics', {
              assistantId,
              name: `Scroll ${letter} ${String(start + index).padStart(3, '0')}`
            })
          )
        )
      }
    }
    for (let index = 1; index <= 20; index++) {
      await create('/assistants', { name: `Scroll filler ${String(index).padStart(2, '0')}` })
    }
    return ids
  }, LATEST_PRIVACY_POLICY_VERSION)

  await mainWindow.reload()
  await expect(shell.first()).toBeVisible({ timeout: 60000 })
  const acceptPrivacy = mainWindow.getByRole('button', { name: 'Accept and Continue', exact: true })
  if (await acceptPrivacy.isVisible()) await acceptPrivacy.click()
  await selectSidebarApp(mainWindow, 'Chat')

  const list = mainWindow.locator('[data-ui~="chat.topic-list"]:visible')
  const outer = list.getByRole('listbox')
  for (const letter of ['A', 'B']) {
    const header = list
      .locator('[data-ui~="chat.group-header"][data-slot="context-menu-trigger"]')
      .filter({ hasText: `Scroll assistant ${letter}` })
    const chevron = header.locator('button[aria-label="Expand"], button[aria-label="Collapse"]')
    if ((await chevron.getAttribute('aria-expanded')) === 'false') {
      await header.hover()
      await chevron.click()
    }
  }
  await list.getByRole('button', { name: 'Show more', exact: true }).first().click()
  await list.getByRole('button', { name: 'Show more', exact: true }).first().click()
  const groupA = list.getByRole('group', { name: 'Scroll assistant A' })
  const groupB = list.getByRole('group', { name: 'Scroll assistant B' })
  await expect(groupA).toHaveCount(1)
  await expect(groupB).toHaveCount(1)

  const beforeB = await groupB.evaluate((element) => element.scrollTop)
  await groupA.evaluate((element) => {
    element.scrollTop = 1200
  })
  await expect.poll(() => groupA.evaluate((element) => element.scrollTop)).toBe(1200)
  expect(await groupB.evaluate((element) => element.scrollTop)).toBe(beforeB)
  await groupB.evaluate((element) => {
    element.scrollTop = 2400
  })
  await expect.poll(() => groupB.evaluate((element) => element.scrollTop)).toBe(2400)
  expect(await groupA.evaluate((element) => element.scrollTop)).toBe(1200)
  expect(beforeB).not.toBe(2400)
  await expect.poll(() => groupA.locator('[role="option"]').count()).toBeGreaterThan(0)
  await expect.poll(() => groupB.locator('[role="option"]').count()).toBeGreaterThan(0)
  await expect.poll(() => groupA.locator('[role="option"]').count()).toBeLessThan(50)
  await expect.poll(() => groupB.locator('[role="option"]').count()).toBeLessThan(50)

  await outer.evaluate((element) => {
    element.scrollTop = element.scrollHeight
  })
  await expect(groupA).toHaveCount(0)
  await expect(groupB).toHaveCount(0)
  await outer.evaluate((element) => {
    element.scrollTop = 0
  })
  await expect(groupA).toHaveCount(1)
  await expect(groupB).toHaveCount(1)
  await expect.poll(() => groupA.evaluate((element) => element.scrollTop)).toBe(1200)
  await expect.poll(() => groupB.evaluate((element) => element.scrollTop)).toBe(2400)

  const visibleActiveName = () =>
    outer.evaluate((element) => {
      const id = element.getAttribute('aria-activedescendant')
      const row = id ? document.getElementById(id) : null
      const inner = row?.closest('[role="group"]')
      if (!row || !inner) return null
      const target = row.getBoundingClientRect()
      const outerBounds = element.getBoundingClientRect()
      const innerBounds = inner.getBoundingClientRect()
      return target.top >= Math.max(outerBounds.top, innerBounds.top) - 1 &&
        target.bottom <= Math.min(outerBounds.bottom, innerBounds.bottom) + 1
        ? row.textContent
        : null
    })
  await outer.focus()
  await outer.press('Home')
  await expect.poll(visibleActiveName).toBe('Scroll A 220')
  for (let number = 219; number >= 215; number--) {
    await outer.press('ArrowDown')
    await expect.poll(visibleActiveName).toBe(`Scroll A ${number}`)
  }
  await outer.evaluate((element) => {
    element.scrollTop = 120
  })
  await expect.poll(visibleActiveName).toBe('Scroll A 215')
  await outer.press('ArrowDown')
  await expect.poll(visibleActiveName).toBe('Scroll A 214')
  expect(await outer.evaluate((element) => element.scrollTop)).toBe(120)

  await outer.evaluate((element) => {
    element.parentElement!.style.maxHeight = '100px'
  })
  await expect.poll(() => outer.evaluate((element) => element.clientHeight)).toBe(100)
  await expect.poll(() => groupA.evaluate((element) => element.clientHeight)).toBeLessThanOrEqual(100)
  await outer.focus()
  await outer.press('End')
  await expect.poll(visibleActiveName).toBe('Scroll B 001')
  await outer.press('ArrowUp')
  await expect.poll(visibleActiveName).toBe('Scroll B 002')
  await outer.press('Home')
  await expect.poll(visibleActiveName).toBe('Scroll A 220')

  await outer.evaluate((element) => {
    element.parentElement!.style.maxHeight = ''
    element.scrollTop = 0
  })
  await expect(groupA).toHaveCount(1)
  await groupA.evaluate((element) => {
    element.scrollTop = 1200
  })
  await expect.poll(() => groupA.evaluate((element) => element.scrollTop)).toBe(1200)
  const getVisibleNames = () =>
    groupA.evaluate((element) => {
      const bounds = element.getBoundingClientRect()
      return Array.from(element.querySelectorAll('[role="option"]'))
        .filter((row) => {
          const rect = row.getBoundingClientRect()
          return rect.top >= bounds.top && rect.bottom <= bounds.bottom
        })
        .map((row) => row.textContent ?? '')
    })
  await expect.poll(async () => (await getVisibleNames()).length).toBeGreaterThan(4)
  const [sourceName, neighborName] = (await getVisibleNames()).slice(2, 4)
  const source = groupA.locator('[role="option"]').filter({ hasText: sourceName })
  const draggable = source.locator('xpath=ancestor::*[@data-ui="ui.row-shell"][1]')
  await draggable.focus()
  await draggable.press('Space')
  await expect(draggable).toHaveAttribute('aria-grabbed', 'true')
  expect(await groupA.evaluate((element) => element.scrollTop)).toBe(1200)
  await draggable.press('ArrowDown')
  await expect(list.locator('[data-drop-indicator]')).toHaveCount(1)
  await draggable.press('Space')
  await expect
    .poll(async () => {
      const names = await groupA.locator('[role="option"]').allTextContents()
      return names.indexOf(sourceName) > names.indexOf(neighborName) && names.includes(neighborName)
    })
    .toBe(true)

  const sourceBox = await source.boundingBox()
  const groupBox = await groupA.boundingBox()
  if (!sourceBox || !groupBox) throw new Error('Drag source and group need visible bounds')
  const start = { x: sourceBox.x + sourceBox.width / 2, y: sourceBox.y + sourceBox.height / 2 }
  await mainWindow.mouse.move(start.x, start.y)
  await mainWindow.mouse.down()
  try {
    await mainWindow.mouse.move(start.x, start.y + 12)
    await expect(list.locator('[data-dragging="true"]')).toHaveCount(1)
    await mainWindow.mouse.move(start.x, groupBox.y + groupBox.height - 4)
    await expect.poll(() => groupA.evaluate((element) => element.scrollTop)).toBeGreaterThan(1650)
    await expect(source).toHaveCount(1)
    await expect(groupA.locator('[data-drop-indicator]')).toHaveCount(1)
    await mainWindow.keyboard.press('Escape')
  } finally {
    await mainWindow.mouse.up()
  }

  await outer.evaluate((element) => {
    element.scrollTop = 0
  })
  await groupA.evaluate((element) => {
    element.scrollTop = 1200
  })
  await groupB.evaluate((element) => {
    element.scrollTop = 0
  })
  await expect.poll(() => groupA.evaluate((element) => element.scrollTop)).toBe(1200)
  await expect.poll(() => groupB.evaluate((element) => element.scrollTop)).toBe(0)
  const visibleInBoth = (name: string) =>
    list.getByRole('group', { name }).evaluate((element) => {
      const group = element.getBoundingClientRect()
      const outerBounds = element.closest('[role="listbox"]')!.getBoundingClientRect()
      return Array.from(element.querySelectorAll('[role="option"]'))
        .filter((row) => {
          const rect = row.getBoundingClientRect()
          return (
            rect.top >= Math.max(group.top, outerBounds.top) &&
            rect.bottom <= Math.min(group.bottom, outerBounds.bottom)
          )
        })
        .map((row) => row.textContent ?? '')
    })
  await expect.poll(async () => (await visibleInBoth('Scroll assistant A')).length).toBeGreaterThan(3)
  await expect.poll(async () => (await visibleInBoth('Scroll assistant B')).length).toBeGreaterThan(3)
  const crossSource = groupA
    .locator('[role="option"]')
    .filter({ hasText: (await visibleInBoth('Scroll assistant A'))[2] })
  const crossTarget = groupB
    .locator('[role="option"]')
    .filter({ hasText: (await visibleInBoth('Scroll assistant B'))[2] })
  const sourceId = (await crossSource.getAttribute('id'))?.replace('resource-list-option-', '')
  const from = await crossSource.boundingBox(),
    to = await crossTarget.boundingBox()
  if (!sourceId || !from || !to) throw new Error('Cross-group drag rows need IDs and visible bounds')
  await mainWindow.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
  await mainWindow.mouse.down()
  try {
    await mainWindow.mouse.move(from.x + from.width / 2, from.y + from.height / 2 + 12)
    await expect(list.locator('[data-dragging="true"]')).toHaveCount(1)
    await mainWindow.mouse.move(to.x + to.width / 2, to.y + 8)
    await expect(groupB.locator('[data-drop-indicator]')).toHaveCount(1)
  } finally {
    await mainWindow.mouse.up()
  }
  await expect
    .poll(() =>
      mainWindow.evaluate(async (topicId) => {
        const response = await window.api.dataApi.request({
          id: crypto.randomUUID(),
          method: 'GET',
          path: `/topics/${topicId}`
        })
        return (response.data as { assistantId?: string } | undefined)?.assistantId
      }, sourceId)
    )
    .toBe(assistantIds.B)
})
