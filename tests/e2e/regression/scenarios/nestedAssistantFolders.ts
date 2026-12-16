import { writeFile } from 'node:fs/promises'

import { expect, type Locator, type Page, test, type TestInfo } from '@playwright/test'
import { z } from 'zod'

import type { DataRequest } from '@shared/data/api/types'
import { AssistantSchema } from '@shared/data/types/assistant'
import { GroupSchema } from '@shared/data/types/group'
import { MessageSchema } from '@shared/data/types/message'
import { TopicSchema } from '@shared/data/types/topic'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { readRun } from '../../../../scripts/e2e/regression/state'
import { selectSidebarApp } from '../helpers/navigation'
import type { RegressionApp } from '../RegressionApp'

// The original published spec is documentation-only; it pins the pre-feature application.
const BASELINE_SHA = '34f1d4cd1612f83759fb5d0543959203879403f9'
const SCENARIO = 'AF-01'
const folderResponse = GroupSchema.extend({ parentId: z.string().nullable().optional() })
const exact = { exact: true }
const classicRail = '[data-testid="assistant-entity-rail"]:visible'
const modernRail = '[data-ui~="chat.topic-list"]:visible'
const folderMenu = (page: Page, path: string, translatedMore = 'More') =>
  page.getByRole('button', { name: `${translatedMore}: ${path}`, ...exact })
const option = (page: Page, name: string) => page.getByRole('menuitem', { name, ...exact })
const folderToggle = (page: Page, path: string) => page.getByRole('button', { name: path, ...exact })

async function dragAssistant(page: Page, source: Locator, destination: Locator) {
  await source.scrollIntoViewIfNeeded()
  await destination.scrollIntoViewIfNeeded()
  const from = await source.boundingBox()
  const to = await destination.boundingBox()
  if (!from || !to) throw new Error('Assistant and folder must both have visible drop geometry')
  const start = { x: from.x + from.width / 2, y: from.y + from.height / 2 }
  await page.mouse.move(start.x, start.y)
  await page.mouse.down()
  try {
    await page.mouse.move(start.x + 12, start.y, { steps: 5 })
    await page.mouse.move(to.x + to.width / 2, to.y + to.height * 0.65, { steps: 25 })
  } finally {
    await page.mouse.up()
  }
}

export async function verifyNestedAssistantFolders(app: RegressionApp, mainWindow: Page, testInfo: TestInfo) {
  let page = mainWindow
  let other: Page | undefined
  const comparison = readRun(app.paths.runState).metadata.commitSha === BASELINE_SHA ? 'before' : 'after'
  const token = `${SCENARIO} Fixture`
  const root = `${token} Work`
  const otherRoot = `${token} Personal`
  const child = `${token} Planning`
  const renamed = `${token} Projects`
  const retained = `${token} Archive`
  const retainedNext = `${token} Reference`
  const duplicate = `${token} Localization and keyboard destination example`
  const member = `${token} Assistant`
  const history = `${token} Existing conversation`
  const groupIds: string[] = []
  const saved = await page.evaluate(async () => ({
    'app.language': await window.api.preference.get('app.language'),
    'assistant.tab.sort_type': await window.api.preference.get('assistant.tab.sort_type'),
    'topic.tab.display_mode': await window.api.preference.get('topic.tab.display_mode'),
    'topic.tab.position': await window.api.preference.get('topic.tab.position')
  }))
  let ownsFixtures = false
  let assistantId: string | undefined
  let topicId: string | undefined
  const request = (method: DataRequest['method'], path: string, body?: Record<string, unknown>) =>
    page.evaluate((req) => window.api.dataApi.request(req), { id: token, method, path, body })
  const groups = async () => {
    const response = await request('GET', '/groups?entityType=assistant')
    expect(response.status).toBe(200)
    // The baseline predates parentId, so assertions that read the parent do so explicitly.
    return folderResponse.array().parse(response.data)
  }
  const create = async (name: string, parentId?: string) => {
    const response = await request('POST', '/groups', {
      entityType: 'assistant',
      name,
      ...(parentId ? { parentId } : {})
    })
    expect(response.status).toBe(201)
    const id = folderResponse.parse(response.data).id
    groupIds.push(id)
    return id
  }
  const assistantFolder = async () => {
    const response = await request('GET', `/assistants/${assistantId}`)
    expect(response.status).toBe(200)
    return AssistantSchema.parse(response.data).groupId
  }
  const screenshot = async (name: string, target = page) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(target, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const withViewport = async (width: number, height: number, callback: () => Promise<void>) => {
    const cdp = await page.context().newCDPSession(page)
    try {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
      await expect.poll(() => page.evaluate(() => [innerWidth, innerHeight])).toEqual([width, height])
      await callback()
    } finally {
      await cdp.send('Emulation.clearDeviceMetricsOverride')
      await cdp.detach()
    }
  }
  const setLayout = async (position: 'left' | 'right') => {
    await page.evaluate(
      (next) =>
        window.api.preference.setMultiple({
          'assistant.tab.sort_type': 'tags',
          'topic.tab.display_mode': 'assistant',
          'topic.tab.position': next
        }),
      position
    )
    await selectSidebarApp(page, 'Chat')
    await expect(page.locator(position === 'right' ? classicRail : modernRail)).toBeVisible()
  }
  const expand = async (target: Page, path: string) => {
    const toggle = folderToggle(target, path)
    await expect(toggle).toBeVisible()
    if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  }
  const pickFolderAction = async (path: string, action: string) => {
    await folderMenu(page, path).press('Enter')
    await option(page, action).press('Enter')
  }
  const deleteFolder = async (path: string, confirm: boolean) => {
    await pickFolderAction(path, 'Delete Group')
    const dialog = page.getByRole('dialog', { name: 'Delete Group', ...exact })
    await expect(dialog.getByText(/Conversations are kept/)).toBeVisible()
    await dialog.getByRole('button', { name: confirm ? 'Delete' : 'Cancel', ...exact }).press('Enter')
    await expect(dialog).toBeHidden()
  }

  try {
    const reserved = (await groups()).filter(({ name }) => name.startsWith(`${token} `))
    if (reserved.length > 0) throw new Error('Assistant folder fixture prefix is already in use')
    ownsFixtures = true
    const rootId = await create(root)
    const otherRootId = await create(otherRoot)
    const existing = await request('POST', '/assistants', { name: member, groupId: rootId })
    expect(existing.status).toBe(201)
    assistantId = AssistantSchema.parse(existing.data).id
    const conversation = await request('POST', '/topics', { name: history, assistantId })
    expect(conversation.status).toBe(201)
    topicId = TopicSchema.parse(conversation.data).id
    const marker = `${token} retained message`
    const message = await request('POST', `/topics/${topicId}/messages`, {
      role: 'user',
      data: { parts: [{ type: 'text', text: marker }] }
    })
    expect(message.status).toBe(201)
    const originalMessage = MessageSchema.parse(message.data)

    if (comparison === 'before') {
      await test.step('Exact pre-feature comparison: one flat group in both layouts', async () => {
        for (const [position, layout] of [
          ['right', 'classic'],
          ['left', 'modern']
        ] as const) {
          await setLayout(position)
          await expect(page.getByText(member, exact)).toBeVisible()
          await expect(folderMenu(page, root)).toHaveCount(0)
          await withViewport(1040, 780, () => screenshot(`AF-01-before-${layout}-1040x780-en-us`))
        }
        await withViewport(820, 720, async () => {
          await page.evaluate(() => window.api.preference.set('app.language', 'zh-CN'))
          await expect(page.getByText(member, exact)).toBeVisible()
          await expect(
            page
              .getByRole('button', { name: '布局选项', exact: true })
              .or(page.getByRole('button', { name: '启动台', exact: true }))
              .first()
          ).toBeVisible()
          await screenshot('AF-01-before-modern-820x720-zh-cn')
        })
      })
      return
    }

    await test.step('AC3: show and operate the same nested folders in classic and modern Chat', async () => {
      await setLayout('right')
      await expand(page, root)
      await pickFolderAction(root, 'New Group')
      const createDialog = page.getByRole('dialog', { name: 'New Group', ...exact })
      await createDialog.getByRole('textbox').fill(child)
      await createDialog.getByRole('button', { name: 'Add', ...exact }).press('Enter')
      await expect(createDialog).toBeHidden()
      await expect.poll(async () => (await groups()).find(({ name }) => name === child)?.parentId).toBe(rootId)
      const childId = (await groups()).find(({ name }) => name === child)!.id
      groupIds.push(childId)
      await expect(folderToggle(page, `${root} / ${child}`)).toBeVisible()
      await pickFolderAction(`${root} / ${child}`, 'Rename')
      const renameDialog = page.getByRole('dialog', { name: 'Rename Group', ...exact })
      await renameDialog.getByRole('textbox').fill(renamed)
      await renameDialog.getByRole('textbox').press('Enter')
      await expect(renameDialog).toBeHidden()
      await expect(folderToggle(page, `${root} / ${renamed}`)).toBeVisible()
      await withViewport(1040, 780, () => screenshot('AF-01-after-classic-1040x780-en-us'))

      await setLayout('left')
      await expand(page, root)
      await expect(folderToggle(page, `${root} / ${renamed}`)).toBeVisible()
      await withViewport(1040, 780, () => screenshot('AF-01-after-modern-1040x780-en-us'))
      const source = page
        .locator('[data-ui~="chat.group-header"]:not(:has([data-ui~="chat.group-header"]))')
        .filter({ hasText: member })
      const destination = folderToggle(page, `${root} / ${renamed}`)
      await dragAssistant(page, source, destination)
      await expect.poll(assistantFolder).toBe(childId)

      await pickFolderAction(`${root} / ${renamed}`, 'Move to Group')
      const move = page.getByRole('dialog', { name: 'Move to Group', ...exact })
      await move.getByRole('button', { name: 'Move to top level', ...exact }).press('Enter')
      await move.getByRole('button', { name: 'Confirm', ...exact }).press('Enter')
      await expect(move).toBeHidden()
      await expect.poll(async () => (await groups()).find(({ id }) => id === childId)?.parentId).toBe(null)
      await expect.poll(assistantFolder).toBe(childId)
      await expand(page, renamed)
      const retainedId = await create(retained, childId)
      const retainedNextId = await create(retainedNext, childId)
      await expect(folderToggle(page, `${renamed} / ${retained}`)).toBeVisible()
      await folderToggle(page, renamed).press('Enter')
      const ordered = (await groups()).map(({ id }) => id).filter((id) => groupIds.includes(id))
      page = await app.restart()
      await selectSidebarApp(page, 'Chat')
      await expect(folderToggle(page, renamed)).toHaveAttribute('aria-expanded', 'false')
      await expect(folderToggle(page, `${renamed} / ${retained}`)).toHaveCount(0)
      expect((await groups()).map(({ id }) => id).filter((id) => groupIds.includes(id))).toEqual(ordered)
      await expand(page, renamed)

      await test.step('AC4: promote members and child folders, preserve history, and refresh an open Chat window', async () => {
        await create(`${token} Child`, retainedId)
        const nestedVictim = `${token} Temporary`
        const nestedVictimId = await create(nestedVictim, childId)
        const promoted = `${token} Promoted`
        const promotedId = await create(promoted, nestedVictimId)
        expect((await request('PATCH', `/assistants/${assistantId}`, { groupId: nestedVictimId })).status).toBe(200)
        const detach = await page.evaluate(
          ({ id }) =>
            window.api.ipcApi.request('tab.detach', {
              id,
              url: '/app/chat',
              title: 'Assistant folder verification',
              type: 'route'
            }),
          { id: token }
        )
        expect((detach as IpcResult<unknown>).ok).toBe(true)
        other = await app.window('/windows/subWindow/', token)
        await expect(other.locator('[data-ui~="chat.view"]:visible')).toBeVisible()
        const sidebar = other.getByRole('button', { name: 'Show Sidebar', ...exact })
        if (await sidebar.isVisible()) await sidebar.click()
        await expand(other, renamed)
        await expect(folderToggle(other, `${renamed} / ${retained}`)).toBeVisible()

        await deleteFolder(`${renamed} / ${nestedVictim}`, true)
        await expect(folderToggle(other, `${renamed} / ${nestedVictim}`)).toHaveCount(0)
        await expect(folderToggle(other, `${renamed} / ${promoted}`)).toBeVisible()
        await expect.poll(async () => (await groups()).find(({ id }) => id === promotedId)?.parentId).toBe(childId)
        await expect.poll(assistantFolder).toBe(childId)

        await deleteFolder(renamed, false)
        await expect(folderToggle(page, renamed)).toBeVisible()
        await deleteFolder(renamed, true)
        await expect(folderToggle(other, renamed)).toHaveCount(0)
        await expect(folderToggle(other, retained)).toBeVisible()
        await expect(folderToggle(other, retainedNext)).toBeVisible()
        await expect.poll(assistantFolder).toBe(null)
        const children = (await groups()).filter(({ id }) => [retainedId, retainedNextId].includes(id))
        expect(children.map(({ id }) => id)).toEqual([retainedId, retainedNextId])
        expect(children.every(({ parentId }) => parentId === null)).toBe(true)
        await expand(other, retained)
        await expect(folderToggle(other, `${retained} / ${token} Child`)).toBeVisible()
        const kept = await request('GET', `/topics/${topicId}`)
        expect(kept.status).toBe(200)
        expect(TopicSchema.parse(kept.data)).toMatchObject({ id: topicId, name: history, assistantId })
        const keptMessage = await request('GET', `/messages/${originalMessage.id}`)
        expect(keptMessage.status).toBe(200)
        expect(MessageSchema.parse(keptMessage.data).data).toEqual(originalMessage.data)
        await screenshot('AF-01-root-promotion-second-window', other)
        await other.close()
        other = undefined
      })

      await test.step('AC5: distinguish long duplicate paths and select one using Chinese keyboard controls', async () => {
        const firstDuplicateId = await create(duplicate, otherRootId)
        const secondDuplicateId = await create(duplicate, otherRootId)
        // Use the window level, not a CSS override of the diagram or a mocked list.
        const cdp = await page.context().newCDPSession(page)
        try {
          await cdp.send('Emulation.setDeviceMetricsOverride', {
            width: 820,
            height: 720,
            deviceScaleFactor: 1,
            mobile: false
          })
          await page.evaluate(() => window.api.preference.set('app.language', 'zh-CN'))
          await expect.poll(() => page.evaluate(() => innerWidth)).toBe(820)
          await expand(page, otherRoot)
          await expect(folderMenu(page, retained, '更多')).toBeVisible()
          await screenshot('AF-01-after-modern-820x720-zh-cn')
          await folderMenu(page, retained, '更多').press('Enter')
          await option(page, '移动到分组').press('Enter')
          const dialog = page.getByRole('dialog', { name: '移动到分组', ...exact })
          const pathSelect = dialog.getByRole('combobox', { name: '分组', ...exact })
          await pathSelect.press('Enter')
          const destinations = page.getByRole('option').filter({ hasText: `${otherRoot} / ${duplicate}` })
          await expect(destinations).toHaveCount(2)
          for (const row of await destinations.all()) {
            await expect(row).toBeVisible()
            expect(await row.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true)
          }
          const labels = await destinations.allTextContents()
          expect(new Set(labels).size).toBe(2)
          await screenshot('AF-01-zh-cn-narrow-distinct-destinations')
          await destinations.first().press('Enter')
          await dialog.getByRole('button', { name: '确认', ...exact }).press('Enter')
          await expect(dialog).toBeHidden()
          const selectedSuffix = labels[0].match(/\(([a-z0-9-]+)\)\s*$/i)?.[1]
          if (!selectedSuffix) throw new Error('The chosen path has no disambiguating suffix')
          const matches = [firstDuplicateId, secondDuplicateId].filter((id) => id.startsWith(selectedSuffix))
          expect(matches).toHaveLength(1)
          await expect.poll(async () => (await groups()).find(({ id }) => id === retainedId)?.parentId).toBe(matches[0])
        } finally {
          await cdp.send('Emulation.clearDeviceMetricsOverride')
          await cdp.detach()
          await page.evaluate(() => window.api.preference.set('app.language', 'en-US'))
        }
      })
    })
  } finally {
    if (other && !other.isClosed()) await other.close()
    if (topicId) await request('DELETE', `/topics/${topicId}`)
    if (assistantId) await request('DELETE', `/assistants/${assistantId}`)
    // Use the exact case prefix to recover fixture ids if an assertion failed just after a successful write.
    const leftovers = ownsFixtures
      ? (await groups()).filter(({ id, name }) => groupIds.includes(id) || name.startsWith(`${token} `))
      : []
    for (const { id } of [...leftovers].reverse()) {
      const response = await request('DELETE', `/groups/${id}`)
      expect([200, 204, 404]).toContain(response.status)
    }
    await page.evaluate((values) => window.api.preference.setMultiple(values), saved)
  }
}
