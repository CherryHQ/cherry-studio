import { mockDataApiService } from '@test-mocks/renderer/DataApiService'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18next from 'i18next'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import type { InstalledSkill } from '@shared/data/types/agent'
import { aiErrorCodes } from '@shared/ipc/errors/ai'
import { IpcError } from '@shared/ipc/errors/IpcError'

const mocks = vi.hoisted(() => ({
  enablePlugin: vi.fn(),
  getPlugin: vi.fn(),
  setEnabled: vi.fn(),
  createSession: vi.fn(),
  addBack: vi.fn(),
  openRoute: vi.fn()
}))

vi.unmock('@data/hooks/useDataApi')
vi.unmock('@cherrystudio/ui')
vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: (route: string, input: unknown) => {
      if (route === 'plugin.get') return mocks.getPlugin(input)
      if (route === 'plugin.set_enabled') return mocks.setEnabled(input)
      if (route === 'ai.agent.skill_session.create') return mocks.createSession(input)
      if (route === 'ai.agent.assistant.add_back') return mocks.addBack(input)
      throw new Error(`Unexpected IPC route: ${route}`)
    }
  }
}))
vi.mock('@renderer/services/mainWindowNavigation', () => ({ openRoute: mocks.openRoute }))
vi.mock('@renderer/services/plugins/uiPluginRegistry', () => ({
  uiPluginRegistry: { enablePlugin: mocks.enablePlugin }
}))

import { SkillLauncherProvider, useSkillLauncher } from '../useSkillLauncher'

function createSkill(isGlobalEnabled: boolean, sourcePluginId?: string): InstalledSkill {
  return {
    id: 'skill-1',
    name: 'Writer',
    description: null,
    folderName: 'writer',
    source: sourcePluginId ? 'plugin' : 'local',
    sourcePluginId,
    sourceUrl: null,
    namespace: null,
    author: null,
    version: null,
    sourceTags: [],
    contentHash: 'hash',
    isGlobalEnabled,
    mirrorEnabled: false,
    isEnabled: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  }
}

const disabledPlugin = {
  id: 'writing-tools',
  display: { displayName: 'Writing Tools' },
  installState: 'installed-disabled',
  manifestSource: 'plugin.json',
  skills: [{ installedSkillId: 'skill-1' }]
}

function LauncherProbe({ skill }: { skill: InstalledSkill }) {
  const launchSkill = useSkillLauncher()
  return (
    <button type="button" onClick={() => void launchSkill(skill)}>
      Try now
    </button>
  )
}

async function launch(skill: InstalledSkill) {
  const user = userEvent.setup()
  render(
    <SkillLauncherProvider>
      <LauncherProbe skill={skill} />
    </SkillLauncherProvider>
  )
  await user.click(screen.getByRole('button', { name: 'Try now' }))
  return user
}

async function expectSessionOpened() {
  await waitFor(() =>
    expect(mocks.openRoute).toHaveBeenCalledExactlyOnceWith('/app/agents', {
      intent: 'skill',
      sessionId: 'session-1',
      skillId: 'skill-1'
    })
  )
  expect(mocks.createSession).toHaveBeenCalledExactlyOnceWith({ skillId: 'skill-1' })
}

describe('useSkillLauncher', () => {
  beforeAll(async () => {
    await i18next.changeLanguage('en-US')
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mockDataApiService.patch.mockResolvedValue(createSkill(true))
    mocks.getPlugin.mockReset().mockResolvedValue(disabledPlugin)
    mocks.setEnabled.mockReset().mockResolvedValue({ id: disabledPlugin.id, installState: 'installed-enabled' })
    mocks.createSession.mockResolvedValue({ sessionId: 'session-1' })
  })

  it('creates one prepared Skill session and opens the Agent route for an enabled Skill', async () => {
    await launch(createSkill(true))
    await expectSessionOpened()
    expect(mockDataApiService.patch).not.toHaveBeenCalled()
  })

  it('offers to add a missing Cherry Assistant back, then tries the same Skill', async () => {
    mocks.createSession.mockRejectedValueOnce(new IpcError(aiErrorCodes.AI_AGENT_ASSISTANT_MISSING, 'missing'))
    await launch(createSkill(true))

    await waitFor(() =>
      expect(mocks.openRoute).toHaveBeenCalledExactlyOnceWith('/app/agents', {
        intent: 'skill',
        sessionId: 'session-1',
        skillId: 'skill-1'
      })
    )
    expect(popup.confirm).toHaveBeenCalledOnce()
    expect(mocks.addBack).toHaveBeenCalledExactlyOnceWith({ createSession: false })
    expect(mocks.createSession.mock.calls).toEqual([[{ skillId: 'skill-1' }], [{ skillId: 'skill-1' }]])
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('names the disabled plugin and waits for it before enabling a separately disabled Skill and opening a session', async () => {
    const skill = createSkill(false, disabledPlugin.id)
    mockDataApiService.get.mockResolvedValue(skill)
    const user = await launch(skill)
    const confirm = await screen.findByRole('button', { name: 'Enable and try' })
    const enabled = Promise.withResolvers<{ installState: string }>()
    mocks.setEnabled.mockReturnValueOnce(enabled.promise)
    expect(screen.getByRole('dialog')).toHaveTextContent(disabledPlugin.display.displayName)
    expect(screen.getByRole('dialog')).toHaveTextContent(skill.name)
    await user.click(confirm)
    expect(mocks.setEnabled).toHaveBeenCalledExactlyOnceWith({ pluginId: disabledPlugin.id, enabled: true })
    expect(mockDataApiService.patch).not.toHaveBeenCalled()
    expect(mocks.createSession).not.toHaveBeenCalled()
    await act(async () => enabled.resolve({ installState: 'installed-enabled' }))

    await expectSessionOpened()
    expect(mocks.enablePlugin).toHaveBeenCalledWith(disabledPlugin.id)
    expect(mockDataApiService.patch).toHaveBeenCalledWith('/skills/skill-1', { body: { isGlobalEnabled: true } })
    expect(mockDataApiService.patch).toHaveBeenCalledBefore(mocks.createSession)
  })

  it('does not rewrite an already enabled component when the parent alone was disabled', async () => {
    mockDataApiService.get.mockResolvedValue(createSkill(true, disabledPlugin.id))
    const user = await launch(createSkill(false, disabledPlugin.id))
    await user.click(await screen.findByRole('button', { name: 'Enable and try' }))

    await expectSessionOpened()
    expect(mocks.setEnabled).toHaveBeenCalledWith({ pluginId: disabledPlugin.id, enabled: true })
    expect(mockDataApiService.patch).not.toHaveBeenCalled()
  })

  it('does not enable the plugin or Skill or create a session on cancel', async () => {
    const user = await launch(createSkill(false, disabledPlugin.id))
    await user.click(await screen.findByRole('button', { name: 'Cancel' }))

    expect(mocks.setEnabled).not.toHaveBeenCalled()
    expect(mocks.createSession).not.toHaveBeenCalled()
    expect(mocks.enablePlugin).not.toHaveBeenCalled()
    expect(mockDataApiService.patch).not.toHaveBeenCalled()
    expect(mocks.openRoute).not.toHaveBeenCalled()
  })

  it('ignores a slow plugin lookup after a newer confirmation has been cancelled', async () => {
    const first = Promise.withResolvers<typeof disabledPlugin>()
    mocks.getPlugin.mockReturnValueOnce(first.promise)
    const user = await launch(createSkill(false, disabledPlugin.id))
    await user.click(screen.getByRole('button', { name: 'Try now' }))
    await user.click(await screen.findByRole('button', { name: 'Cancel' }))
    await act(async () => first.resolve(disabledPlugin))

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('reports a failed plugin enable without activating its UI, changing the Skill or creating a session', async () => {
    const user = await launch(createSkill(false, disabledPlugin.id))
    const confirm = await screen.findByRole('button', { name: 'Enable and try' })
    mocks.setEnabled.mockRejectedValueOnce(new Error('enable failed'))
    await user.click(confirm)

    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(mocks.enablePlugin).not.toHaveBeenCalled()
    expect(mockDataApiService.patch).not.toHaveBeenCalled()
    expect(mocks.createSession).not.toHaveBeenCalled()
    expect(mocks.openRoute).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Try now' })).toBeEnabled()
  })

  it.each([
    ['bundled Skill', disabledPlugin.id, 'plugin.json'],
    ['standalone wrapper Skill', 'skill-local-writer-1a2b3c4d', 'SKILL.md']
  ])('only enables the %s when its plugin is already enabled', async (_, id, manifestSource) => {
    mocks.getPlugin.mockResolvedValueOnce({ ...disabledPlugin, id, manifestSource, installState: 'installed-enabled' })
    const user = await launch(createSkill(false, id))
    const confirm = await screen.findByRole('button', { name: 'Enable and try' })
    expect(screen.getByRole('dialog')).not.toHaveTextContent(disabledPlugin.display.displayName)
    await user.click(confirm)

    await expectSessionOpened()
    expect(mockDataApiService.patch).toHaveBeenCalledWith('/skills/skill-1', { body: { isGlobalEnabled: true } })
    expect(mocks.setEnabled).not.toHaveBeenCalled()
  })

  it('enables a disabled Skill before creating its prepared session', async () => {
    const user = await launch(createSkill(false))
    expect(mocks.createSession).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Enable and try' }))

    await expectSessionOpened()
    expect(mockDataApiService.patch).toHaveBeenCalledExactlyOnceWith('/skills/skill-1', {
      body: { isGlobalEnabled: true }
    })
    expect(mockDataApiService.patch).toHaveBeenCalledBefore(mocks.createSession)
  })

  it.each(['fails', 'returns a still-disabled Skill'])(
    'does not create an empty session when the Skill update %s',
    async (failure) => {
      if (failure === 'fails') mockDataApiService.patch.mockRejectedValueOnce(new Error('enable failed'))
      else mockDataApiService.patch.mockResolvedValueOnce(createSkill(false))
      const user = await launch(createSkill(false))
      await user.click(screen.getByRole('button', { name: 'Enable and try' }))

      await waitFor(() => expect(toast.error).toHaveBeenCalled())
      expect(mocks.createSession).not.toHaveBeenCalled()
      expect(mocks.openRoute).not.toHaveBeenCalled()
    }
  )
})
