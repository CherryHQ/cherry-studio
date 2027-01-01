import { rm } from 'node:fs/promises'

import { type ElectronApplication, type Page } from '@playwright/test'

import enUs from '../../../src/renderer/i18n/locales/en-us.json'
import { BUILTIN_AGENT_ROLE } from '../../../src/shared/ai/builtinAgent'
import { createUniqueModelId } from '../../../src/shared/data/types/model'
import { LATEST_PRIVACY_POLICY_VERSION } from '../../../src/shared/utils/constants'
import { startMockChatServer } from '../../helpers/http/mockChatServer'
import { selectSidebarApp } from '../regression/navigation'
import { closeElectronApp, expect, launchSmokeElectron, test as base } from './fixtures/electron.fixture'
import { stickyWindow } from './utils/stickySmoke'
import { uiLocator } from './utils/uiLocator'

type ListedAgent = {
  id: string
  name: string
  configuration?: {
    builtin_role?: string
    avatar?: string
  }
}

type ListedSession = {
  id: string
  agentId: string | null
  name: string
}

async function launchProfile(profile: string): Promise<ElectronApplication> {
  const env = { ...process.env, NODE_ENV: 'development', CS_DEV_PROFILE_ROOT: profile }
  Reflect.deleteProperty(env, 'ELECTRON_RENDERER_URL')
  return launchSmokeElectron({ args: ['.'], env, timeout: 60_000 })
}

async function openMainWindow(app: ElectronApplication): Promise<Page> {
  const page = await stickyWindow(app)
  await page.waitForSelector('#root', { state: 'attached', timeout: 60_000 })
  await page.waitForLoadState('domcontentloaded')
  await page.waitForFunction(() => Boolean(window.api?.preference && window.api?.dataApi && window.api?.ipcApi))
  return page
}

async function initializePreferences(page: Page) {
  await page.evaluate(async (policyVersion) => {
    await window.api.preference.setMultiple({
      'app.privacy.policy_version': policyVersion,
      'app.onboarding.provider_setup.status': 'skipped',
      'app.language': 'en-US',
      'topic.naming.enabled': false
    })
  }, LATEST_PRIVACY_POLICY_VERSION)
  await page.reload()
  await expect(uiLocator(page, 'app.shell').first()).toBeVisible({ timeout: 90_000 })
}

async function listAgents(page: Page): Promise<ListedAgent[]> {
  return page.evaluate(async () => {
    const response = await window.api.dataApi.request({
      id: crypto.randomUUID(),
      method: 'GET',
      path: '/agents'
    })
    if (response.error) throw new Error(response.error.message)
    return (response.data as { items: ListedAgent[] }).items
  })
}

async function listSessions(page: Page): Promise<ListedSession[]> {
  return page.evaluate(async () => {
    const response = await window.api.dataApi.request({
      id: crypto.randomUUID(),
      method: 'GET',
      path: '/agent-sessions'
    })
    if (response.error) throw new Error(response.error.message)
    return (response.data as { items: ListedSession[] }).items
  })
}

/** Gives the Agent a local mock model, so that a conversation can have content. */
async function useMockModel(page: Page, agentId: string, baseUrl: string, modelId: string) {
  await page.evaluate(
    async ({ agentId, baseUrl, modelId, uniqueModelId }) => {
      const send = async (method: 'POST' | 'PATCH', path: string, body: unknown) => {
        const response = await window.api.dataApi.request({ id: crypto.randomUUID(), method, path, body })
        if (response.error) throw new Error(response.error.message)
      }
      await send('POST', '/providers', {
        providerId: 'mock',
        name: 'Mock',
        defaultChatEndpoint: 'openai-chat-completions',
        endpointConfigs: { 'openai-chat-completions': { baseUrl } },
        apiKeys: [{ id: 'mock-key', key: 'mock-key', isEnabled: true }]
      })
      await send('PATCH', '/providers/mock', { isEnabled: true })
      await send('POST', '/models', [{ providerId: 'mock', modelId, endpointTypes: ['openai-chat-completions'] }])
      await send('PATCH', `/agents/${agentId}`, { model: uniqueModelId })
    },
    { agentId, baseUrl, modelId, uniqueModelId: createUniqueModelId('mock', modelId) }
  )
}

const test = base.extend<{ profileDir: string }>({
  profileDir: async ({}, provide, testInfo) => {
    const profile = testInfo.outputPath('profile')
    try {
      await provide(profile)
    } finally {
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    }
  }
})

test.setTimeout(240_000)

test('keeps Cherry Assistant as the sole built-in Agent across restart and handles delete, empty state, and add-back', async ({
  profileDir
}) => {
  const server = await startMockChatServer()
  let app = await launchProfile(profileDir)
  try {
    let page = await openMainWindow(app)
    await initializePreferences(page)

    // AC1: Fresh profile has only Cherry Assistant with the Cloud Puff avatar and no Cherry Support.
    const initialAgents = await listAgents(page)
    const initialBuiltins = initialAgents.filter((agent) => agent.configuration?.builtin_role)
    expect(initialBuiltins).toHaveLength(1)
    expect(initialBuiltins[0].configuration?.builtin_role).toBe(BUILTIN_AGENT_ROLE.ASSISTANT)
    expect(initialBuiltins[0].configuration?.avatar).toBe('cherry-ip:cloud')
    const assistantId = initialBuiltins[0].id
    const initialSessions = await listSessions(page)
    expect(initialSessions.some((session) => session.agentId === assistantId)).toBe(true)

    await selectSidebarApp(page, 'Work')
    await expect(page.getByText('Cherry Support', { exact: true })).toHaveCount(0)

    // Restart preserves the exact single built-in Agent state.
    await closeElectronApp(app)
    app = await launchProfile(profileDir)
    page = await openMainWindow(app)
    await expect(uiLocator(page, 'app.shell').first()).toBeVisible({ timeout: 90_000 })

    const restartedBuiltins = (await listAgents(page)).filter((agent) => agent.configuration?.builtin_role)
    expect(restartedBuiltins).toHaveLength(1)
    expect(restartedBuiltins[0].id).toBe(assistantId)
    expect(restartedBuiltins[0].configuration?.avatar).toBe('cherry-ip:cloud')

    // AC18: Archiving the sole Agent shows the empty state when no session is open.
    await page.evaluate(async (agentId) => {
      await window.api.ipcApi.request('ai.agent.delete', { agentId, deleteSessions: true })
    }, assistantId)
    await selectSidebarApp(page, 'Work')
    await page.evaluate(() => window.api.ipcApi.request('navigation.open_route_in_main', { path: '/app/agents' }))

    await expect(page.getByText(enUs['selector.agent.empty_text'], { exact: true })).toBeVisible()
    const newAgentButton = page.getByRole('button', { name: enUs['selector.agent.create_new'], exact: true })
    await expect(newAgentButton).toBeVisible()
    await newAgentButton.click()
    const createDialog = page.getByRole('dialog')
    await expect(createDialog).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(createDialog).toBeHidden()

    // AC18 + AC10: Add from marketplace navigates to Agents tab and restores the archived Assistant in one click.
    await page.getByRole('button', { name: enUs['agent.empty.add_from_marketplace'], exact: true }).click()
    await expect(page.getByText('Cherry Assistant', { exact: true }).first()).toBeVisible()
    const addButton = page.getByRole('button', { name: `${enUs['common.add']}: Cherry Assistant`, exact: true })
    await expect(addButton).toBeVisible()
    await addButton.click()
    await expect(
      page.getByRole('button', { name: `${enUs['marketplace.added']}: Cherry Assistant`, exact: true })
    ).toBeVisible()

    const restoredBuiltins = (await listAgents(page)).filter((agent) => agent.configuration?.builtin_role)
    expect(restoredBuiltins).toHaveLength(1)
    expect(restoredBuiltins[0].id).toBe(assistantId)
    expect((await listSessions(page)).some((session) => session.agentId === assistantId)).toBe(true)

    // Returning to Work opens the restored conversation instead of a blank page.
    const activeTab = page.locator('[data-tab-id][data-active="true"]')
    const visibleEmptyText = page
      .getByText(enUs['selector.agent.empty_text'], { exact: true })
      .filter({ visible: true })
    const visibleComposer = uiLocator(page, 'chat.composer').filter({ visible: true })
    await selectSidebarApp(page, 'Work')
    await expect(activeTab).toHaveText(restoredBuiltins[0].name)
    await expect(visibleComposer).toBeVisible()
    await expect(visibleEmptyText).toHaveCount(0)

    const question = 'Which session is kept?'
    const answer = 'This one is kept.'
    await useMockModel(page, assistantId, server.baseUrl, server.modelId)
    await visibleComposer.locator('[contenteditable="true"]').first().fill(question)
    await page.getByRole('button', { name: enUs['chat.input.send'], exact: true }).filter({ visible: true }).click()
    const request = await server.nextRequest(30_000)
    expect(JSON.stringify(request.body.messages)).toContain(question)
    request.complete(answer)
    await expect(uiLocator(page, 'chat.message').filter({ hasText: answer, visible: true })).toBeVisible()

    // AC18: Keeping a session when deleting its Agent leaves the session readable without showing the empty state.
    await page.evaluate(async (agentId) => {
      await window.api.ipcApi.request('ai.agent.delete_permanently', { agentId, deleteSessions: false })
    }, assistantId)
    const orphanSession = (await listSessions(page)).find((session) => session.agentId === null)
    expect(orphanSession).toBeTruthy()
    await page.evaluate(
      (sessionId) =>
        window.api.ipcApi.request('navigation.open_route_in_main', { path: `/app/agents?sessionId=${sessionId}` }),
      orphanSession!.id
    )
    await expect(uiLocator(page, 'agent.view').filter({ visible: true })).toBeVisible()
    await expect(visibleEmptyText).toHaveCount(0)

    // AC4: Permanent deletion survives a restart without recreating Cherry Assistant or Cherry Support.
    await closeElectronApp(app)
    app = await launchProfile(profileDir)
    page = await openMainWindow(app)
    await expect(uiLocator(page, 'app.shell').first()).toBeVisible({ timeout: 90_000 })
    expect(await listAgents(page)).toHaveLength(0)

    // AC18: A new renderer has only the stored conversation to show.
    await page.evaluate(
      (sessionId) =>
        window.api.ipcApi.request('navigation.open_route_in_main', { path: `/app/agents?sessionId=${sessionId}` }),
      orphanSession!.id
    )
    const visibleMessage = uiLocator(page, 'chat.message').filter({ visible: true })
    await expect(visibleMessage.filter({ hasText: question })).toBeVisible()
    await expect(visibleMessage.filter({ hasText: answer })).toBeVisible()

    // AC6: Feedback entry prompts to add Cherry Assistant back; dismissing changes nothing, confirming continues.
    await page.evaluate(() => window.api.ipcApi.request('navigation.open_route_in_main', { path: '/settings/about' }))
    const feedbackButton = page.getByRole('button', { name: enUs['settings.about.feedback.button'], exact: true })
    await expect(feedbackButton).toBeVisible()
    await feedbackButton.click()
    await page.getByRole('button', { name: new RegExp(enUs['settings.about.feedback.agent.title']) }).click()
    const addBackDialog = page.getByRole('dialog', { name: enUs['agent.builtin.cherry_assistant.add_back.title'] })
    await expect(addBackDialog).toBeVisible()
    await addBackDialog.getByRole('button', { name: enUs['common.cancel'], exact: true }).click()
    await expect(addBackDialog).toBeHidden()
    expect(await listAgents(page)).toHaveLength(0)

    await expect(feedbackButton).toBeVisible()
    await feedbackButton.click()
    await page.getByRole('button', { name: new RegExp(enUs['settings.about.feedback.agent.title']) }).click()
    await expect(addBackDialog).toBeVisible()
    await addBackDialog
      .getByRole('button', { name: enUs['agent.builtin.cherry_assistant.add_back.confirm'], exact: true })
      .click()
    await expect(addBackDialog).toBeHidden()

    await expect.poll(async () => (await listAgents(page)).length).toBe(1)
    const recreated = (await listAgents(page))[0]
    expect(recreated.configuration?.builtin_role).toBe(BUILTIN_AGENT_ROLE.ASSISTANT)
    expect(recreated.configuration?.avatar).toBe('cherry-ip:cloud')

    // The confirmed action continues: its new session belongs to the recreated Assistant and is open in Work.
    await expect.poll(async () => (await listSessions(page)).filter((s) => s.agentId === recreated.id).length).toBe(1)
    await expect(page.locator('[data-tab-id][data-active="true"]')).toHaveText(recreated.name)
    await expect(uiLocator(page, 'chat.composer').filter({ visible: true })).toBeVisible()
    await expect(visibleMessage).toHaveCount(0)
  } finally {
    await closeElectronApp(app)
    await server.close()
  }
})
