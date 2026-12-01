import type { Page } from '@playwright/test'

import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { selectSidebarApp } from '../regression/helpers/navigation'
import { expect, test } from './fixtures/electron.fixture'

const assistantName = 'Viewport edge assistant'

test.describe.configure({ timeout: 120_000 })

async function getPersistedOrder(page: Page) {
  return page.evaluate(async () => {
    const response = await window.api.dataApi.request({
      id: crypto.randomUUID(),
      method: 'GET',
      path: '/topics',
      params: { q: 'Viewport edge topic', sortBy: 'orderKey' }
    })
    if (response.status !== 200) throw new Error(`Read topics failed: ${JSON.stringify(response)}`)
    return (response.data as { items: { name: string }[] }).items.map((item) => item.name)
  })
}

test.beforeEach(async ({ mainWindow, electronApp }) => {
  await electronApp.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL().includes('/windows/main/index.html'))
      ?.setSize(1100, 820)
  })
  await mainWindow.evaluate(
    async ({ name, privacyVersion }) => {
      await window.api.preference.setMultiple({
        'app.language': 'en-US',
        'app.onboarding.provider_setup.status': 'skipped',
        'app.privacy.policy_version': privacyVersion,
        'topic.tab.display_mode': 'assistant',
        'assistant.tab.sort_type': 'list',
        'chat.topics.sort': { by: 'orderKey' }
      })
      const create = async (path: string, body: Record<string, string>) => {
        const response = await window.api.dataApi.request({ id: crypto.randomUUID(), method: 'POST', path, body })
        if (response.status !== 201) throw new Error(`Seed ${path} failed: ${JSON.stringify(response)}`)
        return (response.data as { id: string }).id
      }
      const assistantId = await create('/assistants', { name })
      for (let index = 1; index <= 36; index++) {
        await create('/topics', { assistantId, name: `Viewport edge topic ${String(index).padStart(2, '0')}` })
      }
      for (let index = 1; index <= 12; index++) {
        await create('/assistants', { name: `Viewport filler ${index}` })
      }
    },
    { name: assistantName, privacyVersion: LATEST_PRIVACY_POLICY_VERSION }
  )

  await mainWindow.reload()
  const acceptPrivacy = mainWindow.getByRole('button', { name: 'Accept and Continue', exact: true })
  if (await acceptPrivacy.isVisible()) await acceptPrivacy.click()
  await selectSidebarApp(mainWindow, 'Chat')
  const list = mainWindow.locator('[data-ui~="chat.topic-list"]:visible')
  const header = list
    .locator('[data-ui~="chat.group-header"][data-slot="context-menu-trigger"]')
    .filter({ hasText: assistantName })
  const chevron = header.locator('button[aria-label="Expand"], button[aria-label="Collapse"]')
  if ((await chevron.getAttribute('aria-expanded')) === 'false') {
    await header.hover()
    await chevron.click()
  }
  await list.getByRole('button', { name: 'Show more', exact: true }).click()
  await expect(list.getByRole('group', { name: assistantName })).toBeVisible()
})

test('the ninth-conversation shortcut reveals the selected option inside both viewports', async ({
  electronApp,
  mainWindow
}) => {
  await electronApp.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()
      .find((window) => window.webContents.getURL().includes('/windows/main/index.html'))
      ?.setSize(1100, 600)
  })
  const outer = mainWindow.locator('[data-ui~="chat.topic-list"]:visible').getByRole('listbox')
  const group = outer.getByRole('group', { name: assistantName })
  const ninth = (await getPersistedOrder(mainWindow))[8]
  const option = group.getByRole('option').filter({ hasText: ninth })

  await expect
    .poll(() =>
      option.evaluate((row) => {
        const wrapper = row.closest('[data-index]')!.getBoundingClientRect()
        const inner = row.closest('[role="group"]')!.getBoundingClientRect()
        const outer = row.closest('[role="listbox"]')!.getBoundingClientRect()
        return wrapper.bottom > inner.bottom && wrapper.bottom <= outer.bottom
      })
    )
    .toBe(true)
  await group.evaluate((node) => {
    node.scrollTop = node.scrollHeight
  })
  await expect(option).toHaveCount(0)
  await mainWindow.keyboard.press('ControlOrMeta+9')

  const tabBar = mainWindow.locator('[data-ui~="app.tab-bar"]')
  await expect(tabBar.getByRole('button', { name: ninth, exact: true })).toBeVisible()
  await expect(option).toHaveAttribute('aria-selected', 'true')
  await expect
    .poll(() =>
      option.evaluate((row) => {
        const inner = row.closest('[role="group"]')!
        const outer = row.closest('[role="listbox"]')!
        const target = row.getBoundingClientRect()
        const innerBounds = inner.getBoundingClientRect()
        const outerBounds = outer.getBoundingClientRect()
        return (
          outer.getAttribute('aria-activedescendant') === row.id &&
          target.top >= Math.max(innerBounds.top, outerBounds.top) &&
          target.bottom <= Math.min(innerBounds.bottom, outerBounds.bottom)
        )
      })
    )
    .toBe(true)
})

test('arrow navigation preserves outer scroll when only row padding is clipped', async ({ mainWindow }) => {
  const outer = mainWindow.locator('[data-ui~="chat.topic-list"]:visible').getByRole('listbox')
  const group = outer.getByRole('group', { name: assistantName })
  const [first, second] = await getPersistedOrder(mainWindow)
  const firstOption = group.getByRole('option').filter({ hasText: first })
  const secondOption = group.getByRole('option').filter({ hasText: second })

  await outer.focus()
  await outer.press('Home')
  await outer.press('ArrowDown')
  await expect(outer).toHaveAttribute('aria-activedescendant', (await secondOption.getAttribute('id'))!)
  const clipWrapperBy = (pixels: number) =>
    firstOption.evaluate((row, clip) => {
      const wrapper = row.closest('[data-index]')!
      const outer = row.closest('[role="listbox"]')!
      const outerTop = outer.getBoundingClientRect().top
      outer.scrollTop += wrapper.getBoundingClientRect().top - outerTop + clip
      return {
        offset: outer.scrollTop,
        wrapperTop: wrapper.getBoundingClientRect().top - outerTop,
        optionTop: row.getBoundingClientRect().top - outerTop
      }
    }, pixels)
  const padded = await clipWrapperBy(1)
  expect(padded.wrapperTop).toBe(-1)
  expect(padded.optionTop).toBeGreaterThanOrEqual(0)
  const firstId = (await firstOption.getAttribute('id'))!
  await outer.press('ArrowUp')
  await expect(outer).toHaveAttribute('aria-activedescendant', firstId)
  expect.soft(await outer.evaluate((node) => node.scrollTop)).toBe(padded.offset)

  await outer.press('ArrowDown')
  const clipped = await clipWrapperBy(4)
  expect(clipped.optionTop).toBeLessThan(0)
  await outer.press('ArrowUp')
  await expect(outer).toHaveAttribute('aria-activedescendant', firstId)
  await expect.poll(() => outer.evaluate((node) => node.scrollTop)).toBe(clipped.offset + clipped.optionTop)
})

test('dropping on the header or Collapse ignores clipped conversations and persists the intended order', async ({
  mainWindow
}) => {
  const list = mainWindow.locator('[data-ui~="chat.topic-list"]:visible')
  const group = list.getByRole('group', { name: assistantName })
  await list.getByRole('listbox').evaluate((node) => {
    node.focus({ preventScroll: true })
    node.scrollTop = 0
  })
  const order = await getPersistedOrder(mainWindow)
  const sourceName = order[4]
  const source = group.getByRole('option').filter({ hasText: sourceName })
  const dragToEdge = async (edge: 'header' | 'footer') => {
    const { y, overlapsClippedRow } = await group.evaluate((element, edge) => {
      const bounds = element.getBoundingClientRect()
      const rowHeight = element.querySelector('[data-index]')!.getBoundingClientRect().height
      if (edge === 'header') {
        element.scrollTop = rowHeight * 2 - 4
      } else {
        const remainder = element.clientHeight % rowHeight
        element.scrollTop = (rowHeight + 4 - remainder) % rowHeight
      }
      const y = edge === 'header' ? bounds.top - 6 : bounds.bottom + 6
      const overlapsClippedRow = Array.from(element.querySelectorAll('[data-index]')).some((row) => {
        const rect = row.getBoundingClientRect()
        return rect.top < y && rect.bottom > y && rect.top < bounds.bottom && rect.bottom > bounds.top
      })
      return { y, overlapsClippedRow }
    }, edge)
    expect(overlapsClippedRow).toBe(true)
    const box = await source.boundingBox()
    if (!box) throw new Error(`Missing drag source ${sourceName}`)
    const x = box.x + box.width / 2
    const startY = box.y + box.height / 2
    expect(
      await group.evaluate(
        (element, { edge, x, y }) => {
          const wrapper = element.closest('[data-index]')!
          const boundary = edge === 'header' ? wrapper.previousElementSibling : wrapper.nextElementSibling
          return boundary?.contains(document.elementFromPoint(x, y))
        },
        { edge, x, y }
      )
    ).toBe(true)
    await mainWindow.mouse.move(x, startY)
    await mainWindow.mouse.down()
    try {
      await mainWindow.mouse.move(x, startY + 12)
      await expect(list.locator('[data-dragging="true"]')).toHaveCount(1)
      await mainWindow.mouse.move(x, y)
      if (edge === 'header') {
        await expect.soft(group.locator('[data-drop-indicator]')).toHaveCount(0, { timeout: 2000 })
      }
    } finally {
      await mainWindow.mouse.up()
    }
    await expect(list.locator('[data-dragging="true"]')).toHaveCount(0)
  }

  await dragToEdge('header')
  expect.soft(await getPersistedOrder(mainWindow)).toEqual(order)
  await dragToEdge('footer')
  await expect
    .poll(() => getPersistedOrder(mainWindow))
    .toEqual([...order.filter((name) => name !== sourceName), sourceName])
  await expect(group).toBeVisible()
})
