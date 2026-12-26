import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, type Locator, type Page, type TestInfo } from '@playwright/test'

import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { AgentSessionWorkspaceSource, AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'
import type { AgentEntity } from '@shared/data/types/agent'
import { createUniqueModelId } from '@shared/data/types/model'
import type { IpcResult } from '@shared/ipc/errors/IpcError'

import { getSensitiveConfigValues } from '../../../../scripts/e2e/regression/config'
import { captureMaskedScreenshot } from '../../../../scripts/e2e/regression/screenshotEvidence'
import en from '../../../../src/renderer/i18n/locales/en-us.json'
import { test } from '../fixture'
import { ensureCustomChatProvider } from '../helpers/models'
import { selectConversationListOption, selectSidebarApp } from '../helpers/navigation'
import { closeSettings } from '../helpers/settings'
import { revealVirtualized } from '../helpers/virtualList'
import type { RegressionApp } from '../RegressionApp'

/** `cherry-ip:<outfit>:<color>` renders the Cherry IP avatar; any other text renders as an emoji avatar. */
const CHERRY_IP_AVATAR = 'cherry-ip:fox:pink'
const EMOJI_AVATAR = '🦢'
/** The per-row Agent avatar should render at 16px. */
const ROW_LOGO_SIZE_PX = 16

interface LogoSignature {
  cherryIpOutfit: string | null
  cherryIpColor: string | null
  emoji: string | null
  cliIcon: boolean
}

const CHERRY_IP_LOGO: LogoSignature = {
  cherryIpOutfit: 'fox',
  cherryIpColor: 'pink',
  emoji: null,
  cliIcon: false
}
const EMOJI_LOGO: LogoSignature = {
  cherryIpOutfit: null,
  cherryIpColor: null,
  emoji: EMOJI_AVATAR,
  cliIcon: false
}

/**
 * MP-199: with the Agent session list grouped by work directory, every row shows its Agent's
 * 16px logo in the leading slot (it used to stay empty unless the session was bound to an
 * external channel). Channel-bound rows keep the channel icon, inline rename hides the logo,
 * and the Agent / Time groupings are unchanged.
 */
export async function agentWorkdirSessionLogos(app: RegressionApp, page: Page, testInfo: TestInfo): Promise<void> {
  const screenshot = async (name: string) => {
    const path = testInfo.outputPath(`${name}.png`)
    await writeFile(path, await captureMaskedScreenshot(page, getSensitiveConfigValues()))
    await testInfo.attach(name, { path, contentType: 'image/png' })
  }
  // Both list preferences are shared with later cases, so the original values come back.
  const previous = await page.evaluate(async () => ({
    displayMode: await window.api.preference.get('agent.session.display_mode'),
    position: await window.api.preference.get('agent.session.position'),
    sort: await window.api.preference.get('agent.session.sort'),
    iconType: await window.api.preference.get('agent.icon_type'),
    menuMode: await window.api.preference.get('menu.presentation_mode')
  }))
  const suffix = Date.now()
  const projectPath = join(app.paths.workspace, `mp199-project-${suffix}`)
  const projectName = app.resourceName('Project')
  const cherryIpAgentName = app.resourceName('Cherry IP Agent')
  const emojiAgentName = app.resourceName('Emoji Agent')
  const sessionNames = {
    cherryIpTask: 'MP-199 Cherry IP task',
    emojiTask: 'MP-199 Emoji task',
    cherryIpProject: 'MP-199 Cherry IP project',
    emojiProject: 'MP-199 Emoji project'
  }
  const agents: AgentEntity[] = []
  const sessions: AgentSessionEntity[] = []
  let workspaceId: string | null = null

  const list = () => page.getByTestId('resource-list-session').filter({ visible: true }).last()
  // ResourceList.Item stamps each row with `id="resource-list-option-<session id>"`. Inline rename swaps the title
  // text for an input, so rows are found by the seeded id; the case-unique names only key the seed records.
  const seeded = (name: string) => sessions.find((session) => session.name === name)!
  const row = (name: string) =>
    list().locator(
      `[data-testid="agent-session-row"][id="resource-list-option-${encodeURIComponent(seeded(name).id)}"]`
    )
  const revealRow = (name: string) => revealVirtualized(page, list().getByRole('listbox'), row(name))
  const leadingSlot = (target: Locator) => target.locator('[data-resource-list-leading-slot]')
  const agentLogo = (target: Locator) => target.getByTestId('agent-session-agent-icon')
  const readLogo = (target: Locator) =>
    agentLogo(target).evaluate((node) => ({
      cherryIpOutfit: node.querySelector('[data-cherry-ip-outfit]')?.getAttribute('data-cherry-ip-outfit') ?? null,
      cherryIpColor: node.querySelector('[data-cherry-ip-color]')?.getAttribute('data-cherry-ip-color') ?? null,
      emoji: node.querySelector('[data-slot="emoji-icon-foreground"]')?.textContent ?? null,
      cliIcon: node.querySelector('[data-slot="cli-icon"]') !== null
    }))
  const expectRowLogo = async (name: string, signature: LogoSignature) => {
    await revealRow(name)
    await expect(row(name)).toHaveCount(1)
    await expect(row(name), `${name}: the row must show its title`).toContainText(name)
    const slot = leadingSlot(row(name))
    await expect(slot, `${name}: the leading slot must exist`).toHaveCount(1)
    await expect(slot, `${name}: the leading slot must not stay empty`).not.toHaveAttribute('aria-hidden', 'true')
    const avatar = agentLogo(slot).locator(
      signature.cherryIpOutfit ? '[data-cherry-ip-outfit]' : '[data-slot="emoji-icon"]'
    )
    await expect(avatar, `${name}: the Agent logo must be visible`).toBeVisible()
    const box = await avatar.boundingBox()
    expect(box, `${name}: the Agent logo must be laid out`).not.toBeNull()
    expect(Math.round(box!.width), `${name}: logo width`).toBe(ROW_LOGO_SIZE_PX)
    expect(Math.round(box!.height), `${name}: logo height`).toBe(ROW_LOGO_SIZE_PX)
    expect(await readLogo(row(name)), `${name}: the logo must belong to the row's own Agent`).toEqual(signature)
  }
  const expectNoRowLogo = async () => {
    for (const name of Object.values(sessionNames)) {
      await revealRow(name)
      await expect(row(name)).toBeVisible()
      await expect(row(name), `${name}: the row must show its title`).toContainText(name)
      await expect(agentLogo(row(name)), `${name}: no per-row Agent logo in this grouping`).toHaveCount(0)
    }
    await expect(list().getByTestId('agent-session-agent-icon')).toHaveCount(0)
  }
  const displayMode = () => page.evaluate(() => window.api.preference.get('agent.session.display_mode'))
  // Project and Agent groupings start with every labelled group collapsed (ui.agent.session.expansion.* is
  // null until toggled); the aria-expanded control is a direct child of the header row in both of them.
  const expandGroup = async (name: string) => {
    const label = list().getByRole('button', { name, exact: true })
    await revealVirtualized(page, list().getByRole('listbox'), label)
    await label.hover()
    const toggle = label.locator('xpath=..').locator(':scope > [aria-expanded]')
    if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click()
    await expect(toggle, `${name}: the group must be expanded`).toHaveAttribute('aria-expanded', 'true')
  }

  try {
    testInfo.annotations.push({
      type: 'uncovered',
      description:
        'Channel-bound rows (channel icon wins over the Agent logo): a channel is linked to a session only ' +
        'when the ChannelManager resolves an incoming message from Telegram/Feishu/etc. ' +
        '(ChannelMessageHandler.createSessionForConversation -> channelService.activateSessionTx); neither DataApi ' +
        'nor IpcApi can bind a session, and CI runners must not reach real third-party messengers. The ' +
        'precedence itself stays covered by the SessionItem renderer unit test added with PR #28748.'
    })

    await test.step('1) Seed two Agents with distinct avatars, a work directory, and one session per Agent in both the Tasks group and that directory', async () => {
      // The agent.model column references the model table, so the custom provider's chat model must exist.
      const providerId = await ensureCustomChatProvider(app, page)
      await closeSettings(page)
      const model = createUniqueModelId(providerId, app.config.customProvider.chatModel)
      const createAgent = async (name: string, avatar: string) => {
        const created = (await page.evaluate(
          ({ name, avatar, model }) =>
            window.api.ipcApi.request('ai.agent.create', {
              type: 'claude-code' as const,
              name,
              model,
              configuration: { avatar }
            }),
          { name, avatar, model }
        )) as IpcResult<AgentEntity>
        if (!created.ok) throw new Error(`Agent "${name}" was not created: ${created.error.message}`)
        expect(created.data.configuration?.avatar).toBe(avatar)
        return created.data
      }
      agents.push(await createAgent(cherryIpAgentName, CHERRY_IP_AVATAR))
      agents.push(await createAgent(emojiAgentName, EMOJI_AVATAR))

      await mkdir(projectPath, { recursive: true })
      const registered = (await page.evaluate(
        ({ path, name }) => window.api.ipcApi.request('ai.agent.workspace.register', { path, name }),
        { path: projectPath, name: projectName }
      )) as IpcResult<AgentWorkspaceEntity>
      if (!registered.ok) throw new Error(`Workspace "${projectName}" was not registered: ${registered.error.message}`)
      const workspace = registered.data
      workspaceId = workspace.id
      expect(workspace.name).toBe(projectName)

      const seeds: Array<[string, AgentEntity, AgentSessionWorkspaceSource]> = [
        [sessionNames.cherryIpTask, agents[0], { type: 'system' }],
        [sessionNames.emojiTask, agents[1], { type: 'system' }],
        [sessionNames.cherryIpProject, agents[0], { type: 'user', workspaceId: workspace.id }],
        [sessionNames.emojiProject, agents[1], { type: 'user', workspaceId: workspace.id }]
      ]
      for (const [name, agent, sessionWorkspace] of seeds) {
        const created = await page.evaluate(
          ({ agentId, name, workspace }) =>
            window.api.dataApi.request({
              id: 'mp199-create-session',
              method: 'POST',
              path: '/agent-sessions',
              body: { agentId, name, workspace }
            }),
          { agentId: agent.id, name, workspace: sessionWorkspace }
        )
        expect(created.status, `create ${name}`).toBe(201)
        sessions.push(created.data as AgentSessionEntity)
      }
    })

    await test.step('2) Grouped by work directory, every row shows its own Agent logo in the leading slot', async () => {
      await page.evaluate(() =>
        window.api.preference.setMultiple({
          'agent.session.display_mode': 'workdir',
          'agent.session.position': 'left',
          'agent.session.sort': { by: 'lastActivityAt' as const, direction: 'desc' as const },
          // The shared Agent icon style gates every logo below; 'none' would render no icon at all.
          'agent.icon_type': 'emoji',
          'menu.presentation_mode': 'cherry'
        })
      )
      await page.reload()
      await selectSidebarApp(page, 'Work')
      const view = page.locator('[data-ui~="agent.view"]:visible')
      const showSidebar = view.getByRole('button', { name: 'Show Sidebar', exact: true })
      if (await showSidebar.isVisible()) await showSidebar.click()
      await expect(list().getByRole('listbox')).toBeVisible()
      await expect.poll(displayMode).toBe('workdir')
      // The directory header only exists in work-directory grouping; expand it so its rows render.
      await expandGroup(projectName)

      await expectRowLogo(sessionNames.cherryIpTask, CHERRY_IP_LOGO)
      await expectRowLogo(sessionNames.emojiTask, EMOJI_LOGO)
      await expectRowLogo(sessionNames.cherryIpProject, CHERRY_IP_LOGO)
      await expectRowLogo(sessionNames.emojiProject, EMOJI_LOGO)
      await screenshot('MP-199 work directory rows show their Agent logos')
    })

    await test.step('3) Inline rename keeps the slot but hides the logo until the edit ends', async () => {
      const target = row(sessionNames.emojiProject)
      await revealRow(sessionNames.emojiProject)
      await target.getByText(sessionNames.emojiProject, { exact: true }).dblclick()
      const edit = target.getByRole('textbox', { name: en['agent.session.edit.title'], exact: true })
      await expect(edit).toBeVisible()
      await expect(edit).toHaveValue(sessionNames.emojiProject)
      await expect(leadingSlot(target)).toHaveAttribute('aria-hidden', 'true')
      await expect(agentLogo(target)).toHaveCount(0)
      // Only the edited row hides its logo; the sibling keeps rendering its own.
      await expect(agentLogo(row(sessionNames.cherryIpProject))).toBeVisible()
      await screenshot('MP-199 inline rename hides the row logo')
      await edit.press('Escape')
      await expect(edit).toHaveCount(0)
      await expectRowLogo(sessionNames.emojiProject, EMOJI_LOGO)
    })

    await test.step('4) Agent and Time groupings keep their previous leading-slot behaviour', async () => {
      await selectConversationListOption(list(), 'Group by', en['agent.session.display.agent'])
      await expect.poll(displayMode).toBe('agent')
      // Agent grouping carries the logo on the group header, never on the rows.
      await expandGroup(cherryIpAgentName)
      await expandGroup(emojiAgentName)
      const cherryIpHeader = list().getByRole('button', { name: cherryIpAgentName, exact: true })
      await expect(cherryIpHeader.locator(`[data-cherry-ip-outfit="${CHERRY_IP_LOGO.cherryIpOutfit}"]`)).toBeVisible()
      await expectNoRowLogo()
      await screenshot('MP-199 Agent grouping keeps logos on headers only')

      await selectConversationListOption(list(), 'Group by', en['agent.session.display.time'])
      await expect.poll(displayMode).toBe('time')
      await expectNoRowLogo()
      await screenshot('MP-199 Time grouping has no per-row logos')

      // Switching back through the same menu restores the row logos without a reload.
      await selectConversationListOption(list(), 'Group by', en['agent.session.display.workdir'])
      await expect.poll(displayMode).toBe('workdir')
      await expandGroup(projectName)
      await expectRowLogo(sessionNames.cherryIpTask, CHERRY_IP_LOGO)
      await expectRowLogo(sessionNames.emojiProject, EMOJI_LOGO)
    })
  } finally {
    const cleanup = page.evaluate(
      async ({ previous, sessionIds, agentIds, workspaceId }) => {
        await window.api.preference.setMultiple({
          'agent.session.display_mode': previous.displayMode,
          'agent.session.position': previous.position,
          'agent.session.sort': previous.sort,
          'agent.icon_type': previous.iconType,
          'menu.presentation_mode': previous.menuMode
        })
        if (sessionIds.length) {
          const deleted = (await window.api.ipcApi.request('ai.agent.session.delete_permanently', {
            sessionIds
          })) as IpcResult<{ deletedIds: string[] }>
          if (!deleted.ok || sessionIds.some((id) => !deleted.data.deletedIds.includes(id))) {
            throw new Error('Case session cleanup failed')
          }
        }
        for (const agentId of agentIds) {
          const deleted = (await window.api.ipcApi.request('ai.agent.delete_permanently', {
            agentId,
            deleteSessions: true
          })) as IpcResult<{ deleted: boolean }>
          if (!deleted.ok || !deleted.data.deleted) throw new Error('Case Agent cleanup failed')
        }
        if (workspaceId) {
          const removed = (await window.api.ipcApi.request('ai.agent.workspace.delete', {
            workspaceId
          })) as IpcResult<{ deletedIds: string[] }>
          if (!removed.ok) throw new Error('Case workspace cleanup failed')
        }
      },
      {
        previous,
        sessionIds: sessions.map((session) => session.id),
        agentIds: agents.map((agent) => agent.id),
        workspaceId
      }
    )
    await cleanup.finally(() => rm(projectPath, { recursive: true, force: true }))
  }
}
