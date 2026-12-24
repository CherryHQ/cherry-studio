import { writeFile } from 'node:fs/promises'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import { GROUP_NAME_MAX_LENGTH, GroupSchema } from '@shared/data/types/group'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { openConversationListOptions, selectSidebarApp, showConversationSidebar } from '../helpers/navigation'
import { revealVirtualized } from '../helpers/virtualList'
import type { RegressionApp } from '../RegressionApp'

const CREATE_GROUP = en['common.group.create']
const RENAME = en['chat.list.custom_groups.rename']
const RENAME_TITLE = en['chat.list.custom_groups.rename_title']
const RENAME_FAILED = en['chat.list.custom_groups.error.rename_failed']
const NAME_MAX_LENGTH = en['common.group.name_max_length'].replace('{{max}}', String(GROUP_NAME_MAX_LENGTH))
const NAME_LABEL = en['common.name']
const MORE = en['common.more']
const ADD = en['common.add']
const SAVE = en['common.save']
const CANCEL = en['common.cancel']
const SAVED = en['common.saved']

/** Long enough that the create dialog, which stops typing at the limit, has to drop its tail. */
const CREATE_TYPING_LENGTH = GROUP_NAME_MAX_LENGTH + 6
/** The blocked submit is checked after this window, so a request that slipped through would have answered. */
const BLOCKED_SUBMIT_SETTLE_MS = 1_000

type ToastEntry = { role: string; text: string }
interface ToastLog {
  entries: ToastEntry[]
  stop(): void
}

interface ToastObserver {
  entries(): Promise<ToastEntry[]>
  stop(): Promise<void>
}

/** Records every toast mounted from now on, including ones dismissed before the next assertion. */
async function observeToasts(page: Page): Promise<ToastObserver> {
  const log = await page.evaluateHandle((): ToastLog => {
    const selector = '[aria-label="notifications"] [role="status"], [aria-label="notifications"] [role="alert"]'
    const entries: ToastEntry[] = []
    const seen = new WeakSet<Element>()
    for (const node of document.querySelectorAll(selector)) seen.add(node)
    const record = () => {
      for (const node of document.querySelectorAll<HTMLElement>(selector)) {
        if (seen.has(node)) continue
        seen.add(node)
        entries.push({ role: node.getAttribute('role') ?? '', text: (node.textContent ?? '').trim() })
      }
    }
    const observer = new MutationObserver(record)
    observer.observe(document.documentElement, { childList: true, subtree: true })
    return { entries, stop: () => observer.disconnect() }
  })
  return {
    entries: () => log.evaluate(({ entries }) => entries.slice()),
    stop: async () => {
      await log.evaluate(({ stop }) => stop())
      await log.dispose()
    }
  }
}

/**
 * MP-194 (PR #27305): the conversation list's custom group Rename dialog validates the name itself.
 * A name longer than `GROUP_NAME_MAX_LENGTH` shows the localized field error and never reaches the data
 * API; a rename the server rejects keeps the dialog open with the typed name and reports only the
 * localized failure toast; a name at the limit saves and the list shows it. The New Group dialog stops
 * typing at the same limit.
 */
export async function customGroupRenameLimit(app: RegressionApp, mainWindow: Page, testInfo: TestInfo): Promise<void> {
  let page = mainWindow
  const limit = GROUP_NAME_MAX_LENGTH
  const initialName = app.resourceName('Custom group')
  /** One character past the shared maximum. */
  const overlongName = `${app.resourceName('Overlong')}${'x'.repeat(limit)}`.slice(0, limit + 1)
  /** Exactly the maximum: the boundary the dialog must still accept. */
  const atLimitName = `${app.resourceName('At limit')}${'y'.repeat(limit)}`.slice(0, limit)
  const createTyping = `${app.resourceName('Typing')}${'z'.repeat(CREATE_TYPING_LENGTH)}`.slice(0, CREATE_TYPING_LENGTH)
  const afterRemovalName = app.resourceName('After removal')
  const menuMode = await page.evaluate(() => window.api.preference.get('menu.presentation_mode'))
  let groupId: string | undefined
  let toasts: ToastObserver | undefined
  let bodyFailed = true

  const chat = () => page.locator('[data-ui~="chat.view"]:visible').first()
  const scroller = () => chat().locator('[data-ui~="chat.topic-list"]:visible [role="listbox"]').first()
  const notifications = () => page.getByRole('region', { name: 'notifications', exact: true })
  const dialogNamed = (name: string) => page.getByRole('dialog', { name, exact: true })
  const nameField = (dialog: Locator) => dialog.getByRole('textbox', { name: NAME_LABEL, exact: true })
  const fieldError = (dialog: Locator) => dialog.locator('[data-slot="field-error"]')
  const groupHeader = (name: string) =>
    chat()
      .locator('[data-ui~="chat.group-header"]')
      .filter({ has: page.getByText(name, { exact: true }) })
      .first()
  const request = (method: 'GET' | 'DELETE', path: string, params?: Record<string, string>) =>
    page.evaluate(
      ({ method, path, params }) => window.api.dataApi.request({ id: 'mp194-request', method, path, params }),
      { method, path, params }
    )
  const readGroup = async (id: string) => GroupSchema.parse((await request('GET', `/groups/${id}`)).data)
  const click = (dialog: Locator, label: string) => dialog.getByRole('button', { name: label, exact: true }).click()
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  /** Opens the group's More menu and its Rename dialog, as a user does. */
  const openRenameDialog = async (name: string) => {
    await revealVirtualized(page, scroller(), groupHeader(name))
    const header = groupHeader(name)
    await expect(header).toBeVisible()
    await header.hover()
    const more = header.getByRole('button', { name: MORE, exact: true })
    await expect(more).toBeVisible()
    await more.click()
    await page.getByRole('menuitem', { name: RENAME, exact: true }).click()
    const dialog = dialogNamed(RENAME_TITLE)
    await expect(dialog).toBeVisible()
    return dialog
  }

  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Real Electron UI, IPC and persisted group rows. No model, provider or external service is involved. ' +
      'The rejected rename is the real 404 of PATCH /groups/:id after the row was removed through the data API ' +
      'while the dialog was open; the main process is not mocked.'
  })

  try {
    await page.evaluate(() => window.api.preference.set('menu.presentation_mode', 'cherry'))
    await selectSidebarApp(page, 'Chat')
    await showConversationSidebar(chat())

    // Step 1: create the group from the conversation list; its dialog stops typing at the shared limit.
    await openConversationListOptions(chat())
    await page.getByRole('menuitem', { name: CREATE_GROUP, exact: true }).click()
    const createDialog = dialogNamed(CREATE_GROUP)
    await expect(createDialog).toBeVisible()
    const createField = nameField(createDialog)
    await createField.pressSequentially(createTyping)
    await expect(createField, 'the create dialog must stop typing at the shared limit').toHaveValue(
      createTyping.slice(0, limit)
    )
    await createField.fill(initialName)
    await click(createDialog, ADD)
    await expect(createDialog).toBeHidden()
    const created = await request('GET', '/groups', { entityType: 'topic' })
    expect(created.status).toBe(200)
    const stored = GroupSchema.array()
      .parse(created.data)
      .find((group) => group.name === initialName)
    if (!stored) throw new Error('The new group was not stored as a topic group')
    groupId = stored.id
    await revealVirtualized(page, scroller(), groupHeader(initialName))
    await expect(groupHeader(initialName)).toBeVisible()

    // Step 2: one character past the limit is rejected in the field; the submit never reaches the API.
    expect(overlongName).toHaveLength(limit + 1)
    let renameDialog = await openRenameDialog(initialName)
    let field = nameField(renameDialog)
    await expect(field).toHaveValue(initialName)
    toasts = await observeToasts(page)
    await field.fill(overlongName)
    await expect(field, 'the overlong text stays visible for correcting').toHaveValue(overlongName)
    await expect(fieldError(renameDialog)).toHaveText(NAME_MAX_LENGTH)
    await expect(field).toHaveAttribute('aria-invalid', 'true')
    await click(renameDialog, SAVE)
    await page.waitForTimeout(BLOCKED_SUBMIT_SETTLE_MS)
    await expect(renameDialog, 'a blocked submit must keep the dialog open').toBeVisible()
    await expect(field).toHaveValue(overlongName)
    await expect(fieldError(renameDialog)).toHaveText(NAME_MAX_LENGTH)
    expect(await toasts.entries(), 'a blocked submit must not raise a toast').toEqual([])
    expect(await readGroup(groupId)).toMatchObject({ id: groupId, name: initialName })
    await screenshot('MP-194 overlong name rejected in the rename dialog')

    // Closing keeps the old name in the list and on disk; reopening starts from it again.
    await click(renameDialog, CANCEL)
    await expect(renameDialog).toBeHidden()
    await expect(groupHeader(initialName)).toBeVisible()
    renameDialog = await openRenameDialog(initialName)
    field = nameField(renameDialog)
    await expect(field).toHaveValue(initialName)

    // Step 3: a name at the limit saves, closes the dialog and shows in the list.
    expect(atLimitName).toHaveLength(limit)
    await field.fill(atLimitName)
    await expect(fieldError(renameDialog)).toHaveCount(0)
    await click(renameDialog, SAVE)
    await expect(renameDialog).toBeHidden()
    await expect(notifications().getByRole('status')).toHaveText(SAVED)
    await revealVirtualized(page, scroller(), groupHeader(atLimitName))
    await expect(groupHeader(atLimitName)).toBeVisible()
    await expect(groupHeader(initialName)).toHaveCount(0)
    expect(await readGroup(groupId)).toMatchObject({ id: groupId, name: atLimitName })
    expect(await toasts.entries()).toEqual([{ role: 'status', text: SAVED }])
    await screenshot('MP-194 name at the limit saved and listed')

    // Step 4: the server rejects the rename because the row was removed while the dialog is open.
    renameDialog = await openRenameDialog(atLimitName)
    field = nameField(renameDialog)
    await field.fill(afterRemovalName)
    const removed = await request('DELETE', `/groups/${groupId}`)
    expect(removed.status).toBe(204)
    await expect(groupHeader(atLimitName)).toHaveCount(0)
    await expect(renameDialog, 'removing the row must not close the open dialog').toBeVisible()
    await expect(field).toHaveValue(afterRemovalName)
    await click(renameDialog, SAVE)
    await expect(notifications().getByRole('alert')).toHaveText(RENAME_FAILED)
    await expect(renameDialog, 'a rejected rename must keep the dialog open').toBeVisible()
    await expect(field, 'a rejected rename must keep the typed name').toHaveValue(afterRemovalName)
    await expect(fieldError(renameDialog)).toHaveCount(0)
    expect(await toasts.entries(), 'only the localized failure text is shown, without the raw error').toEqual([
      { role: 'status', text: SAVED },
      { role: 'alert', text: RENAME_FAILED }
    ])
    await screenshot('MP-194 rejected rename keeps the dialog and the typed name')
    await click(renameDialog, CANCEL)
    await expect(renameDialog).toBeHidden()
    bodyFailed = false
  } finally {
    await toasts?.stop()
    // Best effort: a cleanup failure must not mask the original error, but fails a passing run.
    try {
      page = await app.mainWindow()
      await page.evaluate(
        async ({ groupId, menuMode }) => {
          await window.api.preference.set('menu.presentation_mode', menuMode)
          if (groupId) {
            const removed = await window.api.dataApi.request({
              id: 'mp194-cleanup',
              method: 'DELETE',
              path: `/groups/${groupId}`
            })
            if (removed.status !== 204 && removed.status !== 404)
              throw new Error(`cleanup left the case group: HTTP ${removed.status}`)
          }
        },
        { groupId, menuMode }
      )
    } catch (cleanupError) {
      if (!bodyFailed) throw cleanupError
      await testInfo.attach('MP-194 cleanup after failure', {
        body: cleanupError instanceof Error ? (cleanupError.stack ?? cleanupError.message) : String(cleanupError),
        contentType: 'text/plain'
      })
    }
  }
}
