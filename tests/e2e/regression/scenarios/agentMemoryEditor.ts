import { spawn } from 'node:child_process'
import { closeSync, openSync } from 'node:fs'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import type { AgentEntity } from '@shared/data/types/agent'
import type { IpcResult } from '@shared/ipc/errors/IpcError'
import type { OutputFor } from '@shared/ipc/types'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { setOwnedMainWindowFocus } from '../../../../scripts/e2e/regression/debugBridge'
import { observeExternalResource, registerExternalResource } from '../../../../scripts/e2e/regression/externalResources'
import { isPathInside } from '../../../../scripts/e2e/regression/paths'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import type { Platform } from '../../../../scripts/e2e/regression/types'
import { createAgent, selectAgent } from '../helpers/agents'
import type { RegressionApp } from '../RegressionApp'

const MARKER = 'MP-170'
const JOURNAL_READONLY =
  'The event log is appended by the Agent and is read-only here; it cannot be replaced from the app.'
const TRUNCATED_READONLY = 'This file is larger than 1 MB and is read-only here. Open the folder to edit it.'
const CONFLICT =
  'This file changed in another session and has been reloaded. Review the latest content before saving again.'
const DISCARD_TITLE = 'Discard unsaved changes?'
// 17 × 64 KiB of padding clears the 1 MB viewer slice without a slow single huge word.
const oversize = (head: string, tail: string) =>
  [head, ...Array<string>(17).fill('x'.repeat(64 * 1024)), tail].join('\n')

/**
 * Makes a memory file unreadable by the application: POSIX mode bits on macOS; on Windows an
 * exclusive handle in a helper process, because the owner can still read a read-only file there.
 * Returns the release function; the release must run even when a step fails.
 */
async function makeUnreadable(platform: Platform, file: string): Promise<() => Promise<void>> {
  if (platform === 'macos') {
    await chmod(file, 0o000)
    return () => chmod(file, 0o600)
  }
  const release = `${file}.mp170-release`
  const utf16 = (value: string) => Buffer.from(value, 'utf16le').toString('base64')
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$file = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${utf16(file)}'))`,
    `$release = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${utf16(release)}'))`,
    "$stream = [IO.File]::Open($file, 'Open', 'Read', 'None')",
    'while (-not [IO.File]::Exists($release)) { Start-Sleep -Milliseconds 200 }',
    '$stream.Close()'
  ].join('\n')
  const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    stdio: 'ignore',
    windowsHide: true
  })
  const exited = new Promise<void>((resolve) => holder.once('exit', () => resolve()))
  await expect
    .poll(() => {
      try {
        closeSync(openSync(file, 'r'))
        return 'readable'
      } catch (error) {
        return (error as NodeJS.ErrnoException).code ?? String(error)
      }
    })
    .toBe('EBUSY')
  return async () => {
    await writeFile(release, '')
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 10_000))])
    if (holder.exitCode === null) holder.kill()
    await rm(release, { force: true })
  }
}

export async function agentMemoryEditor(
  app: RegressionApp,
  page: Page,
  testInfo: TestInfo,
  { model, providerId }: { model: string; providerId: string }
): Promise<void> {
  const platform = app.record.platform
  const view = page.locator('[data-ui~="agent.view"]:visible').first()
  const dialogNamed = (name: string) => page.getByRole('dialog', { name, exact: true })
  const toast = (role: 'status' | 'alert', text: string) => page.getByRole(role).getByText(text, { exact: true })
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  /** Opens the Agent edit dialog from its list group, as a user does. */
  const openAgentEditor = async (name: string): Promise<Locator> => {
    await selectAgent(page, name)
    const entry = view
      .locator('div[class~="group/resource-list-group"]')
      .filter({ has: page.getByRole('button', { name, exact: true }) })
    await expect(entry).toHaveCount(1)
    const header = entry.getByRole('button', { name, exact: true })
    await header.hover()
    const more = entry.getByRole('button', { name: 'More', exact: true })
    await expect(more).toBeVisible()
    await more.click()
    await page.getByRole('menuitem', { name: 'Edit Agent', exact: true }).click()
    const dialog = dialogNamed('Edit Agent')
    await expect(dialog).toBeVisible()
    return dialog
  }
  const openMemoryFrom = async (settings: Locator): Promise<Locator> => {
    await settings
      .getByRole('region', { name: 'Advanced', exact: true })
      .getByRole('button', { name: 'Memory', exact: true })
      .click()
    const memory = dialogNamed('Memory')
    await expect(memory.getByRole('region', { name: 'Agent Memory', exact: true })).toBeVisible()
    return memory
  }
  const openMemoryPage = async (name: string) => openMemoryFrom(await openAgentEditor(name))
  /** Switches a non-empty file page from preview to its editor and returns the editable content. */
  const startEditing = async (dialog: Locator): Promise<Locator> => {
    const toggle = dialog.getByRole('button', { name: 'Edit', exact: true })
    await expect(toggle).toBeVisible()
    await toggle.click()
    const editor = dialog.locator('.cm-content[contenteditable="true"]')
    await expect(editor).toBeVisible()
    return editor
  }
  const memoryFiles = [
    { button: /^Persona$/, title: 'Persona' },
    { button: /^User profile$/, title: 'User profile' },
    { button: /^Durable knowledge$/, title: 'Durable knowledge' },
    { button: /^Event log/, title: 'Event log' }
  ]
  const agentName = app.resourceName('Memory Agent')
  const freshAgentName = app.resourceName('Memory Empty Agent')
  const previousMenu = await page.evaluate(() => window.api.preference.get('menu.presentation_mode'))
  let releaseUnreadable: (() => Promise<void>) | undefined
  try {
    testInfo.annotations.push(
      {
        type: 'data-source',
        description:
          'Memory files are seeded on disk under Data/Agents/<agentId> exactly where the Agent runtime writes them; ' +
          'external edits, oversize files and unreadable states come from the test process. No model is involved.'
      },
      {
        type: 'uncovered',
        description:
          'Sub-pages of the configuration dialog have no tab strip: leaving a memory file through Back guards the draft ' +
          'before another file or configuration page can be opened.'
      },
      {
        type: 'uncovered',
        description: 'The current product exposes Copy, Refresh and Open folder as direct buttons, not a More menu.'
      },
      {
        type: 'uncovered',
        description:
          'No dedicated Create file button exists; a missing memory file is created by typing in its editor and saving.'
      }
    )
    await page.evaluate(() => window.api.preference.set('menu.presentation_mode', 'cherry'))
    await createAgent(page, {
      name: agentName,
      runtime: 'Claude Agent',
      model,
      providerId,
      permission: 'Ask Before Acting'
    })

    const resolveAgentDirectory = async (name: string) => {
      const resolved = await page.evaluate(async (name) => {
        const agents = await window.api.dataApi.request({
          id: 'mp170-agents',
          method: 'GET',
          path: '/agents',
          params: { limit: 500 }
        })
        if (agents.status !== 200) throw new Error('Cannot list the case Agent')
        const agent = (agents.data as { items: AgentEntity[] }).items.find((item) => item.name === name)
        if (!agent) throw new Error(`Case Agent is missing: ${name}`)
        const info = (await window.api.ipcApi.request('app.get_info')) as IpcResult<OutputFor<'app.get_info'>>
        if (!info.ok) throw new Error(info.error.message)
        return { id: agent.id, appDataPath: info.data.appDataPath }
      }, name)
      expect(isPathInside(app.paths.profiles, resolved.appDataPath)).toBe(true)
      return { id: resolved.id, directory: join(resolved.appDataPath, 'Data', 'Agents', resolved.id) }
    }
    const agent = await resolveAgentDirectory(agentName)
    const memoryDir = join(agent.directory, 'memory')
    await mkdir(memoryDir, { recursive: true })
    const seeded = {
      soul: {
        path: join(agent.directory, 'SOUL.md'),
        content: `# ${MARKER} persona\n\n${MARKER} persona line one.\n`
      },
      user: {
        path: join(agent.directory, 'USER.md'),
        content: `# ${MARKER} user profile\n\n${MARKER} prefers concise answers.\n`
      },
      fact: {
        path: join(agent.directory, 'memory', 'FACT.md'),
        content: `# ${MARKER} durable knowledge\n\n- ${MARKER} fact: the project uses pnpm.\n`
      },
      journal: {
        path: join(agent.directory, 'memory', 'JOURNAL.jsonl'),
        content: `{"type":"observation","text":"${MARKER} journal entry"}\n`
      }
    }
    for (const file of Object.values(seeded)) await writeFile(file.path, file.content)

    // 1) Memory lives in the Agent configuration; the conversation toolbar has no entry of its own.
    await expect(view.getByRole('button', { name: 'Memory', exact: true })).toHaveCount(0)
    const settings = await openAgentEditor(agentName)
    await settings.getByRole('button', { name: /^Built-in tools:/ }).click()
    const tools = dialogNamed('Built-in tools')
    const memorySwitch = tools.getByRole('switch', { name: 'Memory', exact: true })
    await expect(memorySwitch).toBeVisible()
    if (!(await memorySwitch.isChecked())) await memorySwitch.click()
    await expect(memorySwitch).toBeChecked()
    await tools.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(settings).toBeVisible()
    const memory = await openMemoryFrom(settings)
    await expect(memory).toContainText('Agent Memory')

    // 2) Every memory file opens; an unreadable file is a readable error, never a blank page.
    for (const item of memoryFiles) {
      await memory.getByRole('button', { name: item.button }).click()
      const file = dialogNamed(item.title)
      await expect(file).toContainText(MARKER)
      if (item.title === 'Event log') await expect(file.getByText(JOURNAL_READONLY, { exact: true })).toBeVisible()
      else await expect(file.getByRole('button', { name: 'Edit', exact: true })).toBeVisible()
      await file.getByRole('button', { name: 'Back', exact: true }).click()
      await expect(memory).toBeVisible()
    }
    releaseUnreadable = await makeUnreadable(platform, seeded.soul.path)
    await memory.getByRole('button', { name: 'Refresh', exact: true }).click()
    await expect(memory.getByText('Failed to read the memory files.', { exact: true })).toBeVisible()
    await expect(memory.getByRole('button', { name: 'Retry', exact: true })).toBeVisible()
    await expect(memory.getByRole('button', { name: /^Persona$/ })).toHaveCount(0)
    await screenshot('MP-170 unreadable memory file shows a readable error')
    await releaseUnreadable()
    releaseUnreadable = undefined
    await memory.getByRole('button', { name: 'Retry', exact: true }).click()
    await expect(memory.getByRole('button', { name: /^Persona$/ })).toBeVisible()
    await expect(memory.getByText('Failed to read the memory files.', { exact: true })).toHaveCount(0)

    // 3) Saving is explicit and survives closing the dialog.
    await memory.getByRole('button', { name: /^Persona$/ }).click()
    const persona = dialogNamed('Persona')
    let editor = await startEditing(persona)
    await expect(editor).toHaveAttribute('aria-label', 'Edit SOUL.md')
    const savedSoul = `${seeded.soul.content}\n${MARKER} saved from the editor.\n`
    await editor.fill(savedSoul)
    await expect(persona.getByRole('button', { name: 'Save', exact: true })).toBeVisible()
    await persona.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(toast('status', 'Saved')).toBeVisible()
    await expect(persona.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0)
    expect(await readFile(seeded.soul.path, 'utf8')).toBe(savedSoul)
    await persona.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(persona).toBeHidden()
    await openMemoryPage(agentName)
    await dialogNamed('Memory')
      .getByRole('button', { name: /^Persona$/ })
      .click()
    await expect(persona).toContainText('saved from the editor.')
    await screenshot('MP-170 explicit save persisted after reopening')

    // 4) Unsaved drafts survive Cancel and are discarded only on confirmation, whatever the way out.
    const discard = dialogNamed(DISCARD_TITLE)
    const draft = `${savedSoul}${MARKER} unsaved draft\n`
    const expectDiscardPrompt = async () => {
      await expect(discard).toBeVisible()
      await expect(discard).toContainText('The current file has unsaved changes. Continuing will discard them.')
    }
    editor = await startEditing(persona)
    await editor.fill(draft)
    await persona.getByRole('button', { name: 'Back', exact: true }).click()
    await expectDiscardPrompt()
    await discard.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(discard).toBeHidden()
    await expect(editor).toContainText('unsaved draft')
    await expect(persona.getByRole('button', { name: 'Save', exact: true })).toBeVisible()
    await persona.getByRole('button', { name: 'Back', exact: true }).click()
    await expectDiscardPrompt()
    await discard.getByRole('button', { name: 'Discard changes', exact: true }).click()
    await expect(discard).toBeHidden()
    await expect(memory).toBeVisible()
    expect(await readFile(seeded.soul.path, 'utf8')).toBe(savedSoul)
    await memory.getByRole('button', { name: /^User profile$/ }).click()
    await expect(dialogNamed('User profile')).toContainText('prefers concise answers.')
    await dialogNamed('User profile').getByRole('button', { name: 'Back', exact: true }).click()
    await expect(memory).toBeVisible()
    await memory.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(settings).toBeVisible()
    await expect(discard).toHaveCount(0)
    await settings.getByRole('button', { name: /^Built-in tools:/ }).click()
    await expect(tools).toBeVisible()
    await tools.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(settings).toBeVisible()
    await openMemoryFrom(settings)
    await dialogNamed('Memory')
      .getByRole('button', { name: /^Persona$/ })
      .click()
    editor = await startEditing(persona)
    await editor.fill(draft)
    await persona.getByRole('button', { name: 'Close', exact: true }).click()
    await expectDiscardPrompt()
    await discard.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(discard).toBeHidden()
    await expect(persona).toBeVisible()
    await expect(editor).toContainText('unsaved draft')
    await persona.getByRole('button', { name: 'Close', exact: true }).click()
    await expectDiscardPrompt()
    await discard.getByRole('button', { name: 'Discard changes', exact: true }).click()
    await expect(persona).toBeHidden()
    expect(await readFile(seeded.soul.path, 'utf8')).toBe(savedSoul)
    await screenshot('MP-170 closing with a draft asks before discarding')

    // 5) Copy, Refresh and Open folder each give feedback and leave the content alone.
    await openMemoryPage(agentName)
    await dialogNamed('Memory')
      .getByRole('button', { name: /^Persona$/ })
      .click()
    await expect(persona).toContainText('saved from the editor.')
    await persona.getByRole('button', { name: 'Copy content', exact: true }).click()
    await expect(toast('status', 'Copied')).toBeVisible()
    await expect
      .poll(() => page.evaluate(async () => (await navigator.clipboard.readText()).replace(/\r\n/g, '\n')))
      .toBe(savedSoul)
    const refreshedSoul = `${savedSoul}${MARKER} changed outside the app\n`
    await writeFile(seeded.soul.path, refreshedSoul)
    await persona.getByRole('button', { name: 'Refresh', exact: true }).click()
    await expect(persona).toContainText('changed outside the app')
    expect(await readFile(seeded.soul.path, 'utf8')).toBe(refreshedSoul)
    const folder = registerExternalResource(app.paths, platform, { kind: 'folder', path: seeded.soul.path })
    await persona.getByRole('button', { name: 'Open folder', exact: true }).click()
    await expect.poll(() => observeExternalResource(app.paths, folder), { timeout: 20_000 }).toBe(true)
    await testInfo.attach('MP-170 folder opened in the file manager', {
      body: JSON.stringify({ platform, directory: agent.directory }),
      contentType: 'application/json'
    })
    expect(await readFile(seeded.soul.path, 'utf8')).toBe(refreshedSoul)
    await setOwnedMainWindowFocus(app.record, true)
    await page.bringToFront()
    await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true)

    // 6) The event log is view-only.
    await persona.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(memory.getByRole('button', { name: 'Event log: Read-only', exact: true })).toBeVisible()
    await memory.getByRole('button', { name: /^Event log/ }).click()
    const journal = dialogNamed('Event log')
    await expect(journal).toContainText(`${MARKER} journal entry`)
    await expect(journal.getByText(JOURNAL_READONLY, { exact: true })).toBeVisible()
    await expect(journal.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0)
    await expect(journal.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0)
    await expect(journal.locator('.cm-content')).toHaveCount(0)

    // 7) Files over 1 MB are view-only: the head for documents, the tail for the event log.
    await journal.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(memory).toBeVisible()
    await writeFile(seeded.user.path, oversize(`${MARKER} user head`, `${MARKER} user tail`))
    await writeFile(seeded.journal.path, oversize(`${MARKER} journal head`, `${MARKER} journal tail`))
    await memory.getByRole('button', { name: 'Refresh', exact: true }).click()
    await expect(memory.getByRole('button', { name: 'User profile: Read-only', exact: true })).toBeVisible()
    await memory.getByRole('button', { name: /^User profile/ }).click()
    const profile = dialogNamed('User profile')
    await expect(profile.getByText(TRUNCATED_READONLY, { exact: true })).toBeVisible()
    await expect(profile.getByText('Only the first 1 MB is shown', { exact: true })).toBeVisible()
    await expect(profile).toContainText(`${MARKER} user head`, { timeout: 60_000 })
    await expect(profile).not.toContainText(`${MARKER} user tail`)
    await expect(profile.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0)
    await expect(profile.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0)
    await profile.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(memory).toBeVisible()
    await memory.getByRole('button', { name: /^Event log/ }).click()
    await expect(journal.getByText('Only the last 1 MB is shown', { exact: true })).toBeVisible()
    await expect(journal).toContainText(`${MARKER} journal tail`)
    await expect(journal).not.toContainText(`${MARKER} journal head`)
    await screenshot('MP-170 oversize memory files are view-only slices')

    // 8) Saving over a file changed elsewhere reloads it first instead of overwriting silently.
    await journal.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(memory).toBeVisible()
    await writeFile(seeded.user.path, seeded.user.content)
    await memory.getByRole('button', { name: 'Refresh', exact: true }).click()
    await expect(memory.getByRole('button', { name: 'User profile', exact: true })).toBeVisible()
    await memory.getByRole('button', { name: 'User profile', exact: true }).click()
    await expect(profile).toContainText('prefers concise answers.')
    editor = await startEditing(profile)
    await expect(editor).toHaveAttribute('aria-label', 'Edit USER.md')
    await editor.fill(`${seeded.user.content}${MARKER} typed before the external change\n`)
    const externalUser = `${seeded.user.content}${MARKER} written by another session\n`
    await writeFile(seeded.user.path, externalUser)
    await profile.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(toast('alert', CONFLICT)).toBeVisible()
    expect(await readFile(seeded.user.path, 'utf8')).toBe(externalUser)
    await expect(profile.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0)
    await expect(profile.locator('.cm-content')).toContainText('written by another session')
    await expect(profile.locator('.cm-content')).not.toContainText('typed before the external change')
    await screenshot('MP-170 external change reloads instead of overwriting')
    await profile.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(profile).toBeHidden()

    // 9) A new Agent has no memory yet; a missing file is created from its editor.
    await createAgent(page, {
      name: freshAgentName,
      runtime: 'Claude Agent',
      model,
      providerId,
      permission: 'Ask Before Acting'
    })
    await expect(view.getByRole('button', { name: 'Memory', exact: true })).toHaveCount(0)
    const fresh = await resolveAgentDirectory(freshAgentName)
    const freshMemory = await openMemoryPage(freshAgentName)
    await freshMemory.getByRole('button', { name: /^Persona$/ }).click()
    const freshPersona = dialogNamed('Persona')
    await expect(freshPersona).toContainText('This file is empty.')
    await expect(freshPersona.locator('.cm-content[contenteditable="true"]')).toBeVisible()
    await freshPersona.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(freshMemory).toBeVisible()
    await freshMemory.getByRole('button', { name: /^Durable knowledge$/ }).click()
    const freshFact = dialogNamed('Durable knowledge')
    await expect(freshFact).toContainText('File not found.')
    const created = `${MARKER} created from the editor\n`
    await freshFact.locator('.cm-content[contenteditable="true"]').fill(created)
    await freshFact.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(toast('status', 'Saved')).toBeVisible()
    expect(await readFile(join(fresh.directory, 'memory', 'FACT.md'), 'utf8')).toBe(created)
    await freshFact.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(freshMemory).toBeVisible()
    await freshMemory.getByRole('button', { name: /^Durable knowledge$/ }).click()
    await expect(freshFact).toContainText('created from the editor.')
    await expect(freshFact.getByText('File not found.', { exact: true })).toHaveCount(0)
    await screenshot('MP-170 missing memory file created from the editor')
    await freshFact.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(freshFact).toBeHidden()
  } finally {
    const errors: string[] = []
    await releaseUnreadable?.().catch((error: unknown) => errors.push(String(error)))
    const cleanupErrors = await page
      .evaluate(
        async ({ menu, names }) => {
          await window.api.preference.set('menu.presentation_mode', menu)
          const errors: string[] = []
          const agents = await window.api.dataApi.request({
            id: 'mp170-cleanup-agents',
            method: 'GET',
            path: '/agents',
            params: { limit: 500 }
          })
          if (agents.status !== 200) return ['Cannot list case Agents for cleanup']
          for (const agent of (agents.data as { items: AgentEntity[] }).items.filter(({ name }) =>
            names.includes(name)
          )) {
            const deleted = (await window.api.ipcApi.request('ai.agent.delete_permanently', {
              agentId: agent.id,
              deleteSessions: true
            })) as IpcResult<{ deleted: boolean }>
            if (!deleted.ok || !deleted.data.deleted) errors.push(`Cannot delete case Agent ${agent.id}`)
          }
          return errors
        },
        { menu: previousMenu, names: [agentName, freshAgentName] }
      )
      .catch((error: unknown) => [String(error)])
    expect.soft([...errors, ...cleanupErrors], 'Case cleanup must leave no resources or preferences behind').toEqual([])
  }
}
