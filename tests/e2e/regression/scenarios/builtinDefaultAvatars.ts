import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import type { AgentEntity } from '@shared/data/types/agent'
import { AssistantSchema, type Assistant } from '@shared/data/types/assistant'
import type { IpcResult } from '@shared/ipc/errors/IpcError'
import type { InputFor, OutputFor } from '@shared/ipc/types'

import {
  CHERRY_IP_COLORS,
  CHERRY_IP_COLOR_IDS,
  CHERRY_IP_OUTFIT_IDS,
  DEFAULT_CHERRY_IP_COLOR,
  DEFAULT_CHERRY_IP_OUTFIT,
  parseCherryIpAvatarSpec,
  tagCherryIpAvatar,
  type CherryIpColorId,
  type CherryIpOutfitId
} from '../../../../packages/cherry-avatar/src/presets'
import cherryAssistantTemplate from '../../../../resources/builtin-agents/cherry-assistant/agent.json'
import cherrySupportTemplate from '../../../../resources/builtin-agents/cherry-support/agent.json'
import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { isPathInside } from '../../../../scripts/e2e/regression/paths'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import { dismissOnboarding, selectSidebarApp, showConversationSidebar } from '../helpers/navigation'
import { revealVirtualized } from '../helpers/virtualList'
import type { RegressionApp } from '../RegressionApp'

/** Emoji the previous release used for the built-in entries. */
const LEGACY_AVATARS = { chat: '😀', assistant: '🍒', support: '🧰' } as const
const LEGACY_EMOJI_PATTERN = /[😀🍒🧰]/
/** 1x1 red PNG used as an uploaded avatar. */
const UPLOAD_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWNQTX79HwAElwJzdIqk6AAAAABJRU5ErkJggg=='
const UPGRADE_JOURNAL_KEY = 'seed:defaultAvatarUpgrade'
const ASSISTANT_TEMPLATE_AVATAR = cherryAssistantTemplate.configuration.avatar
const SUPPORT_TEMPLATE_AVATAR = cherrySupportTemplate.configuration.avatar
const CHAT_DEFAULT_SPEC = { outfit: DEFAULT_CHERRY_IP_OUTFIT, color: DEFAULT_CHERRY_IP_COLOR }
const SUPPORT_SPEC: AvatarSpec = { outfit: 'visor', color: 'cobalt' }
const CUSTOM_AGENT_SPEC: AvatarSpec = { outfit: 'whale', color: 'cobalt' }

type AvatarSpec = { outfit: CherryIpOutfitId; color: CherryIpColorId }
type AgentAvatar = NonNullable<InputFor<'agent.set_avatar'>['avatar']>
type AssistantAvatar = NonNullable<InputFor<'assistant.set_avatar'>['avatar']>
type SqlRow = Record<string, string | number | null>

// The seeder only upgrades the chat assistant that the bootstrap inserted between these two journals.
const BOOTSTRAP_ASSISTANT_SQL = `
SELECT a.id, a.name, a.emoji, a.deleted_at AS deletedAt
FROM assistant a, app_state s, app_state e
WHERE s.key = 'seed:cherryaiDefaultModel' AND e.key = 'seed:defaultAssistant'
  AND a.created_at BETWEEN s.created_at AND e.created_at
ORDER BY a.created_at, a.id`

const agentAvatar = (agent: AgentEntity): string | undefined => agent.configuration?.avatar

async function listAgents(page: Page): Promise<AgentEntity[]> {
  const response = await page.evaluate(() =>
    window.api.dataApi.request({ id: 'mp200-agents', method: 'GET', path: '/agents', params: { limit: 500 } })
  )
  expect(response.status).toBe(200)
  const { items, total } = response.data as { items: AgentEntity[]; total: number }
  expect(items).toHaveLength(total)
  return items
}

async function getAgent(page: Page, id: string): Promise<AgentEntity> {
  const response = await page.evaluate(
    (id) => window.api.dataApi.request({ id: 'mp200-agent', method: 'GET', path: `/agents/${id}` }),
    id
  )
  expect(response.status).toBe(200)
  return response.data as AgentEntity
}

async function getAssistant(page: Page, id: string): Promise<Assistant> {
  const response = await page.evaluate(
    (id) => window.api.dataApi.request({ id: 'mp200-assistant', method: 'GET', path: `/assistants/${id}` }),
    id
  )
  expect(response.status).toBe(200)
  return AssistantSchema.parse(response.data)
}

async function setAgentAvatar(page: Page, agentId: string, avatar: AgentAvatar): Promise<void> {
  const result = (await page.evaluate(
    ({ agentId, avatar }) => window.api.ipcApi.request('agent.set_avatar', { agentId, avatar }),
    { agentId, avatar }
  )) as IpcResult<void>
  expect(result.ok, `agent.set_avatar must succeed for ${agentId}`).toBe(true)
}

async function setAssistantAvatar(page: Page, assistantId: string, avatar: AssistantAvatar): Promise<void> {
  const result = (await page.evaluate(
    ({ assistantId, avatar }) => window.api.ipcApi.request('assistant.set_avatar', { assistantId, avatar }),
    { assistantId, avatar }
  )) as IpcResult<void>
  expect(result.ok, `assistant.set_avatar must succeed for ${assistantId}`).toBe(true)
}

async function setUploadedAgentAvatar(page: Page, agentId: string): Promise<void> {
  const result = (await page.evaluate(
    ({ agentId, png }) => {
      const data = Uint8Array.from(atob(png), (char) => char.charCodeAt(0))
      return window.api.ipcApi.request('agent.set_avatar', { agentId, avatar: { kind: 'image', data } })
    },
    { agentId, png: UPLOAD_PNG }
  )) as IpcResult<void>
  expect(result.ok, `agent.set_avatar must accept the uploaded image for ${agentId}`).toBe(true)
}

function presetSpec(avatar: string | undefined): AvatarSpec {
  const spec = parseCherryIpAvatarSpec(avatar)
  expect(spec, `${avatar} must be a Cherry IP preset tag`).toBeDefined()
  expect(tagCherryIpAvatar(spec!.outfit, spec!.color)).toBe(avatar)
  expect(CHERRY_IP_OUTFIT_IDS).toContain(spec!.outfit)
  expect(CHERRY_IP_COLOR_IDS).toContain(spec!.color)
  return { outfit: spec!.outfit, color: spec!.color }
}

const chatView = (page: Page): Locator => page.locator('[data-ui~="chat.view"]:visible').first()
const workView = (page: Page): Locator => page.locator('[data-ui~="agent.view"]:visible').first()
const chatScroller = (page: Page): Locator =>
  chatView(page).locator('[data-ui~="chat.topic-list"]:visible [role="listbox"]').first()
const chatHeader = (page: Page, name: string): Locator =>
  chatView(page)
    .locator('[data-ui~="chat.group-header"]')
    .filter({ has: page.getByText(name, { exact: true }) })
    .first()
const railRow = (rail: Locator, page: Page, name: string): Locator =>
  rail
    .getByTestId('resource-entity-rail-row')
    .filter({ has: page.getByText(name, { exact: true }) })
    .first()

async function openChatSidebar(page: Page): Promise<void> {
  await selectSidebarApp(page, 'Chat')
  await showConversationSidebar(chatView(page))
}

async function openWorkRail(page: Page): Promise<Locator> {
  await selectSidebarApp(page, 'Work')
  const view = workView(page)
  const showSidebar = view.getByRole('button', { name: 'Show Sidebar', exact: true })
  if (await showSidebar.isVisible()) await showSidebar.click()
  const rail = view.getByTestId('agent-entity-rail')
  await expect(rail).toBeVisible()
  return rail
}

/** The row renders exactly one Cherry IP preset: the SVG uses the preset palette and no emoji text remains. */
async function expectCherryIpAvatar(row: Locator, spec: AvatarSpec): Promise<void> {
  const avatar = row.locator(`[data-cherry-ip-outfit="${spec.outfit}"][data-cherry-ip-color="${spec.color}"]`)
  await expect(avatar).toBeVisible()
  await expect(avatar.locator('svg')).toHaveCount(1)
  await expect(avatar.locator(`svg path[fill="${CHERRY_IP_COLORS[spec.color].body}"]`)).not.toHaveCount(0)
  await expect(avatar).toHaveText('')
  await expect(row.locator('[data-cherry-ip-outfit]')).toHaveCount(1)
  await expect(row.locator('[data-slot="emoji-icon"]')).toHaveCount(0)
  await expect(row).not.toContainText(LEGACY_EMOJI_PATTERN)
}

async function expectEmojiAvatar(row: Locator, emoji: string): Promise<void> {
  await expect(row.locator('[data-cherry-ip-outfit]')).toHaveCount(0)
  await expect(row.locator('[data-slot="emoji-icon"]')).toContainText(emoji)
}

/**
 * MP-200: built-in assistants ship with the Cherry IP presets, and the one-time upgrade replaces only the
 * legacy defaults. The legacy state is applied through the avatar IPC; the seed journal is then removed from
 * the run-owned SQLite file while the app is stopped, which reproduces a profile written by the previous
 * release, and the app is relaunched so the real seeder runs again.
 *
 * Agent avatars are read from the classic agent rail (`AgentResourceList`), which lists every agent; the
 * default session-grouped side panel only shows agents that already own a session.
 */
export async function builtinDefaultAvatars(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  const previousPreferences = await page.evaluate(async () => ({
    'assistant.icon_type': await window.api.preference.get('assistant.icon_type'),
    'agent.icon_type': await window.api.preference.get('agent.icon_type'),
    'topic.tab.display_mode': await window.api.preference.get('topic.tab.display_mode'),
    'agent.session.display_mode': await window.api.preference.get('agent.session.display_mode'),
    'agent.session.position': await window.api.preference.get('agent.session.position')
  }))
  const info = (await page.evaluate(() => window.api.ipcApi.request('app.get_info'))) as IpcResult<
    OutputFor<'app.get_info'>
  >
  if (!info.ok) throw new Error(`app.get_info failed: ${info.error.message}`)
  const databasePath = join(info.data.appDataPath, 'Data', 'cherrystudio.sqlite')
  expect(isPathInside(app.paths.profiles, databasePath), 'SQLite file must belong to the run profile').toBe(true)
  const query = (sql: string, parameters: string[] = []): SqlRow[] => {
    const database = new DatabaseSync(databasePath, { readOnly: true })
    try {
      database.exec('PRAGMA busy_timeout = 5000')
      return database.prepare(sql).all(...parameters) as SqlRow[]
    } finally {
      database.close()
    }
  }
  /** Only valid while the app is stopped: the next launch re-runs the upgrade seeder. */
  const removeUpgradeJournal = (): number | bigint => {
    const database = new DatabaseSync(databasePath)
    try {
      database.exec('PRAGMA busy_timeout = 5000')
      return database.prepare('DELETE FROM app_state WHERE key = ?').run(UPGRADE_JOURNAL_KEY).changes
    } finally {
      database.close()
    }
  }
  const upgradeJournalVersions = (): unknown[] =>
    query('SELECT value FROM app_state WHERE key = ?', [UPGRADE_JOURNAL_KEY]).map(
      ({ value }) => JSON.parse(String(value)).version
    )
  const relaunch = async (): Promise<Page> => {
    await app.stop()
    expect(removeUpgradeJournal(), 'exactly one upgrade journal row must be removed').toBe(1)
    const next = await app.restart('authenticated')
    await dismissOnboarding(next)
    expect(upgradeJournalVersions(), 'the upgrade seeder must journal itself again').toEqual(['1'])
    return next
  }

  const agents = await listAgents(page)
  const builtinAgent = (role: string): AgentEntity => {
    const agent = agents.find((candidate) => candidate.configuration?.builtin_role === role)
    expect(agent, `built-in ${role} agent must exist`).toBeDefined()
    return agent!
  }
  const assistantAgent = builtinAgent('assistant')
  const supportAgent = builtinAgent('support')

  const bootstrap = query(BOOTSTRAP_ASSISTANT_SQL)
  expect(bootstrap, 'the bootstrap must have created exactly one chat assistant').toHaveLength(1)
  expect(bootstrap[0].deletedAt, 'the default chat assistant must be active').toBeNull()
  const chatId = bootstrap[0].id as string
  const chat = await getAssistant(page, chatId)

  const checkChatAvatar = async (current: Page, spec: AvatarSpec): Promise<void> => {
    await openChatSidebar(current)
    await revealVirtualized(current, chatScroller(current), chatHeader(current, chat.name))
    await expectCherryIpAvatar(chatHeader(current, chat.name), spec)
  }
  const checkAssistantAgentAvatar = async (rail: Locator, current: Page, spec: AvatarSpec): Promise<void> => {
    await revealVirtualized(current, rail.getByRole('listbox'), railRow(rail, current, assistantAgent.name))
    await expectCherryIpAvatar(railRow(rail, current, assistantAgent.name), spec)
  }
  const checkSupportAgentAvatar = async (rail: Locator, current: Page, spec: AvatarSpec): Promise<void> => {
    await revealVirtualized(current, rail.getByRole('listbox'), railRow(rail, current, supportAgent.name))
    await expectCherryIpAvatar(railRow(rail, current, supportAgent.name), spec)
  }

  let chatArchived = false
  let ordinaryAssistantId: string | undefined
  let bodyFailure: unknown
  try {
    // The classic layout with the session list on the right shows agents without sessions in the rail.
    await page.evaluate(() =>
      window.api.preference.setMultiple({
        'assistant.icon_type': 'emoji',
        'agent.icon_type': 'emoji',
        'topic.tab.display_mode': 'assistant',
        'agent.session.display_mode': 'agent',
        'agent.session.position': 'right'
      })
    )
    await page.reload()
    await dismissOnboarding(page)

    // 1. Fresh profile: the stored avatars are the Cherry IP presets shipped with the product.
    expect(chat.emoji).toBe(tagCherryIpAvatar(DEFAULT_CHERRY_IP_OUTFIT))
    expect(chat.avatarSrc).toBeUndefined()
    expect(presetSpec(chat.emoji)).toEqual(CHAT_DEFAULT_SPEC)
    expect(ASSISTANT_TEMPLATE_AVATAR).toBe(tagCherryIpAvatar(DEFAULT_CHERRY_IP_OUTFIT))
    expect(agentAvatar(assistantAgent)).toBe(ASSISTANT_TEMPLATE_AVATAR)
    expect(presetSpec(agentAvatar(assistantAgent))).toEqual(CHAT_DEFAULT_SPEC)
    expect(agentAvatar(supportAgent)).toBe(SUPPORT_TEMPLATE_AVATAR)
    expect(presetSpec(SUPPORT_TEMPLATE_AVATAR)).toEqual(SUPPORT_SPEC)
    expect(presetSpec(agentAvatar(supportAgent))).toEqual(SUPPORT_SPEC)
    expect(upgradeJournalVersions(), 'the upgrade must have run once on this profile').toEqual(['1'])

    await checkChatAvatar(page, CHAT_DEFAULT_SPEC)
    await screenshot('MP-200 default chat assistant avatar')
    let rail = await openWorkRail(page)
    await checkAssistantAgentAvatar(rail, page, CHAT_DEFAULT_SPEC)
    await checkSupportAgentAvatar(rail, page, SUPPORT_SPEC)
    await screenshot('MP-200 built-in agent avatars')

    // 2. Reproduce the previous release: legacy emoji defaults, plus rows that the upgrade must leave alone.
    const ordinary = await page.evaluate(
      ({ name, emoji }) =>
        window.api.dataApi.request({
          id: 'mp200-ordinary-assistant',
          method: 'POST',
          path: '/assistants',
          body: { name, emoji }
        }),
      { name: app.resourceName('MP-200 legacy-emoji assistant'), emoji: LEGACY_AVATARS.chat }
    )
    expect(ordinary.status).toBe(201)
    ordinaryAssistantId = AssistantSchema.parse(ordinary.data).id
    await setAgentAvatar(page, assistantAgent.id, { kind: 'emoji', emoji: LEGACY_AVATARS.assistant })
    await setAgentAvatar(page, supportAgent.id, { kind: 'emoji', emoji: LEGACY_AVATARS.support })
    await setUploadedAgentAvatar(page, supportAgent.id)
    await setAssistantAvatar(page, chat.id, { kind: 'emoji', emoji: LEGACY_AVATARS.chat })

    await page.reload()
    await openChatSidebar(page)
    await revealVirtualized(page, chatScroller(page), chatHeader(page, chat.name))
    await expectEmojiAvatar(chatHeader(page, chat.name), LEGACY_AVATARS.chat)
    rail = await openWorkRail(page)
    await revealVirtualized(page, rail.getByRole('listbox'), railRow(rail, page, assistantAgent.name))
    await expectEmojiAvatar(railRow(rail, page, assistantAgent.name), LEGACY_AVATARS.assistant)
    await revealVirtualized(page, rail.getByRole('listbox'), railRow(rail, page, supportAgent.name))
    await expect(railRow(rail, page, supportAgent.name).locator('img')).toBeVisible()

    // 3. Legacy defaults are upgraded; the uploaded image and the ordinary assistant are untouched.
    page = await relaunch()
    expect(agentAvatar(await getAgent(page, assistantAgent.id))).toBe(tagCherryIpAvatar(DEFAULT_CHERRY_IP_OUTFIT))
    const supportAfterUpload = await getAgent(page, supportAgent.id)
    expect(agentAvatar(supportAfterUpload)).toBe(LEGACY_AVATARS.support)
    expect(supportAfterUpload.avatarFileId).toBeDefined()
    expect(supportAfterUpload.avatarSrc).toBeTruthy()
    const chatAfterUpgrade = await getAssistant(page, chat.id)
    expect(chatAfterUpgrade.emoji).toBe(tagCherryIpAvatar(DEFAULT_CHERRY_IP_OUTFIT))
    expect(chatAfterUpgrade.avatarSrc).toBeUndefined()
    expect((await getAssistant(page, ordinaryAssistantId)).emoji).toBe(LEGACY_AVATARS.chat)

    await checkChatAvatar(page, CHAT_DEFAULT_SPEC)
    rail = await openWorkRail(page)
    await checkAssistantAgentAvatar(rail, page, CHAT_DEFAULT_SPEC)
    await revealVirtualized(page, rail.getByRole('listbox'), railRow(rail, page, supportAgent.name))
    await expect(railRow(rail, page, supportAgent.name).locator('[data-cherry-ip-outfit]')).toHaveCount(0)
    await expect(railRow(rail, page, supportAgent.name).locator('img')).toBeVisible()
    await screenshot('MP-200 after upgrade with uploaded image kept')

    // 4. A user-chosen preset survives; the support default is upgraded once its upload slot is cleared;
    //    a deleted row is not touched.
    await setAgentAvatar(page, assistantAgent.id, {
      kind: 'preset',
      preset: CUSTOM_AGENT_SPEC.outfit,
      color: CUSTOM_AGENT_SPEC.color
    })
    await setAgentAvatar(page, supportAgent.id, { kind: 'emoji', emoji: LEGACY_AVATARS.support })
    await setAssistantAvatar(page, chat.id, { kind: 'emoji', emoji: LEGACY_AVATARS.chat })
    const archived = (await page.evaluate(
      (assistantId) => window.api.ipcApi.request('trash.assistant.archive', { assistantId, deleteTopics: false }),
      chat.id
    )) as IpcResult<{ deleted: boolean }>
    expect(archived.ok && archived.data.deleted, 'the default chat assistant must be archived').toBe(true)
    chatArchived = true

    page = await relaunch()
    expect(agentAvatar(await getAgent(page, assistantAgent.id))).toBe(
      tagCherryIpAvatar(CUSTOM_AGENT_SPEC.outfit, CUSTOM_AGENT_SPEC.color)
    )
    const supportAfterUpgrade = await getAgent(page, supportAgent.id)
    expect(agentAvatar(supportAfterUpgrade)).toBe(SUPPORT_TEMPLATE_AVATAR)
    expect(supportAfterUpgrade.avatarSrc).toBeUndefined()
    expect(query('SELECT emoji, deleted_at FROM assistant WHERE id = ?', [chat.id])).toEqual([
      { emoji: LEGACY_AVATARS.chat, deleted_at: expect.any(Number) }
    ])

    rail = await openWorkRail(page)
    await checkAssistantAgentAvatar(rail, page, CUSTOM_AGENT_SPEC)
    await checkSupportAgentAvatar(rail, page, SUPPORT_SPEC)
    await screenshot('MP-200 after upgrade with custom preset kept')

    const restored = await page.evaluate(
      (id) => window.api.dataApi.request({ id: 'mp200-restore', method: 'POST', path: `/assistants/${id}/restore` }),
      chat.id
    )
    expect(restored.status).toBe(201)
    chatArchived = false
    await setAssistantAvatar(page, chat.id, { kind: 'preset', preset: DEFAULT_CHERRY_IP_OUTFIT })
    await setAgentAvatar(page, assistantAgent.id, { kind: 'preset', preset: DEFAULT_CHERRY_IP_OUTFIT })
    await checkChatAvatar(page, CHAT_DEFAULT_SPEC)
  } catch (error) {
    bodyFailure = error
    throw error
  } finally {
    const failures: string[] = []
    try {
      const current = await app.mainWindow()
      await current
        .evaluate((preferences) => window.api.preference.setMultiple(preferences), previousPreferences)
        .catch((error) => {
          failures.push(`restore preferences: ${String(error)}`)
        })
      if (chatArchived) {
        const restored = await current.evaluate(
          (id) =>
            window.api.dataApi.request({
              id: 'mp200-cleanup-restore',
              method: 'POST',
              path: `/assistants/${id}/restore`
            }),
          chat.id
        )
        if (restored.status !== 201) failures.push(`restore default chat assistant: ${restored.status}`)
      }
      const setAvatar = async (route: 'agent.set_avatar' | 'assistant.set_avatar', id: string, avatar: unknown) => {
        const result = (await current.evaluate(
          ({ route, id, avatar }) =>
            window.api.ipcApi.request(
              route,
              route === 'agent.set_avatar' ? { agentId: id, avatar } : { assistantId: id, avatar }
            ),
          { route, id, avatar }
        )) as IpcResult<void>
        if (!result.ok) failures.push(`${route} ${id}: ${result.error.message}`)
      }
      await setAvatar('agent.set_avatar', assistantAgent.id, { kind: 'preset', preset: DEFAULT_CHERRY_IP_OUTFIT })
      await setAvatar('agent.set_avatar', supportAgent.id, {
        kind: 'preset',
        preset: SUPPORT_SPEC.outfit,
        color: SUPPORT_SPEC.color
      })
      await setAvatar('assistant.set_avatar', chat.id, { kind: 'preset', preset: DEFAULT_CHERRY_IP_OUTFIT })
      if (ordinaryAssistantId) {
        const deleted = (await current.evaluate(
          (assistantId) =>
            window.api.ipcApi.request('trash.assistant.delete_permanently', { assistantId, deleteTopics: true }),
          ordinaryAssistantId
        )) as IpcResult<unknown>
        if (!deleted.ok) failures.push(`delete ordinary assistant: ${deleted.error.message}`)
      }
    } catch (error) {
      failures.push(String(error))
    }
    if (failures.length > 0) {
      const description = failures.join('; ')
      if (bodyFailure === undefined) throw new Error(`cleanup failed: ${description}`)
      testInfo.annotations.push({ type: 'cleanup', description: `cleanup failed: ${description}` })
    }
  }

  testInfo.annotations.push(
    {
      type: 'data-source',
      description:
        'Real seeders, SQLite and Electron UI. Legacy state applied through the avatar IPC; the ' +
        `${UPGRADE_JOURNAL_KEY} journal removed from the run-owned SQLite file while the app was stopped, ` +
        'then the app relaunched so DefaultAvatarUpgradeSeeder ran again.'
    },
    {
      type: 'uncovered',
      description:
        'Deleted built-in agent row and a custom emoji on the default chat assistant are not exercised in e2e: ' +
        'each relaunch holds one state per built-in row. Both are covered by DefaultAvatarUpgradeSeeder unit tests.'
    }
  )
}
