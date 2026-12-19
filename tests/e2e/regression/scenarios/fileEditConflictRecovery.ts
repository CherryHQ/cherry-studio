import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, type Page, type TestInfo } from '@playwright/test'

import type { AgentEntity } from '@shared/data/types/agent'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { createAgent, openAgentFiles, runAgentFileTask, selectAgent, selectAgentWorkspace } from '../helpers/agents'
import { ensureCustomChatProvider } from '../helpers/models'
import { dismissOnboarding, selectSidebarApp } from '../helpers/navigation'
import { closeSettings } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

const FILE = 'note.md'
const CREATED = 'AGENT_FILE_TASK_PASS'
const PANE_CONFLICT = 'File changed on disk'
const PANE_CONFLICT_DESCRIPTION =
  'This file changed on disk after editing started. Reloading will discard the current draft and load the latest file.'
const NOTE_CONFLICT = 'Note changed on disk'
const NOTE_CONFLICT_DESCRIPTION =
  'This note was changed outside the editor. Reload to load the latest version (your unsaved edits will be discarded), or keep editing.'
const NOTE_FAILURE = /Failed to (?:rename|delete|move|save) note/

type RecordedAlerts = { __mp155Alerts: Set<string> }

async function recordAlerts(page: Page): Promise<void> {
  await page.evaluate(() => {
    const recorded = new Set<string>()
    ;(window as unknown as RecordedAlerts).__mp155Alerts = recorded
    const record = () => {
      for (const node of document.querySelectorAll('[role="alert"]')) {
        const text = (node.textContent ?? '').replace(/\s+/g, ' ').trim()
        if (text) recorded.add(text)
      }
    }
    new MutationObserver(record).observe(document.body, { childList: true, subtree: true, characterData: true })
    record()
  })
}

const recordedAlerts = (page: Page) =>
  page.evaluate(() => [...((window as unknown as RecordedAlerts).__mp155Alerts ?? [])])

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false
  )

export async function fileEditConflictRecovery(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'The Agent creates the edited file through the real Pi runtime with the run-owned aiMock tool-call fixture; every external change is a real write from the test process to the same path. No conflict, reload or save outcome is injected.'
  })
  testInfo.annotations.push({
    type: 'uncovered',
    description:
      'A top-right close button on the two conflict dialogs: both render without one, so dismissing without an action is exercised with Escape.'
  })
  const target = join(app.paths.workspace, FILE)
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const dialog = (title: string) => page.getByRole('dialog', { name: title, exact: true })
  const preferences = await page.evaluate(async () => ({
    autoSave: await window.api.preference.get('feature.agent.file_pane.auto_save'),
    notesPath: await window.api.preference.get('feature.notes.path'),
    view: await window.api.preference.get('feature.notes.default_view_mode'),
    edit: await window.api.preference.get('feature.notes.default_edit_mode'),
    menu: await window.api.preference.get('menu.presentation_mode')
  }))
  const notesDirectory = await mkdtemp(join(app.paths.fixtures, 'mp155-notes-'))
  const noteName = 'MP-155 conflict'
  const notePath = join(notesDirectory, `${noteName}.md`)
  const renameName = 'MP-155 rename'
  const deleteName = 'MP-155 delete'
  const moveName = 'MP-155 move'
  const archiveName = 'MP-155 archive'

  const providerId = await ensureCustomChatProvider(app, page)
  await closeSettings(page)
  const agentName = app.resourceName('Edit Conflict Agent')

  try {
    await page.evaluate(() => window.api.preference.set('feature.agent.file_pane.auto_save', true))
    const registered = await page.evaluate(
      ({ path, name }) => window.api.ipcApi.request('ai.agent.workspace.register', { path, name }),
      { path: app.paths.workspace, name: app.workspaceName }
    )
    expect(registered).toMatchObject({ ok: true })
    await createAgent(page, {
      name: agentName,
      runtime: 'Pi',
      permission: 'Full Access',
      providerId,
      model: app.config.customProvider.chatModel
    })
    await selectAgentWorkspace(app, page)
    await runAgentFileTask(app, page, FILE, true)
    expect(await readFile(target, 'utf8')).toBe(CREATED)

    // 1) Open the session file in the right preview panel and switch it to the editor.
    const pane = await openAgentFiles(page)
    const tree = pane.getByRole('tree')
    const overlay = pane.getByTestId('artifact-file-preview-overlay')
    const fileTab = pane.getByTestId('agent-resource-header').getByRole('tab', { name: FILE, exact: true })
    const paneConflict = dialog(PANE_CONFLICT)
    await tree.getByRole('treeitem', { name: FILE, exact: true }).click()
    await expect(fileTab).toHaveAttribute('aria-selected', 'true')
    await expect(overlay).toBeVisible()
    await overlay.getByRole('button', { name: 'Edit', exact: true }).click()
    // The conflict dialog is modal: while it is open the draft behind it is hidden from the accessibility tree.
    const editor = overlay.getByRole('textbox', { name: FILE, exact: true, includeHidden: true })
    await expect(editor).toContainText(CREATED)
    const appendPaneLine = async (line: string) => {
      // Pierre types only at its own selection; a click can stop at moving focus, so a command moves the caret too.
      const lastLine = editor.locator('[data-line]').last()
      await lastLine.click()
      await expect(editor).toBeFocused()
      await editor.press('ControlOrMeta+End')
      await expect(lastLine, 'The editor caret did not land on the last line').toHaveAttribute(
        'data-editor-active-line',
        ''
      )
      await editor.press('Enter')
      await page.keyboard.insertText(line)
      await expect(editor).toContainText(line)
    }

    // 2) A pane edit reaches the disk unchanged.
    const saved = `${CREATED}\nMP-155 pane edit`
    await appendPaneLine('MP-155 pane edit')
    await expect.poll(() => readFile(target, 'utf8')).toBe(saved)

    // 3) An external change after editing started raises the conflict dialog and keeps the disk intact.
    const external1 = `${CREATED}\nMP-155 external 1`
    await appendPaneLine('MP-155 draft before reload')
    await writeFile(target, external1)
    await expect(paneConflict).toBeVisible()
    await expect(paneConflict).toContainText(PANE_CONFLICT_DESCRIPTION)
    await expect(paneConflict.getByRole('button', { name: 'Keep draft', exact: true })).toBeVisible()
    await expect(paneConflict.getByRole('button', { name: 'Reload file', exact: true })).toBeVisible()
    await expect(editor, 'The draft stays in the editor behind the conflict dialog').toContainText(
      'MP-155 draft before reload'
    )
    await expect(
      overlay.getByRole('status', { includeHidden: true }).filter({ hasText: 'Saving paused' })
    ).toBeVisible()
    expect(await readFile(target, 'utf8')).toBe(external1)
    await screenshot('MP-155 pane conflict dialog')

    // 4) Reload discards the draft, shows the disk version, and the dialog stays closed afterwards.
    await paneConflict.getByRole('button', { name: 'Reload file', exact: true }).click()
    await expect(paneConflict).toBeHidden()
    await expect(editor).toContainText('MP-155 external 1')
    await expect(editor).not.toContainText('MP-155 draft before reload')
    expect(await readFile(target, 'utf8')).toBe(external1)
    await expect(overlay.getByRole('alert')).toHaveCount(0)

    // 5) Dismissing without an action keeps the draft; it replaces the external disk version.
    const external2 = `${CREATED}\nMP-155 external 2`
    const kept = `${external1}\nMP-155 kept draft`
    await appendPaneLine('MP-155 kept draft')
    await writeFile(target, external2)
    await expect(paneConflict).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(paneConflict).toBeHidden()
    await expect(editor).toContainText('MP-155 kept draft')
    await expect(editor).not.toContainText('MP-155 external 2')
    await expect.poll(() => readFile(target, 'utf8')).toBe(kept)
    await screenshot('MP-155 pane kept draft replaced the external version')

    // 6) The cleared conflict no longer blocks saving the same file.
    const finalContent = `${kept}\nMP-155 after conflict`
    await appendPaneLine('MP-155 after conflict')
    await expect.poll(() => readFile(target, 'utf8')).toBe(finalContent)
    await expect(paneConflict).toBeHidden()
    await expect(overlay.getByRole('alert')).toHaveCount(0)

    // 7) Notes offers the same two ways out with its own wording.
    await mkdir(join(notesDirectory, archiveName))
    const noteOriginal = '# MP-155 conflict\n\nOriginal body.\n'
    await writeFile(notePath, noteOriginal)
    await writeFile(join(notesDirectory, `${renameName}.md`), '# Rename me\n')
    await writeFile(join(notesDirectory, `${deleteName}.md`), '# Delete me\n')
    await writeFile(join(notesDirectory, `${moveName}.md`), '# Move me\n')
    await page.evaluate(
      (path) =>
        window.api.preference.setMultiple({
          'feature.notes.path': path,
          'feature.notes.default_view_mode': 'edit',
          'feature.notes.default_edit_mode': 'source',
          'menu.presentation_mode': 'cherry'
        }),
      notesDirectory
    )
    await page.reload()
    await selectSidebarApp(page, 'Notes')
    const notes = page.locator('[data-ui~="notes.view"]:visible')
    const noteTreeitem = (name: string) => notes.getByRole('treeitem', { name, exact: true })
    const source = notes.locator('[data-ui~="notes.editor"][data-file-edit] [contenteditable="true"]')
    const noteConflict = dialog(NOTE_CONFLICT)
    await recordAlerts(page)
    await noteTreeitem(noteName).click()
    await expect(source).toContainText('Original body.')

    const noteExternal1 = '# MP-155 conflict\n\nExternal edit 1.\n'
    await source.press('ControlOrMeta+A')
    await source.press('Backspace')
    await source.fill(`${noteOriginal}LOCAL_DRAFT_RELOAD\n`)
    // A real independent write races the 800 ms autosave debounce; no watcher event is faked.
    await writeFile(notePath, noteExternal1)
    await expect(noteConflict).toBeVisible()
    await expect(noteConflict).toContainText(NOTE_CONFLICT_DESCRIPTION)
    await expect(noteConflict.getByRole('button', { name: 'Keep editing', exact: true })).toBeVisible()
    await expect(noteConflict.getByRole('button', { name: 'Reload', exact: true })).toBeVisible()
    await expect(source).toContainText('LOCAL_DRAFT_RELOAD')
    expect(await readFile(notePath, 'utf8')).toBe(noteExternal1)
    await screenshot('MP-155 note conflict dialog')
    await noteConflict.getByRole('button', { name: 'Reload', exact: true }).click()
    await expect(noteConflict).toBeHidden()
    await expect(source).toContainText('External edit 1.')
    await expect(source).not.toContainText('LOCAL_DRAFT_RELOAD')
    expect(await readFile(notePath, 'utf8')).toBe(noteExternal1)

    const noteExternal2 = '# MP-155 conflict\n\nExternal edit 2.\n'
    const noteKept = `${noteExternal1}LOCAL_DRAFT_KEEP\n`
    await source.fill(noteKept)
    await writeFile(notePath, noteExternal2)
    await expect(noteConflict).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(noteConflict).toBeHidden()
    await expect(source).toContainText('LOCAL_DRAFT_KEEP')
    await expect(source).not.toContainText('External edit 2.')
    await expect.poll(() => readFile(notePath, 'utf8')).toBe(noteKept)
    await screenshot('MP-155 kept note draft replaced the external version')

    const noteSaved = `${noteKept}AFTER_CONFLICT\n`
    await source.fill(noteSaved)
    await expect.poll(() => readFile(notePath, 'utf8')).toBe(noteSaved)
    await expect(noteConflict).toBeHidden()

    // Other notes in the same session rename, move and delete normally, without unrelated failure prompts.
    const alertsBefore = new Set(await recordedAlerts(page))
    await noteTreeitem(renameName).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Rename', exact: true }).click()
    const renameInput = notes.getByRole('treeitem').getByRole('textbox')
    await renameInput.fill('MP-155 renamed')
    await renameInput.press('Enter')
    await expect(noteTreeitem('MP-155 renamed')).toBeVisible()
    await expect(noteTreeitem(renameName)).toHaveCount(0)
    await expect.poll(() => exists(join(notesDirectory, 'MP-155 renamed.md'))).toBe(true)

    await noteTreeitem(deleteName).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'delete', exact: true }).click()
    const confirmDelete = dialog('delete')
    await expect(confirmDelete).toContainText(`Are you sure you want to delete the note "${deleteName}"?`)
    await confirmDelete.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect(confirmDelete).toBeHidden()
    await expect(noteTreeitem(deleteName)).toHaveCount(0)
    await expect.poll(() => exists(join(notesDirectory, `${deleteName}.md`))).toBe(false)

    const archive = noteTreeitem(archiveName)
    const moveSource = noteTreeitem(moveName)
    const from = await moveSource.boundingBox()
    const to = await archive.boundingBox()
    if (!from || !to) throw new Error('MP-155: the note and the target folder must both be visible for the drag')
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
    await page.mouse.down()
    try {
      await page.mouse.move(from.x + from.width / 2 + 12, from.y + from.height / 2, { steps: 4 })
      await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 })
      await expect
        .soft(archive, 'MP-155: dragging onto the folder centre must mark an inside drop')
        .toHaveClass(/\bring-1\b/)
    } finally {
      await page.mouse.up()
    }
    await expect.soft
      .poll(() => exists(join(notesDirectory, archiveName, `${moveName}.md`)), {
        timeout: 10_000,
        message: 'MP-155: dropping the note on the folder must move the file'
      })
      .toBe(true)

    const newAlerts = (await recordedAlerts(page)).filter((text) => !alertsBefore.has(text))
    expect(
      newAlerts.filter((text) => NOTE_FAILURE.test(text)),
      'No failure prompt may blame note operations after the conflict was cleared'
    ).toEqual([])

    // 8) A restart shows the disk content of both surfaces with no leftover conflict.
    page = await app.restart('authenticated')
    await dismissOnboarding(page)
    await selectAgent(page, agentName)
    const paneAfterRestart = await openAgentFiles(page)
    await paneAfterRestart.getByRole('tree').getByRole('treeitem', { name: FILE, exact: true }).click()
    const overlayAfterRestart = paneAfterRestart.getByTestId('artifact-file-preview-overlay')
    const editToggle = overlayAfterRestart.getByRole('button', { name: 'Edit', exact: true })
    if (await editToggle.isVisible()) await editToggle.click()
    const editorAfterRestart = overlayAfterRestart.getByRole('textbox', { name: FILE, exact: true })
    await expect(editorAfterRestart).toContainText('MP-155 after conflict')
    await expect(editorAfterRestart).not.toContainText('MP-155 draft before reload')
    await expect(overlayAfterRestart.getByRole('alert')).toHaveCount(0)
    await expect(dialog(PANE_CONFLICT)).toHaveCount(0)
    expect(await readFile(target, 'utf8')).toBe(finalContent)

    await selectSidebarApp(page, 'Notes')
    const notesAfterRestart = page.locator('[data-ui~="notes.view"]:visible')
    await notesAfterRestart.getByRole('treeitem', { name: noteName, exact: true }).click()
    const sourceAfterRestart = notesAfterRestart.locator(
      '[data-ui~="notes.editor"][data-file-edit] [contenteditable="true"]'
    )
    await expect(sourceAfterRestart).toContainText('AFTER_CONFLICT')
    await expect(dialog(NOTE_CONFLICT)).toHaveCount(0)
    expect(await readFile(notePath, 'utf8')).toBe(noteSaved)
    await expect(notesAfterRestart.getByRole('treeitem', { name: 'MP-155 renamed', exact: true })).toBeVisible()
    await expect(notesAfterRestart.getByRole('treeitem', { name: deleteName, exact: true })).toHaveCount(0)
  } finally {
    const errors: string[] = []
    const cleanupErrors = await page
      .evaluate(
        async ({ preferences: previous, agentName: name }) => {
          await window.api.preference.setMultiple({
            'feature.agent.file_pane.auto_save': previous.autoSave,
            'feature.notes.path': previous.notesPath,
            'feature.notes.default_view_mode': previous.view,
            'feature.notes.default_edit_mode': previous.edit,
            'menu.presentation_mode': previous.menu
          })
          const agents = await window.api.dataApi.request({
            id: 'mp155-cleanup-agents',
            method: 'GET',
            path: '/agents',
            params: { limit: 500 }
          })
          if (agents.status !== 200) return ['Cannot list case Agents for cleanup']
          const failures: string[] = []
          for (const agent of (agents.data as { items: AgentEntity[] }).items.filter(({ name: n }) => n === name)) {
            const deleted = (await window.api.ipcApi.request('ai.agent.delete_permanently', {
              agentId: agent.id,
              deleteSessions: true
            })) as IpcResult<{ deleted: boolean }>
            if (!deleted.ok || !deleted.data.deleted) failures.push(`Cannot delete case Agent ${agent.id}`)
          }
          return failures
        },
        { preferences, agentName }
      )
      .catch((error: unknown) => [String(error)])
    await rm(notesDirectory, { recursive: true, force: true }).catch((error: unknown) => errors.push(String(error)))
    await rm(target, { force: true }).catch((error: unknown) => errors.push(String(error)))
    expect.soft([...errors, ...cleanupErrors], 'Case cleanup must leave no resources or preferences behind').toEqual([])
  }
}
