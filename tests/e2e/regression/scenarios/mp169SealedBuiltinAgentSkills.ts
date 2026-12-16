import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { LatestAgentSessionResponse } from '@shared/data/api/schemas/agentSessions'
import type { InstalledSkill } from '@shared/data/api/schemas/skills'
import { createUniqueModelId } from '@shared/data/types/model'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { startNewAgentTask } from '../helpers/agents'
import { ensureCustomChatProvider } from '../helpers/models'
import { openConversationListOptions, selectSidebarApp } from '../helpers/navigation'
import { closeSettings } from '../helpers/settings'
import type { RegressionApp } from '../RegressionApp'

const SKILLS_FIXED_HINT = "This Agent's skill list is fixed by the system. It uses only the skills it comes with."
const SKILLS_LINK = /^Skills(:|$)/
const BUILTIN_TOOLS_LINK = /^Built-in tools(:|$)/
const CATALOG_SEARCH = 'Search by name or description...'
const SAMPLE_SKILL = 'skill-sample'
const EDITED_DESCRIPTION = 'MP-169 edited an unrelated field'
const STARTUP_PROMPT = 'Reply with the single word OK.'

type Probe = { records: string[]; disconnect(): void }
type ProbeHost = { __mp169SkillsFlash?: Probe; __mp169ErrorAlerts?: Probe }

/** Mutation probes see every mounted node, so a Skills drill-in that renders for a single frame is still caught. */
async function armSkillsFlashProbe(page: Page): Promise<void> {
  await page.evaluate(() => {
    const host = window as unknown as ProbeHost
    host.__mp169SkillsFlash?.disconnect()
    const records: string[] = []
    const CONTROLS = 'button, [role="tab"], [role="heading"], h1, h2, h3'
    const describe = (element: Element) =>
      `${element.tagName.toLowerCase()}[aria-label=${element.getAttribute('aria-label') ?? ''} text=${(element.textContent ?? '').trim().slice(0, 80)}]`
    const isSkills = (element: Element) =>
      /^Skills(:|$)/.test(element.getAttribute('aria-label') ?? (element.textContent ?? '').trim())
    const observer = new MutationObserver((mutations) => {
      for (const { addedNodes } of mutations) {
        for (const node of addedNodes) {
          if (!(node instanceof Element) || !node.closest('[role="dialog"]')) continue
          if (node.matches(CONTROLS) && isSkills(node)) records.push(describe(node))
          node.querySelectorAll(CONTROLS).forEach((control) => {
            if (isSkills(control)) records.push(describe(control))
          })
        }
      }
    })
    observer.observe(document.body, { subtree: true, childList: true })
    host.__mp169SkillsFlash = { records, disconnect: () => observer.disconnect() }
  })
}

/** Error and warning toasts announce themselves assertively; success toasts stay polite and are ignored. */
async function armErrorAlertProbe(page: Page): Promise<void> {
  await page.evaluate(() => {
    const host = window as unknown as ProbeHost
    host.__mp169ErrorAlerts?.disconnect()
    const records: string[] = []
    const describe = (element: Element) => (element.textContent ?? '').trim().slice(0, 120)
    const observer = new MutationObserver((mutations) => {
      for (const { addedNodes } of mutations) {
        for (const node of addedNodes) {
          if (!(node instanceof Element)) continue
          if (node.matches('[role="alert"][aria-live="assertive"]')) records.push(describe(node))
          node
            .querySelectorAll('[role="alert"][aria-live="assertive"]')
            .forEach((alert) => records.push(describe(alert)))
        }
      }
    })
    observer.observe(document.body, { subtree: true, childList: true })
    host.__mp169ErrorAlerts = { records, disconnect: () => observer.disconnect() }
  })
}

async function readProbe(page: Page, key: 'skillsFlash' | 'errorAlerts'): Promise<string[]> {
  const property = key === 'skillsFlash' ? '__mp169SkillsFlash' : '__mp169ErrorAlerts'
  return page.evaluate((property) => {
    const probe = (window as unknown as Record<string, Probe | undefined>)[property]
    probe?.disconnect()
    return probe?.records ?? []
  }, property)
}

const agentView = (page: Page) => page.locator('[data-ui~="agent.view"]:visible').first()
/** The paged edit dialog keeps one form id across its pages; the title changes with the page. */
const editDialog = (page: Page) => page.getByRole('dialog').filter({ has: page.locator('#resource-edit-dialog-form') })
const capabilitiesOf = (dialog: Locator) => dialog.getByRole('region', { name: 'Capabilities', exact: true })

async function openAgentCatalog(page: Page): Promise<Locator> {
  await selectSidebarApp(page, 'Work')
  const view = agentView(page)
  await expect(view).toBeVisible({ timeout: 30_000 })
  await openConversationListOptions(view)
  await page.getByRole('menuitem', { name: 'Manage Agents', exact: true }).click()
  await expect(view.getByPlaceholder(CATALOG_SEARCH, { exact: true })).toBeVisible()
  return view
}

async function openEditDialog(page: Page, view: Locator, name: string): Promise<Locator> {
  await view.getByPlaceholder(CATALOG_SEARCH, { exact: true }).fill(name)
  const card = view.getByRole('button', { name, exact: true })
  await expect(card).toBeVisible()
  await card.click()
  const dialog = editDialog(page)
  await expect(dialog).toBeVisible()
  return dialog
}

/** Closing flushes the pending auto-save; a discard prompt or lingering dialog means that save failed. */
async function closeEditDialog(page: Page): Promise<void> {
  await editDialog(page).getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page.getByRole('dialog'), 'The edit dialog must close without asking to discard changes').toHaveCount(0)
}

async function listSkills(page: Page, agentId?: string): Promise<InstalledSkill[]> {
  const response = await page.evaluate(
    (agentId) =>
      window.api.dataApi.request({
        id: 'mp169-skills',
        method: 'GET',
        path: '/skills',
        params: agentId ? { agentId } : undefined
      }),
    agentId
  )
  expect(response.status).toBe(200)
  return response.data as InstalledSkill[]
}

async function readAgent(page: Page, agentId: string): Promise<AgentEntity> {
  const response = await page.evaluate(
    (agentId) => window.api.dataApi.request({ id: 'mp169-agent', method: 'GET', path: `/agents/${agentId}` }),
    agentId
  )
  expect(response.status).toBe(200)
  return response.data as AgentEntity
}

export async function mp169SealedBuiltinAgentSkills(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  testInfo.annotations.push({
    type: 'data-source',
    description:
      'Local mock model answers the sealed Cherry Support startup turn; the edit dialog, auto-save, skill toggles and session creation are the real product.'
  })
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))

  const providerId = await ensureCustomChatProvider(app, page)
  await closeSettings(page)

  const agentsResponse = await page.evaluate(() =>
    window.api.dataApi.request({ id: 'mp169-agents', method: 'GET', path: '/agents', params: { limit: 500 } })
  )
  expect(agentsResponse.status).toBe(200)
  const agents = agentsResponse.data as { page: number; total: number; items: AgentEntity[] }
  expect(agents.page === 1 && agents.items.length === agents.total, 'GET /agents must return the full list').toBe(true)
  // Resolve the sealed agents by role: the seeder names them after the system language, not the UI language.
  const sealed = (role: string) => {
    const matches = agents.items.filter((agent) => agent.configuration?.builtin_role === role)
    expect(matches, `Expected exactly one built-in ${role} agent`).toHaveLength(1)
    return matches[0]
  }
  const support = sealed(BUILTIN_AGENT_ROLE.SUPPORT)
  const doctor = sealed(BUILTIN_AGENT_ROLE.DOCTOR)
  const installedSkills = await listSkills(page)
  const installedSkillNames = new Set(installedSkills.map((skill) => skill.name))

  const assertSealedSettingsPage = async (dialog: Locator, agent: AgentEntity, phase: 'first open' | 'reopen') => {
    await expect(dialog.getByRole('heading', { name: 'Edit Agent', exact: true })).toBeVisible()
    const capabilities = capabilitiesOf(dialog)
    await expect(capabilities).toBeVisible()
    const drillIns = await capabilities
      .getByRole('button')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-label') ?? node.textContent?.trim() ?? ''))
    await testInfo.attach(`${agent.name} capabilities (${phase})`, {
      body: JSON.stringify({ drillIns, skillsNotice: SKILLS_FIXED_HINT }),
      contentType: 'application/json'
    })
    // The sealed agent's Skills row is a read-only notice, never a drill-in to a Skills page.
    await expect(capabilities.getByText('Skills', { exact: true })).toBeVisible()
    await expect(capabilities.getByText(SKILLS_FIXED_HINT, { exact: true })).toBeVisible()
    await expect(capabilities.getByRole('button', { name: SKILLS_LINK })).toHaveCount(0)
    await expect(dialog.getByRole('button', { name: SKILLS_LINK })).toHaveCount(0)
    await expect(dialog.getByRole('heading', { name: 'Skills', exact: true })).toHaveCount(0)
    await screenshot(`MP-169 ${agent.name} edit dialog (${phase})`)
  }
  const assertSealedToolsPage = async (dialog: Locator, agent: AgentEntity, phase: 'first open' | 'reopen') => {
    await capabilitiesOf(dialog).getByRole('button', { name: BUILTIN_TOOLS_LINK }).click()
    await expect(dialog.getByRole('heading', { name: 'Built-in tools', exact: true })).toBeVisible()
    const switches = dialog.getByRole('switch')
    await expect(switches.first()).toBeVisible()
    const switchNames = await switches.evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute('aria-label') ?? '')
    )
    await testInfo.attach(`${agent.name} built-in tools switches (${phase})`, {
      body: JSON.stringify(switchNames),
      contentType: 'application/json'
    })
    expect(
      switchNames.filter((name) => installedSkillNames.has(name)),
      `${agent.name}: the tools page must not offer skill switches`
    ).toEqual([])
    await expect(dialog.getByRole('button', { name: SKILLS_LINK })).toHaveCount(0)
    await expect(dialog.getByText('Skills', { exact: true })).toHaveCount(0)
    await screenshot(`MP-169 ${agent.name} built-in tools page (${phase})`)
    await dialog.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(dialog.getByRole('heading', { name: 'Edit Agent', exact: true })).toBeVisible()
  }
  const assertSealedAgent = async (agent: AgentEntity) => {
    const view = agentView(page)
    await armSkillsFlashProbe(page)
    let dialog = await openEditDialog(page, view, agent.name)
    await assertSealedSettingsPage(dialog, agent, 'first open')
    await assertSealedToolsPage(dialog, agent, 'first open')
    await closeEditDialog(page)
    dialog = await openEditDialog(page, view, agent.name)
    await assertSealedSettingsPage(dialog, agent, 'reopen')
    await assertSealedToolsPage(dialog, agent, 'reopen')
    await closeEditDialog(page)
    const flashed = await readProbe(page, 'skillsFlash')
    expect(flashed, `${agent.name}: a Skills drill-in must never mount, not even briefly`).toEqual([])
  }

  let customAgentId: string | undefined
  let supportSessionId: string | undefined
  let descriptionEdited = false
  // skill-sample is a shared fixture: undo whatever this case changed about it.
  let sampleSkill: InstalledSkill | undefined
  let sampleInstalled = false
  let sampleGlobalEnabled: boolean | undefined
  try {
    await openAgentCatalog(page)
    await assertSealedAgent(support)
    await assertSealedAgent(doctor)

    const agentName = app.resourceName('Editable Agent')
    const created = (await page.evaluate((input) => window.api.ipcApi.request('ai.agent.create', input), {
      name: agentName,
      type: 'pi-durable' as const,
      model: createUniqueModelId(providerId, app.config.customProvider.chatModel),
      configuration: { permission_mode: 'default' as const }
    })) as IpcResult<AgentEntity>
    expect(created.ok, JSON.stringify(created)).toBe(true)
    if (!created.ok) throw new Error('Custom agent creation failed')
    customAgentId = created.data.id

    sampleSkill = installedSkills.find((skill) => skill.name === SAMPLE_SKILL)
    if (!sampleSkill) {
      const installed = (await page.evaluate(
        (directoryPath) => window.api.ipcApi.request('skill.install_from_directory', { directoryPath }),
        resolve('tests/e2e/regression/fixtures/skill-sample')
      )) as IpcResult<{ success: boolean; data: InstalledSkill }>
      expect(installed.ok && installed.data.success, JSON.stringify(installed)).toBe(true)
      if (!installed.ok || !installed.data.success) throw new Error('skill-sample installation failed')
      sampleSkill = installed.data.data
      sampleInstalled = true
    }
    if (!sampleSkill.isGlobalEnabled) {
      sampleGlobalEnabled = false
      const enabled = await page.evaluate(
        (skillId) =>
          window.api.dataApi.request({
            id: 'mp169-enable-skill',
            method: 'PATCH',
            path: `/skills/${skillId}`,
            body: { isGlobalEnabled: true }
          }),
        sampleSkill.id
      )
      expect(enabled.status).toBe(200)
    }
    const sampleSkillId = sampleSkill.id
    const agentSampleEnabled = async () =>
      (await listSkills(page, customAgentId)).find((skill) => skill.id === sampleSkillId)?.isEnabled

    await page.reload()
    const view = await openAgentCatalog(page)
    expect(await agentSampleEnabled(), 'A new agent must not enable skills on its own').toBe(false)
    let dialog = await openEditDialog(page, view, agentName)
    const capabilities = capabilitiesOf(dialog)
    const skillsLink = capabilities.getByRole('button', { name: SKILLS_LINK })
    await expect(skillsLink).toBeVisible()
    await expect(capabilities.getByText(SKILLS_FIXED_HINT, { exact: true })).toHaveCount(0)
    await skillsLink.click()
    await expect(dialog.getByRole('heading', { name: 'Skills', exact: true })).toBeVisible()
    const toggle = dialog.getByRole('switch', { name: SAMPLE_SKILL, exact: true })
    await expect(toggle).toBeEnabled()
    await expect(toggle).not.toBeChecked()
    await toggle.click()
    await expect(toggle).toBeChecked()
    await closeEditDialog(page)
    await expect.poll(agentSampleEnabled, { timeout: 30_000 }).toBe(true)
    dialog = await openEditDialog(page, view, agentName)
    await capabilitiesOf(dialog).getByRole('button', { name: SKILLS_LINK }).click()
    await expect(dialog.getByRole('heading', { name: 'Skills', exact: true })).toBeVisible()
    await expect(dialog.getByRole('switch', { name: SAMPLE_SKILL, exact: true })).toBeChecked()
    await screenshot('MP-169 custom agent keeps the enabled skill after reopen')
    await closeEditDialog(page)

    // Editing an unrelated field of a sealed agent must still save through the dialog and leave it runnable.
    await armErrorAlertProbe(page)
    dialog = await openEditDialog(page, view, support.name)
    await dialog.getByRole('textbox', { name: 'Description', exact: true }).fill(EDITED_DESCRIPTION)
    descriptionEdited = true
    await closeEditDialog(page)
    await expect
      .poll(async () => (await readAgent(page, support.id)).description, { timeout: 30_000 })
      .toBe(EDITED_DESCRIPTION)
    expect((await readAgent(page, support.id)).configuration?.builtin_role).toBe(BUILTIN_AGENT_ROLE.SUPPORT)
    await view.getByRole('button', { name: 'Back', exact: true }).first().click()
    await expect(view.getByPlaceholder(CATALOG_SEARCH, { exact: true })).toBeHidden()

    await startNewAgentTask(page, support.name)
    const latest = await page.evaluate(() =>
      window.api.dataApi.request({ id: 'mp169-latest-session', method: 'GET', path: '/agent-sessions/latest' })
    )
    expect(latest.status).toBe(200)
    const session = (latest.data as LatestAgentSessionResponse).session
    expect(session?.agentId, 'The new task must belong to Cherry Support').toBe(support.id)
    if (!session) throw new Error('The new Cherry Support task was not created')
    supportSessionId = session.id
    // The sealed agent ships without a model; the override stays on this case-owned session instead of the shared agent.
    const modelSet = await page.evaluate(
      ({ sessionId, model }) =>
        window.api.dataApi.request({
          id: 'mp169-session-model',
          method: 'PATCH',
          path: `/agent-sessions/${sessionId}`,
          body: { model }
        }),
      { sessionId: session.id, model: createUniqueModelId(providerId, app.config.customProvider.chatModel) }
    )
    expect(modelSet.status).toBe(200)
    const composer = agentView(page).locator('[data-ui~="chat.composer"]:visible [contenteditable="true"]').first()
    await expect(agentView(page).locator('button:has(span[title*=" | "])').first()).toBeVisible()
    await composer.fill(STARTUP_PROMPT)
    await agentView(page).getByRole('button', { name: 'Send', exact: true }).click()
    const reply = agentView(page)
      .locator('[data-ui~="chat.message"]:visible')
      .filter({ has: page.locator('.message-assistant') })
      .last()
    await expect(reply.getByText('OK', { exact: true })).toBeVisible({ timeout: 2 * 60_000 })
    await expect(agentView(page).getByRole('button', { name: 'Pause', exact: true })).toBeHidden()
    await screenshot('MP-169 Cherry Support new task replies after the edit')
    const alerts = await readProbe(page, 'errorAlerts')
    expect(alerts, 'Saving and starting a sealed agent must not raise error toasts').toEqual([])
    expect(pageErrors, 'The renderer must not throw while editing sealed agents').toEqual([])
  } finally {
    const cleanupErrors = await page
      .evaluate(
        async ({
          agentId,
          sessionId,
          supportId,
          originalDescription,
          restoreDescription,
          skillId,
          uninstall,
          globalEnabled
        }) => {
          const errors: string[] = []
          if (restoreDescription) {
            const restored = await window.api.dataApi.request({
              id: 'mp169-restore-description',
              method: 'PATCH',
              path: `/agents/${supportId}`,
              body: { description: originalDescription }
            })
            if (restored.status !== 200) errors.push(`Cannot restore the support description: HTTP ${restored.status}`)
          }
          if (sessionId) {
            const deleted = (await window.api.ipcApi.request('ai.agent.session.delete_permanently', {
              sessionIds: [sessionId]
            })) as IpcResult<{ deletedIds: string[] }>
            if (!deleted.ok || !deleted.data.deletedIds.includes(sessionId)) {
              errors.push(`Cannot delete case session ${sessionId}`)
            }
          }
          if (agentId) {
            const deleted = (await window.api.ipcApi.request('ai.agent.delete_permanently', {
              agentId,
              deleteSessions: true
            })) as IpcResult<{ deleted: boolean }>
            if (!deleted.ok || !deleted.data.deleted) errors.push(`Cannot delete case agent ${agentId}`)
          }
          if (uninstall) {
            const removed = (await window.api.ipcApi.request('skill.uninstall', {
              skillId
            })) as IpcResult<{ success: boolean }>
            if (!removed.ok || !removed.data.success) errors.push(`Cannot uninstall ${skillId}`)
          } else if (globalEnabled !== undefined) {
            const restored = await window.api.dataApi.request({
              id: 'mp169-restore-skill',
              method: 'PATCH',
              path: `/skills/${skillId}`,
              body: { isGlobalEnabled: globalEnabled }
            })
            if (restored.status !== 200) errors.push(`Cannot restore skill ${skillId}: HTTP ${restored.status}`)
          }
          return errors
        },
        {
          agentId: customAgentId,
          sessionId: supportSessionId,
          supportId: support.id,
          originalDescription: support.description ?? '',
          restoreDescription: descriptionEdited,
          skillId: sampleSkill?.id ?? '',
          uninstall: sampleInstalled,
          globalEnabled: sampleGlobalEnabled
        }
      )
      .catch((error: unknown) => [String(error)])
    expect(cleanupErrors).toEqual([])
  }
}
