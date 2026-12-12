import { randomUUID } from 'node:crypto'

import type { Page, TestInfo } from '@playwright/test'
import { expect } from '@playwright/test'

import type { OffsetPaginationResponse } from '@shared/data/api/types'
import { AssistantSchema } from '@shared/data/types/assistant'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { dismissOnboarding, selectSidebarApp, showConversationSidebar } from '../helpers/navigation'
import type { RegressionApp } from '../RegressionApp'
import { prepareScenario } from '../setup'

type GroupRecord = {
  id: string
  name: string
  entityType: string
}

type AssistantRecord = {
  id: string
  name: string
  groupId: string | null
}

async function openAssistantLibrary(page: Page): Promise<void> {
  await selectSidebarApp(page, 'Chat')
  const chatView = page.locator('[data-ui~="chat.view"]:visible').first()
  await showConversationSidebar(chatView)
  await chatView.getByRole('button', { name: 'List options', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Manage Assistants', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Group', exact: true })).toBeVisible({ timeout: 15_000 })
}

async function closeAssistantLibrary(page: Page): Promise<void> {
  const backButton = page.locator('[data-ui~="chat.view"]:visible').getByRole('button', { name: 'Back', exact: true })
  if (await backButton.isVisible().catch(() => false)) {
    await backButton.click()
  }
  await expect(page.locator('[data-ui~="chat.topic-list"]:visible')).toBeVisible({ timeout: 15_000 })
}

async function assignAssistantGroupViaEditDialog(page: Page, assistantName: string, groupName: string): Promise<void> {
  // Real user path: in the Assistant Library grid, cards open AssistantEditDialog where the
  // GroupSelector assigns an assistant to a group (including newly created empty groups that are
  // not yet rendered as drop targets in the sidebar rail).
  const cardHeading = page.locator('h4').filter({ hasText: assistantName }).first()
  await expect(cardHeading).toBeVisible({ timeout: 15_000 })
  await cardHeading.click()

  const dialog = page.getByRole('dialog').last()
  await expect(dialog).toBeVisible({ timeout: 15_000 })
  await dialog.getByRole('combobox').last().click()
  await page.getByRole('option', { name: groupName, exact: true }).click()

  // Assigning a group makes the dialog guard its dismissal (DialogContent with guardDismiss blocks both
  // Escape and overlay clicks), so the only way out is the header Close button, which flushes the
  // debounced auto-save in handleOpenChange before the dialog actually closes.
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(dialog).toBeHidden({ timeout: 15_000 })
}

async function fetchAssistantGroups(page: Page): Promise<GroupRecord[]> {
  const response = await page.evaluate(() =>
    window.api.dataApi.request({
      id: `mp24-groups-${Date.now()}`,
      method: 'GET',
      path: '/groups',
      params: { entityType: 'assistant' }
    })
  )
  expect(response.status).toBe(200)
  expect(Array.isArray(response.data)).toBe(true)
  return response.data as GroupRecord[]
}

async function fetchAssistants(page: Page): Promise<AssistantRecord[]> {
  const response = await page.evaluate(() =>
    window.api.dataApi.request({
      id: `mp24-assistants-${Date.now()}`,
      method: 'GET',
      path: '/assistants'
    })
  )
  expect(response.status).toBe(200)
  const payload = response.data as OffsetPaginationResponse<AssistantRecord>
  expect(Array.isArray(payload?.items)).toBe(true)
  return payload.items
}

export async function assistantGroupManagement(app: RegressionApp, initialPage: Page, testInfo: TestInfo) {
  let page = initialPage
  const groupName = app.resourceName(`QA group ${randomUUID()}`)
  const alphaName = app.resourceName('QA Assistant Alpha')
  const betaName = app.resourceName('QA Assistant Beta')
  const gammaName = app.resourceName('QA Assistant Gamma')
  const seededAssistantIds: string[] = []
  let createdGroupId: string | null = null
  let groupCleanupNeeded = false

  const previousPrefs = await page.evaluate(async () => ({
    displayMode: await window.api.preference.get('topic.tab.display_mode'),
    sortType: await window.api.preference.get('assistant.tab.sort_type')
  }))

  try {
    await page.evaluate(async () => {
      await window.api.preference.set('topic.tab.display_mode', 'assistant')
      await window.api.preference.set('assistant.tab.sort_type', 'tags')
    })

    for (const [index, name] of [alphaName, betaName, gammaName].entries()) {
      const created = await page.evaluate(
        ({ id, name }) =>
          window.api.dataApi.request({
            id,
            method: 'POST',
            path: '/assistants',
            body: { name }
          }),
        { id: `mp24-seed-${index}`, name }
      )
      expect(created.status).toBe(201)
      seededAssistantIds.push(AssistantSchema.parse(created.data).id)
    }

    await page.reload()
    await prepareScenario(page)

    // 1) Open Assistant Library and create "QA group".
    await openAssistantLibrary(page)

    await page.getByRole('button', { name: 'Group', exact: true }).click()
    const createDialog = page.getByRole('dialog').last()
    await expect(createDialog).toBeVisible({ timeout: 15_000 })
    await createDialog.getByRole('textbox', { name: 'Name', exact: true }).fill(groupName)
    groupCleanupNeeded = true
    await createDialog.getByRole('button', { name: 'Add', exact: true }).click()
    await expect
      .poll(async () => {
        createdGroupId = (await fetchAssistantGroups(page)).find(({ name }) => name === groupName)?.id ?? null
        return createdGroupId
      })
      .toBeTruthy()
    await expect(createDialog).toBeHidden({ timeout: 15_000 })

    // Unused groups are collapsed behind the "All groups" toggle until populated.
    const showAllGroups = page.getByRole('button', { name: 'All groups', exact: true })
    if (await showAllGroups.isVisible().catch(() => false)) {
      await showAllGroups.click()
    }

    const groupPill = page.getByRole('button', { name: new RegExp(`^${groupName}\\s*\\d+$`) }).first()
    await expect(groupPill).toBeVisible({ timeout: 15_000 })
    await expect(groupPill).toHaveText(`${groupName}0`)

    // 2) Assign 2 assistants (Alpha, Beta) to "QA group" and verify pill count matches filtered cards.
    await assignAssistantGroupViaEditDialog(page, alphaName, groupName)
    await expect(groupPill).toHaveText(`${groupName}1`, { timeout: 15_000 })

    await assignAssistantGroupViaEditDialog(page, betaName, groupName)
    await expect(groupPill).toHaveText(`${groupName}2`, { timeout: 15_000 })

    await groupPill.click()
    await expect(page.locator('h4').filter({ hasText: alphaName })).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('h4').filter({ hasText: betaName })).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('h4').filter({ hasText: gammaName })).toBeHidden()
    // Clear the group filter so all 3 assistants are visible again.
    await groupPill.click()
    await expect(page.locator('h4').filter({ hasText: gammaName })).toBeVisible({ timeout: 15_000 })

    // 3) Return to the grouped Chat sidebar rail: collapse and expand "QA group".
    await closeAssistantLibrary(page)
    const list = page.locator('[data-ui~="chat.topic-list"]:visible')
    const namedRailButton = (name: string) =>
      list.getByRole('button', { name, exact: true }).and(list.locator('button'))
    const qaGroupHeader = namedRailButton(groupName)
    const alphaRow = namedRailButton(alphaName)
    const betaRow = namedRailButton(betaName)

    await expect(qaGroupHeader).toBeVisible({ timeout: 15_000 })
    await expect(qaGroupHeader).toHaveAttribute('aria-expanded', 'true')
    await expect(alphaRow).toBeVisible({ timeout: 15_000 })
    await expect(betaRow).toBeVisible({ timeout: 15_000 })

    await qaGroupHeader.click()
    await expect(qaGroupHeader).toBeVisible()
    await expect(qaGroupHeader).toHaveAttribute('aria-expanded', 'false')
    await expect(alphaRow).toBeHidden()
    await expect(betaRow).toBeHidden()

    await qaGroupHeader.click()
    await expect(qaGroupHeader).toHaveAttribute('aria-expanded', 'true')
    await expect(alphaRow).toBeVisible({ timeout: 15_000 })
    await expect(betaRow).toBeVisible({ timeout: 15_000 })

    // 5) Restart app and verify "QA group" and both assistants' membership persist.
    page = await app.restart('authenticated')
    await dismissOnboarding(page)
    await prepareScenario(page)
    await selectSidebarApp(page, 'Chat')

    const restartedList = page.locator('[data-ui~="chat.topic-list"]:visible')
    const restartedButton = (name: string) =>
      restartedList.getByRole('button', { name, exact: true }).and(restartedList.locator('button'))
    await expect(restartedButton(groupName)).toBeVisible({ timeout: 15_000 })
    await expect(restartedButton(alphaName)).toBeVisible({ timeout: 15_000 })
    await expect(restartedButton(betaName)).toBeVisible({ timeout: 15_000 })

    const persistedGroups = await fetchAssistantGroups(page)
    const persistedGroup = persistedGroups.find((g) => g.name === groupName)
    expect(persistedGroup?.id).toBe(createdGroupId)

    const persistedAssistants = await fetchAssistants(page)
    expect(persistedAssistants.find((a) => a.name === alphaName)?.groupId).toBe(createdGroupId)
    expect(persistedAssistants.find((a) => a.name === betaName)?.groupId).toBe(createdGroupId)
    expect(persistedAssistants.find((a) => a.name === gammaName)?.groupId).toBeNull()

    await testInfo.attach('MP-24 assistant group persisted', {
      body: await captureMaskedScreenshot(page, getSensitiveConfigValues()),
      contentType: 'image/png'
    })

    // 4) Delete "QA group" in Assistant Library and verify assistants return to ungrouped without deletion.
    await openAssistantLibrary(page)
    const pillToDelete = page.getByRole('button', { name: new RegExp(`^${groupName}\\s*2$`) }).first()
    await expect(pillToDelete).toBeVisible({ timeout: 15_000 })
    await pillToDelete.click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Delete Group', exact: true }).click()

    const confirmDialog = page.getByRole('dialog').last()
    await expect(confirmDialog).toBeVisible({ timeout: 15_000 })
    await confirmDialog.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect(confirmDialog).toBeHidden({ timeout: 15_000 })
    await expect(page.getByRole('button', { name: new RegExp(`^${groupName}\\s*\\d+$`) })).toHaveCount(0)
    expect((await fetchAssistantGroups(page)).map(({ id }) => id)).not.toContain(createdGroupId)
    createdGroupId = null
    groupCleanupNeeded = false

    // All 3 seeded assistants remain intact (card count unchanged) and are now ungrouped.
    await expect(page.locator('h4').filter({ hasText: alphaName })).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('h4').filter({ hasText: betaName })).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('h4').filter({ hasText: gammaName })).toBeVisible({ timeout: 15_000 })

    const assistantsAfterDelete = await fetchAssistants(page)
    expect(assistantsAfterDelete.find((a) => a.name === alphaName)?.groupId).toBeNull()
    expect(assistantsAfterDelete.find((a) => a.name === betaName)?.groupId).toBeNull()
    expect(assistantsAfterDelete.find((a) => a.name === gammaName)?.groupId).toBeNull()
  } finally {
    for (const assistantId of seededAssistantIds) {
      await page
        .evaluate(
          (id) =>
            window.api.ipcApi.request('trash.assistant.delete_permanently', {
              assistantId: id,
              deleteTopics: true
            }),
          assistantId
        )
        .then((res) => res as IpcResult<{ deleted: boolean }>)
        .catch(() => {})
    }
    await page
      .evaluate(async (prefs) => {
        if (prefs.displayMode !== undefined) {
          await window.api.preference.set('topic.tab.display_mode', prefs.displayMode)
        }
        if (prefs.sortType !== undefined) {
          await window.api.preference.set('assistant.tab.sort_type', prefs.sortType)
        }
      }, previousPrefs)
      .catch(() => {})
    if (groupCleanupNeeded) {
      if (page.isClosed()) page = await app.mainWindow()
      const group = (await fetchAssistantGroups(page)).find(({ id, name }) =>
        createdGroupId ? id === createdGroupId : name === groupName
      )
      if (group) {
        const deleted = await page.evaluate(
          (groupId) =>
            window.api.dataApi.request({
              id: `mp24-cleanup-group-${Date.now()}`,
              method: 'DELETE',
              path: `/groups/${groupId}`
            }),
          group.id
        )
        expect(deleted.status).toBe(204)
        expect((await fetchAssistantGroups(page)).map(({ id }) => id)).not.toContain(group.id)
      }
    }
  }
}
