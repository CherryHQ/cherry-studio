import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { chmod, mkdir, unlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import type { IpcResult } from '@shared/ipc/errors/IpcError'
import type { InputFor, OutputFor } from '@shared/ipc/types'
import { AbsoluteFilePathSchema } from '@shared/types/file'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { createAgent, openAgentFiles, selectAgentWorkspace } from '../helpers/agents'
import { ensureCustomChatProvider } from '../helpers/models'
import { closeSettings } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

/** en-us labels; the regression fixture pins the English locale. */
const FILE_LABELS = ['Absolute Path', 'Relative Path', 'File Name', 'Copy File']
const OPEN_FILE_LABELS = ['File Content', ...FILE_LABELS]
const UNAVAILABLE_LABEL = 'Copy File (file unavailable…)'
const COPIED_TOAST = 'Copied!'
const TOGGLE_TREE = 'Toggle file tree'

type Platform = RegressionApp['record']['platform']
type FileRoute = 'file.get_clipboard_status' | 'file.copy_to_clipboard' | 'file.ensure_external_entry'
type ToastEntry = { role: string; text: string }

interface SystemClipboardSnapshot {
  files: string[]
  text: string
  formats: string[]
}

// Electron maps text/uri-list to public.file-url on macOS and to CF_HDROP (FileDropList) on Windows.
const MAC_CLIPBOARD_SCRIPT = `ObjC.import('AppKit')
function readClipboard() {
  const pb = $.NSPasteboard.generalPasteboard
  const items = pb.pasteboardItems
  const types = ObjC.deepUnwrap(pb.types)
  const files = []
  for (let i = 0; i < items.count; i++) {
    const url = items.objectAtIndex(i).stringForType($('public.file-url'))
    if (url && !url.isNil()) files.push(ObjC.unwrap(url))
  }
  const text = pb.stringForType($('public.utf8-plain-text'))
  return { types, files, text: text && !text.isNil() ? ObjC.unwrap(text) : null }
}
JSON.stringify(readClipboard())`

const WINDOWS_CLIPBOARD_SCRIPT = [
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  'Add-Type -AssemblyName System.Windows.Forms',
  '$files = @([System.Windows.Forms.Clipboard]::GetFileDropList() | ForEach-Object { [string]$_ })',
  '$text = [System.Windows.Forms.Clipboard]::GetText()',
  '$formats = @()',
  'try { $data = [System.Windows.Forms.Clipboard]::GetDataObject(); if ($data) { $formats = @($data.GetFormats() | ForEach-Object { [string]$_ }) } } catch {}',
  '@{ files = $files; text = $text; formats = $formats } | ConvertTo-Json -Compress'
].join('\n')

/** The renderer clipboard API exposes plain text only; read the OS pasteboard from another process. */
function readSystemClipboard(platform: Platform): SystemClipboardSnapshot {
  if (platform === 'macos') {
    const parsed = JSON.parse(
      execFileSync('osascript', ['-l', 'JavaScript', '-e', MAC_CLIPBOARD_SCRIPT], { encoding: 'utf8', timeout: 15_000 })
    ) as { types?: string[]; files?: string[]; text?: string | null }
    return {
      files: (parsed.files ?? []).map((entry) => (entry.startsWith('file:') ? fileURLToPath(entry) : entry)),
      text: parsed.text ?? '',
      formats: parsed.types ?? []
    }
  }
  const output = execFileSync(
    'powershell.exe',
    ['-STA', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_CLIPBOARD_SCRIPT],
    { encoding: 'utf8', timeout: 20_000 }
  )
  const parsed = JSON.parse(output.replace(/^\uFEFF/, '')) as {
    files?: string[] | string
    text?: string
    formats?: string[]
  }
  return { files: [parsed.files ?? []].flat(), text: parsed.text ?? '', formats: parsed.formats ?? [] }
}

export async function agentFileCopyToClipboard(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const platform = app.record.platform
  const mac = platform === 'macos'
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  // Drive-letter case and 8.3 aliases can differ between a registered workspace path and Node's join() on Windows.
  const pathKey = (path: string) => {
    const resolved = existsSync(path) ? realpathSync.native(path) : path
    return platform === 'windows' ? resolved.toLowerCase() : resolved
  }
  const clipboardFiles = async () => (await readSystemClipboard(platform)).files.map(pathKey)
  const attachClipboard = async (snapshot: SystemClipboardSnapshot, step: string) => {
    await testInfo.attach(`${step} OS clipboard`, {
      body: JSON.stringify({
        files: snapshot.files.map((file) => basename(file)),
        formats: snapshot.formats,
        textLength: snapshot.text.length
      }),
      contentType: 'application/json'
    })
  }
  const readText = async () => (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n')
  const setClipboardText = async (text: string) => {
    await page.evaluate((value) => navigator.clipboard.writeText(value), text)
    await expect.poll(readText, 'the text sentinel must be on the clipboard before the check').toBe(text)
  }

  testInfo.annotations.push(
    {
      type: 'uncovered',
      description:
        'Pasting into Finder/Explorer (⌘V / Ctrl+V) is a cross-application system action; CI reads the OS pasteboard/file-drop list from a separate process instead.'
    },
    {
      type: 'uncovered',
      description:
        'Native menu presentation mode renders an OS popup outside the renderer DOM, so its labels and disabled state are not read in CI. Both modes share buildCopyMenu, verified here in cherry mode.'
    },
    {
      type: 'uncovered',
      description:
        'Attachment (managed storage) previews are not opened through the UI here; the entry-handle variant of both IPC routes is covered directly instead.'
    }
  )
  if (!mac) {
    testInfo.annotations.push({
      type: 'uncovered',
      description:
        'Unreadable target (chmod 000): Windows ignores POSIX modes, so the disabled state is verified with a deleted target instead.'
    })
  }

  const rootName = 'MP167 notes.txt'
  const folderName = 'MP167 folder'
  const innerName = 'inner notes.txt'
  const innerRelative = `${folderName}/${innerName}`
  const lockedName = 'MP167 locked.txt'
  const innerContent = 'MP167 inner notes\n'
  const absolute = (...segments: string[]) => AbsoluteFilePathSchema.parse(join(app.paths.workspace, ...segments))
  const rootPath = absolute(rootName)
  const folderPath = absolute(folderName)
  const innerPath = absolute(folderName, innerName)
  const lockedPath = absolute(lockedName)
  await mkdir(folderPath, { recursive: true })
  await writeFile(rootPath, 'MP167 root notes\n')
  await writeFile(innerPath, innerContent)
  await writeFile(lockedPath, 'MP167 locked\n')

  const menuMode = await page.evaluate(() => window.api.preference.get('menu.presentation_mode'))
  let toastEntries: () => Promise<ToastEntry[]> = async () => []
  let stopToasts = async () => undefined
  let locked = false
  try {
    await page.evaluate(() => window.api.preference.set('menu.presentation_mode', 'cherry'))
    const registered = await page.evaluate(
      ({ path, name }) => window.api.ipcApi.request('ai.agent.workspace.register', { path, name }),
      { path: app.paths.workspace, name: app.workspaceName }
    )
    expect(registered).toMatchObject({ ok: true })
    const providerId = await ensureCustomChatProvider(app, page)
    await closeSettings(page)
    await createAgent(page, {
      name: app.resourceName(`Copy File ${Date.now()}`),
      runtime: 'Pi',
      permission: 'Full Access',
      providerId,
      model: app.config.customProvider.chatModel
    })
    await selectAgentWorkspace(app, page)
    const pane = await openAgentFiles(page)
    const header = pane.getByTestId('agent-resource-header')
    const overlay = pane.getByTestId('artifact-file-preview-overlay')
    const breadcrumb = overlay.getByRole('navigation', { name: 'breadcrumb', exact: true })
    const tree = pane.getByRole('tree')
    const loadError = pane.getByText("Couldn't load workspace files", { exact: true })
    await expect(loadError.or(tree.getByRole('treeitem').first())).toBeVisible()
    await expect(loadError).toHaveCount(0)
    const row = (name: string) => tree.getByRole('treeitem', { name, exact: true })
    const fileTab = (name: string) => header.getByRole('tab', { name, exact: true })
    const crumb = (name: string) => breadcrumb.getByRole('button', { name, exact: true })
    // A narrow pane covers the tree with the open file; the header toggle reveals it until another file opens.
    const treeToggle = header.getByRole('button', { name: TOGGLE_TREE, exact: true })
    const revealTree = async () => {
      if ((await treeToggle.getAttribute('aria-pressed')) !== 'true') await treeToggle.click()
      await expect(treeToggle).toHaveAttribute('aria-pressed', 'true')
    }

    // Toasts auto-dismiss after 3 s, shorter than a clipboard poll, so record them as they mount.
    const toasts = await recordToasts(page)
    toastEntries = () => toasts.evaluate(({ entries }) => entries.slice())
    stopToasts = async () => {
      await toasts.evaluate(({ stop }) => stop())
      await toasts.dispose()
    }
    const copiedCount = async () =>
      (await toastEntries()).filter((entry) => entry.role === 'status' && entry.text === COPIED_TOAST).length
    let copied = 0
    const menus = page.getByRole('menu')
    const openCopySubmenu = async (target: Locator, step: string) => {
      await target.click({ button: 'right' })
      const trigger = page.getByRole('menuitem', { name: 'Copy', exact: true })
      await expect(trigger).toBeVisible()
      await trigger.hover()
      const submenu = menus.filter({ has: page.getByRole('menuitem', { name: /^Copy File/ }) }).last()
      await submenu.waitFor({ state: 'visible', timeout: 2_000 }).catch(() => trigger.click())
      await expect(submenu).toBeVisible()
      // The breadcrumb menu opens on pending items and resolves the probe afterwards.
      await expect(
        submenu.getByRole('menuitem', { name: /^Copy File/ }),
        `${step}: availability probe settled`
      ).not.toHaveText(/checking/, { timeout: 10_000 })
      return submenu
    }
    const labels = async (submenu: Locator) =>
      (await submenu.getByRole('menuitem').allTextContents()).map((text) => text.trim()).filter(Boolean)
    const copyFileItem = (submenu: Locator) => submenu.getByRole('menuitem', { name: 'Copy File', exact: true })
    const closeMenus = async () => {
      for (let i = 0; i < 3 && (await menus.first().isVisible()); i++) await page.keyboard.press('Escape')
      await expect(menus).toBeHidden()
    }
    const expectCopiedToast = async (step: string) => {
      await expect.poll(copiedCount, { message: `${step}: exactly one Copied! toast` }).toBe(copied + 1)
      copied += 1
    }
    const expectFileOnClipboard = async (target: string, step: string) => {
      await expect
        .poll(clipboardFiles, {
          timeout: 15_000,
          message: `${step}: the OS clipboard must carry the copied file itself`
        })
        .toContain(pathKey(target))
      const snapshot = await readSystemClipboard(platform)
      await attachClipboard(snapshot, step)
      const text = snapshot.text.trim()
      expect(text && pathKey(text), `${step}: the file itself is copied, not its path`).not.toBe(pathKey(target))
      expect(text, `${step}: the file itself is copied, not its name`).not.toBe(basename(target))
    }
    const copyFile = async (submenu: Locator, target: string, step: string) => {
      await copyFileItem(submenu).click()
      await expectCopiedToast(step)
      await expectFileOnClipboard(target, step)
    }
    const copyText = async (submenu: Locator, label: string, step: string, matches: (text: string) => boolean) => {
      await submenu.getByRole('menuitem', { name: label, exact: true }).click()
      await expectCopiedToast(step)
      await expect
        .poll(async () => matches(await readText()), { message: `${step}: puts ${label} on the clipboard as text` })
        .toBe(true)
      const snapshot = await readSystemClipboard(platform)
      await attachClipboard(snapshot, step)
      expect(snapshot.files, `${step}: a text copy replaces the file entry`).toEqual([])
    }
    const expectUnavailableIsInert = async (submenu: Locator, step: string) => {
      const item = submenu.getByRole('menuitem', { name: UNAVAILABLE_LABEL, exact: true })
      await expect(item, `${step}: the entry is disabled`).toHaveAttribute('aria-disabled', 'true')
      await setClipboardText('MP167_UNCHANGED')
      const before = await copiedCount()
      await item.click({ force: true })
      await page.waitForTimeout(800)
      expect(await readText(), `${step}: a disabled Copy File must not touch the clipboard`).toBe('MP167_UNCHANGED')
      expect((await readSystemClipboard(platform)).files, `${step}: no file either`).toEqual([])
      expect(await copiedCount(), `${step}: no success toast`).toBe(before)
      await closeMenus()
    }

    // 1) File tree: the four entries in order, and Copy File puts the file itself on the OS clipboard.
    await setClipboardText('MP167_BEFORE_TREE_COPY')
    let submenu = await openCopySubmenu(row(rootName), 'tree file row')
    expect(await labels(submenu), 'tree file row Copy submenu').toEqual(FILE_LABELS)
    await copyFileItem(submenu).click()
    await expect(page.getByRole('status').filter({ hasText: COPIED_TOAST }).first()).toBeVisible()
    await expectCopiedToast('tree row Copy File')
    await expectFileOnClipboard(rootPath, 'tree row Copy File')
    await screenshot('MP-167 tree row Copy File')

    // 2) Breadcrumb of the open file: five entries, same outcome.
    await row(rootName).click()
    await expect(fileTab(rootName)).toHaveAttribute('aria-selected', 'true')
    await expect(breadcrumb).toBeVisible()
    submenu = await openCopySubmenu(crumb(rootName), 'breadcrumb root file')
    expect(await labels(submenu), 'breadcrumb file Copy submenu').toEqual(OPEN_FILE_LABELS)
    await screenshot('MP-167 breadcrumb Copy submenu')
    await copyFile(submenu, rootPath, 'breadcrumb root file Copy File')

    // 3) Folder segment of the breadcrumb copies the folder.
    const folderRow = row(folderName)
    await revealTree()
    if ((await folderRow.getAttribute('aria-expanded')) !== 'true') await folderRow.click()
    await expect(folderRow).toHaveAttribute('aria-expanded', 'true')
    await row(innerName).click()
    await expect(fileTab(innerName)).toHaveAttribute('aria-selected', 'true')
    await expect(crumb(folderName)).toBeVisible()
    submenu = await openCopySubmenu(crumb(folderName), 'breadcrumb folder')
    expect(await labels(submenu), 'breadcrumb folder Copy submenu').toEqual(FILE_LABELS)
    await copyFile(submenu, folderPath, 'breadcrumb folder Copy File')

    // 4) The four text entries keep putting text on the clipboard.
    for (const [label, expected] of [
      ['File Content', innerContent],
      ['Absolute Path', innerPath],
      ['Relative Path', innerRelative],
      ['File Name', innerName]
    ] as const) {
      submenu = await openCopySubmenu(crumb(innerName), 'breadcrumb open file')
      expect(await labels(submenu), 'breadcrumb open file Copy submenu').toEqual(OPEN_FILE_LABELS)
      const isAbsolute = label === 'Absolute Path'
      await copyText(submenu, label, `breadcrumb ${label}`, (text) =>
        isAbsolute ? pathKey(text) === pathKey(expected) : text === expected
      )
    }

    // 5) Folder row of the file tree copies the folder.
    await revealTree()
    submenu = await openCopySubmenu(folderRow, 'tree folder row')
    expect(await labels(submenu), 'tree folder row Copy submenu').toEqual(FILE_LABELS)
    await copyFile(submenu, folderPath, 'tree folder row Copy File')

    // 6) The pane closes the active tab once its file leaves the tree; a deleted target stays reachable
    //    through the tab of a file that was deleted while another file was active.
    await revealTree()
    await row(rootName).click()
    await expect(fileTab(rootName)).toHaveAttribute('aria-selected', 'true')
    await unlink(innerPath)
    await expect(row(innerName)).toHaveCount(0)
    await header.getByRole('button', { name: `Close ${rootName}`, exact: true }).click()
    await expect(fileTab(rootName)).toHaveCount(0)
    await expect(fileTab(innerName)).toHaveAttribute('aria-selected', 'true')
    submenu = await openCopySubmenu(fileTab(innerName), 'deleted target')
    expect(await labels(submenu), 'deleted target Copy submenu').toEqual([
      'Absolute Path',
      'Relative Path',
      'File Name',
      UNAVAILABLE_LABEL
    ])
    await screenshot('MP-167 deleted target Copy submenu')
    await expectUnavailableIsInert(submenu, 'deleted target')

    // 7) Unreadable target (POSIX modes only).
    if (mac) {
      await chmod(lockedPath, 0o000)
      locked = true
      await revealTree()
      submenu = await openCopySubmenu(row(lockedName), 'unreadable target')
      expect(await labels(submenu), 'unreadable target Copy submenu').toEqual([
        'Absolute Path',
        'Relative Path',
        'File Name',
        UNAVAILABLE_LABEL
      ])
      await expectUnavailableIsInert(submenu, 'unreadable target')
    }

    // 8) Both IPC routes with both handle kinds; the menus above only ever send path handles.
    const fileRequest = async <R extends FileRoute>(route: R, input: InputFor<R>): Promise<IpcResult<OutputFor<R>>> =>
      (await page.evaluate(({ route, input }) => window.api.ipcApi.request(route, input), {
        route,
        input
      })) as IpcResult<OutputFor<R>>
    const entry = await fileRequest('file.ensure_external_entry', { externalPath: rootPath, cleanupPolicy: 'manual' })
    expect(entry.ok, JSON.stringify(entry)).toBe(true)
    const entryId = entry.ok ? entry.data.id : ''
    expect(await fileRequest('file.get_clipboard_status', { kind: 'path', path: rootPath })).toEqual({
      ok: true,
      data: { ok: true }
    })
    expect(await fileRequest('file.get_clipboard_status', { kind: 'entry', entryId })).toEqual({
      ok: true,
      data: { ok: true }
    })
    expect(await fileRequest('file.get_clipboard_status', { kind: 'path', path: innerPath })).toEqual({
      ok: true,
      data: { ok: false, reason: 'missing' }
    })
    expect(await fileRequest('file.copy_to_clipboard', { kind: 'path', path: innerPath })).toMatchObject({ ok: false })
    if (mac) {
      expect(await fileRequest('file.get_clipboard_status', { kind: 'path', path: lockedPath })).toEqual({
        ok: true,
        data: { ok: false, reason: 'inaccessible' }
      })
    }
    for (const [handle, target, step] of [
      [{ kind: 'path', path: folderPath }, folderPath, 'IPC path handle'],
      [{ kind: 'entry', entryId }, rootPath, 'IPC entry handle']
    ] as const) {
      expect(await fileRequest('file.copy_to_clipboard', handle), step).toMatchObject({ ok: true })
      await expectFileOnClipboard(target, step)
    }
  } finally {
    await stopToasts().catch(() => undefined)
    if (locked) await chmod(lockedPath, 0o644).catch(() => undefined)
    await page.evaluate((value) => window.api.preference.set('menu.presentation_mode', value), menuMode)
  }
}

async function recordToasts(page: Page) {
  return page.evaluateHandle(() => {
    const entries: { role: string; text: string }[] = []
    const seen = new WeakSet<Element>()
    const record = () => {
      for (const node of document.querySelectorAll<HTMLElement>(
        '[aria-label="notifications"] [role="status"], [aria-label="notifications"] [role="alert"]'
      )) {
        if (seen.has(node)) continue
        seen.add(node)
        entries.push({ role: node.getAttribute('role') ?? '', text: (node.textContent ?? '').trim() })
      }
    }
    const observer = new MutationObserver(record)
    observer.observe(document.documentElement, { childList: true, subtree: true })
    return { entries, stop: () => observer.disconnect() }
  })
}
