import { execFileSync } from 'node:child_process'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, type Page, type TestInfo } from '@playwright/test'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import {
  closeExternalText,
  openExternalText,
  sendSystemHotkey
} from '../../../../scripts/e2e/regression/systemAutomation'
import { createAgent, openAgentFiles, selectAgentWorkspace, startNewAgentTask } from '../helpers/agents'
import { ensureCustomChatProvider } from '../helpers/models'
import { closeSettings } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

export async function agentFilePreview(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const original = 'def add(a, b):\n    return a + b\n'
  const expected = '# Add two numbers.\ndef add_numbers(a, b):\n    return a + b\n'
  const target = join(app.paths.workspace, 'code', 'sample.py')
  const git = (...args: string[]) => execFileSync('git', ['-C', app.paths.workspace, ...args], { encoding: 'utf8' })
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  await mkdir(join(app.paths.workspace, 'code'), { recursive: true })
  await writeFile(target, original)
  await writeFile(join(app.paths.workspace, 'code', 'untouched.py'), 'UNCHANGED = True\n')
  git('init')
  git('add', '.')
  const initialStatus = git('status', '--porcelain')
  expect(git('diff')).toBe('')
  const baseline = new Map<string, string>()
  for (const entry of await readdir(app.paths.workspace, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && !entry.parentPath.includes(`${join(app.paths.workspace, '.git')}`)) {
      const path = join(entry.parentPath, entry.name)
      baseline.set(path, await readFile(path, 'utf8'))
    }
  }

  // Mock model decisions; real runtime tool execution and filesystem effects.
  const providerId = await ensureCustomChatProvider(app, page)
  await closeSettings(page)
  const agentName = app.resourceName(`File preview ${Date.now()}`)
  await createAgent(page, {
    name: agentName,
    runtime: 'Pi',
    permission: 'Full Access',
    providerId,
    model: app.config.customProvider.chatModel
  })
  const registered = await page.evaluate(
    (path) => window.api.ipcApi.request('ai.agent.workspace.register', { path }),
    app.paths.workspace
  )
  expect(registered).toMatchObject({ ok: true })
  await startNewAgentTask(page, agentName)
  await selectAgentWorkspace(app, page)
  const view = page.locator('[data-ui~="agent.view"]:visible').first()
  const messages = view.locator('[data-ui~="chat.message"]:visible')
  const composer = view.locator('[data-ui~="chat.composer"] [contenteditable="true"]').first()
  const pane = await openAgentFiles(page)
  const header = pane.getByTestId('agent-resource-header')
  const fileTab = header.getByRole('tab', { name: 'sample.py', exact: true })
  const preview = pane.getByTestId('artifact-file-preview-overlay')
  const tree = pane.getByRole('tree')
  const loadError = pane.getByText("Couldn't load workspace files", { exact: true })
  await expect(loadError.or(tree.getByRole('treeitem').first())).toBeVisible()
  await screenshot('MP-52 workspace file panel')
  await expect(loadError, 'Workspace files must load before testing preview cache invalidation').toHaveCount(0)
  const openSample = async () => {
    const code = tree.getByRole('treeitem', { name: 'code', exact: true })
    await expect(code).toBeVisible()
    if ((await code.getAttribute('aria-expanded')) !== 'true') await code.click()
    await tree.getByRole('treeitem', { name: 'sample.py', exact: true }).click()
    await expect(fileTab).toHaveAttribute('aria-selected', 'true')
    await expect(preview).toBeVisible()
  }
  await openSample()
  const expectPreview = async (text: string) => {
    for (const line of text.trimEnd().split('\n')) {
      await expect(preview.getByText(line.trim(), { exact: true })).toBeVisible()
    }
  }
  await expectPreview(original)
  await screenshot('MP-52 original file preview')
  await header.getByRole('button', { name: 'Close sample.py', exact: true }).click()
  await expect(fileTab).toHaveCount(0)
  await expect(preview).toBeHidden()

  await composer.fill(
    'Edit only code/sample.py using exactly one Edit tool call covering the whole file: rename add to add_numbers and add exactly one comment line "# Add two numbers." before the function. Preserve all other bytes, including the final newline. Do not create or modify any other files. Reply MP52_EDIT_DONE.'
  )
  await view.getByRole('button', { name: 'Send', exact: true }).click()
  const edited = messages.filter({ has: page.getByText('MP52_EDIT_DONE', { exact: true }) })
  await expect(edited).toBeVisible({ timeout: 90_000 })
  await expect.poll(() => readFile(target, 'utf8'), { timeout: 30_000 }).toBe(expected)
  const processTrigger = edited.getByTestId('completed-process-trigger')
  await expect(processTrigger).toHaveAccessibleName(/^(?:Multi[_ ]?)?Edit\b/i)
  if ((await processTrigger.getAttribute('aria-expanded')) !== 'true') await processTrigger.press('Enter')
  await expect(processTrigger).toHaveAttribute('aria-expanded', 'true')
  const groupTrigger = edited.getByTestId('child-tool-group').locator('button[data-slot="accordion-trigger"]').first()
  if ((await groupTrigger.isVisible()) && (await groupTrigger.getAttribute('aria-expanded')) === 'false') {
    await groupTrigger.click()
  }
  const editToggle = edited
    .getByTestId('tool-history-content')
    .getByRole('button', { name: 'Open in diff panel', exact: true })
  await expect(editToggle).toHaveCount(1)
  await expect(editToggle).toBeVisible()
  await editToggle.press('Enter')
  await expect(pane.getByTestId('diff-scope-picker')).toHaveText('Tool edit')
  const diff = pane.locator('diffs-container:visible')
  await expect(diff).toBeVisible()
  await expect(diff.getByText('def add(a, b):', { exact: true })).toBeVisible()
  await expect(diff.getByText('# Add two numbers.', { exact: true })).toBeVisible()
  await expect(diff.getByText('def add_numbers(a, b):', { exact: true })).toBeVisible()
  await screenshot('MP-52 tool diff matches disk')
  await openAgentFiles(page)
  await openSample()
  await expectPreview(expected)
  await expect(preview.getByText('def add(a, b):', { exact: true })).toHaveCount(0)
  await expect(page.getByLabel('Unsaved', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('dialog', { name: /File changed on disk|Discard unsaved changes/ })).toHaveCount(0)
  await screenshot('MP-52 latest file preview')

  expect(git('diff', '--name-only')).toBe('code/sample.py\n')
  expect(git('status', '--porcelain')).toBe(initialStatus.replace('A  code/sample.py\n', 'AM code/sample.py\n'))
  for (const [path, contents] of baseline) {
    expect(await readFile(path, 'utf8'), path).toBe(path === target ? expected : contents)
  }
  const mac = app.record.platform === 'macos'
  let observed = ''
  for (let attempt = 1; attempt <= 3; attempt++) {
    await page.evaluate(() => navigator.clipboard.writeText('MP52_COPY_PENDING'))
    observed = 'MP52_COPY_PENDING'
    try {
      openExternalText(app.record.platform, { ...app.paths, fixtures: app.paths.workspace }, target)
      sendSystemHotkey(app.record.platform, [mac ? 'Meta' : 'Control', 'c'])
      try {
        await expect
          .poll(
            () => {
              const text = mac
                ? execFileSync('pbpaste', { encoding: 'utf8', timeout: 10_000 })
                : execFileSync(
                    'powershell.exe',
                    ['-NoProfile', '-NonInteractive', '-Command', '[Console]::Write((Get-Clipboard -Raw))'],
                    { encoding: 'utf8', timeout: 10_000 }
                  )
              observed = text.replace(/\r\n/g, '\n')
              return observed
            },
            { timeout: 10_000 }
          )
          .toBe(expected)
      } catch {
        await testInfo.attach(`MP-52 external copy attempt ${attempt}`, {
          body: JSON.stringify({ attempt, length: observed.length, prefix: observed.slice(0, 40) }),
          contentType: 'application/json'
        })
      }
      if (observed === expected) break
    } finally {
      closeExternalText(app.record.platform)
    }
  }
  expect(observed, `MP-52: 3 次尝试均不一致; last observed=${JSON.stringify(observed)}`).toBe(expected)
  await testInfo.attach(`MP-52 external ${mac ? 'TextEdit' : 'Notepad'} contents`, {
    body: observed,
    contentType: 'text/plain'
  })
}
