import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance, type TFunction } from 'i18next'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ComposerToolLauncher } from '@renderer/components/composer/toolLauncher'
import { defaultFilterFn } from '@renderer/components/QuickPanel/defaultStrategies'
import zh from '@renderer/i18n/locales/zh-cn.json'
import { getLocalAgentLaunchMode } from '@shared/ai/localAgent'

// The global renderer UI stand-in closes ConfirmDialog unconditionally on
// confirm; the no-agent case needs the real return-false-keeps-open contract.
vi.mock('@cherrystudio/ui', () => vi.importActual('@cherrystudio/ui'))

const mocks = vi.hoisted(() => ({
  registerLaunchers: vi.fn<(launchers: ComposerToolLauncher[]) => () => void>(() => () => undefined),
  updateAgent: vi.fn(),
  ipcRequest: vi.fn(),
  toastError: vi.fn(),
  permissionMode: 'default' as string | undefined,
  agent: { id: 'agent-1', name: 'Support Bot' } as { id: string; name: string } | undefined
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.ipcRequest }
}))

vi.mock('@renderer/services/toast', () => ({
  toast: { error: mocks.toastError }
}))

vi.mock('@renderer/hooks/agent/useAgent', () => ({
  useAgent: () => ({
    agent: mocks.agent ? { ...mocks.agent, configuration: { permission_mode: mocks.permissionMode } } : undefined
  }),
  useUpdateAgent: () => ({ updateAgent: mocks.updateAgent })
}))

import permissionModeTool from '../permissionModeTool'

const t = ((key: string, fallback?: string) => fallback ?? key) as unknown as TFunction
const i18n = createInstance()
beforeAll(async () => {
  await i18n.init({ lng: 'zh', resources: { zh: { translation: zh } }, keySeparator: false })
})

function expectSearchMatch({ label, icon, description, searchAliases }: ComposerToolLauncher, query: string) {
  expect(defaultFilterFn({ label, icon, description, searchAliases }, query, /./, new WeakMap()), query).toBe(true)
}

const renderLauncher = () => {
  const Runtime = permissionModeTool.composer!.runtime!
  const context = {
    t,
    launcher: { registerLaunchers: mocks.registerLaunchers },
    session: { agentId: 'agent-1' }
  }

  render(<Runtime context={context as any} />)

  const launchers = mocks.registerLaunchers.mock.calls.at(-1)?.[0] ?? []
  return launchers[0]
}

const renderRuntime = () => renderLauncher()?.submenu ?? []

describe('permissionModeTool submenu', () => {
  afterEach(async () => {
    cleanup()
    // Radix restores focus in a deferred task, before this jsdom environment is disposed.
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  })
  beforeEach(() => {
    mocks.registerLaunchers.mockClear()
    mocks.updateAgent.mockClear()
    mocks.ipcRequest.mockReset().mockResolvedValue(null)
    mocks.toastError.mockClear()
    mocks.permissionMode = 'default'
    mocks.agent = { id: 'agent-1', name: 'Support Bot' }
  })

  it('offers planning as a root toggle instead of a permission submenu choice', () => {
    renderLauncher()
    const launchers = mocks.registerLaunchers.mock.calls.at(-1)?.[0] ?? []
    const permission = launchers.find((item) => item.id === 'permission-mode')
    const plan = launchers.find((item) => item.id === 'plan-mode')
    expect(permission?.submenu?.some((item) => item.id === 'permission-mode-plan')).toBe(false)
    expect(plan?.sources).toEqual(['popover', 'root-panel'])
    expect(plan?.active).toBe(false)
    plan?.action?.({} as any)
    expect(mocks.updateAgent).toHaveBeenCalledWith(
      { id: 'agent-1', configuration: { permission_mode: 'plan' } },
      { showSuccessToast: false }
    )
  })

  it('returns to ordinary approval when the active root plan toggle is selected', () => {
    mocks.permissionMode = 'plan'
    renderLauncher()
    const plan = mocks.registerLaunchers.mock.calls.at(-1)?.[0].find((item) => item.id === 'plan-mode')
    expect(plan?.active).toBe(true)
    plan?.action?.({} as any)
    expect(mocks.updateAgent).toHaveBeenCalledWith(
      { id: 'agent-1', configuration: { permission_mode: 'default' } },
      { showSuccessToast: false }
    )
  })

  // The quick panel row is a fixed-height single line: a stacked warning under the title
  // overflows it and collides with the neighbouring rows.

  it('holds Full Access behind a scope confirmation instead of persisting it from the submenu', async () => {
    const user = userEvent.setup()
    const submenu = renderRuntime()
    const fullAccess = submenu.find((item) => item.id === 'permission-mode-bypassPermissions')
    expect(fullAccess).toBeDefined()

    fullAccess?.action?.({} as any)

    expect(mocks.updateAgent).not.toHaveBeenCalled()
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect(screen.getByText('Enable Full Access?')).toBeInTheDocument()
    expect(screen.getByText('Support Bot')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Enable Full Access' }))

    expect(mocks.updateAgent).toHaveBeenCalledTimes(1)
    expect(mocks.updateAgent).toHaveBeenCalledWith(
      { id: 'agent-1', configuration: { permission_mode: 'bypassPermissions' } },
      { showSuccessToast: false }
    )
  })

  it('persists other modes from the submenu without a confirmation', () => {
    const submenu = renderRuntime()
    const auto = submenu.find((item) => item.id === 'permission-mode-auto')
    expect(auto).toBeDefined()

    auto?.action?.({} as any)

    expect(mocks.updateAgent).toHaveBeenCalledWith(
      { id: 'agent-1', configuration: { permission_mode: 'auto' } },
      { showSuccessToast: false }
    )
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('switches Codex between manual and intelligent approval from the permission menu', () => {
    mocks.permissionMode = 'acceptEdits'
    const Runtime = permissionModeTool.composer!.runtime!
    const context = {
      t,
      launcher: { registerLaunchers: mocks.registerLaunchers },
      session: {
        agentId: 'agent-1',
        agentType: 'local',
        localPermission: { mode: getLocalAgentLaunchMode({ presetId: 'codex', env: {} }) }
      }
    }
    const { rerender } = render(<Runtime context={context as any} />)
    const submenu = () => mocks.registerLaunchers.mock.calls.at(-1)?.[0][0]?.submenu ?? []
    const auto = submenu().find((item) => item.id === 'permission-mode-auto')
    expect(render(<>{auto?.label}</>).getByText('Approve for Me')).toBeInTheDocument()
    expect(auto?.tooltip).toBeUndefined()
    auto?.action?.({} as any)
    expect(mocks.updateAgent).toHaveBeenLastCalledWith(
      { id: 'agent-1', configuration: { permission_mode: 'auto' } },
      { showSuccessToast: false }
    )

    mocks.permissionMode = 'auto'
    rerender(<Runtime context={context as any} />)
    expect(submenu().find((item) => item.id === 'permission-mode-auto')?.active).toBe(true)
    const manual = submenu().find((item) => item.id === 'permission-mode-default')
    expect(
      render(<>{manual?.description}</>).getByText('local_agents.modes.workspace_manual_approval_description')
    ).toBeInTheDocument()
    manual?.action?.({} as any)
    expect(mocks.updateAgent).toHaveBeenLastCalledWith(
      { id: 'agent-1', configuration: { permission_mode: 'default' } },
      { showSuccessToast: false }
    )
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('drops a pending Full Access confirmation when another mode is chosen', async () => {
    const submenu = renderRuntime()
    submenu.find((item) => item.id === 'permission-mode-bypassPermissions')?.action?.({} as any)
    expect(await screen.findByRole('dialog')).toBeInTheDocument()

    submenu.find((item) => item.id === 'permission-mode-auto')?.action?.({} as any)

    expect(mocks.updateAgent).toHaveBeenCalledTimes(1)
    expect(mocks.updateAgent).toHaveBeenCalledWith(
      { id: 'agent-1', configuration: { permission_mode: 'auto' } },
      { showSuccessToast: false }
    )
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('drops a pending Full Access confirmation when a newer restrictive mode arrives', async () => {
    mocks.permissionMode = 'auto'
    const Runtime = permissionModeTool.composer!.runtime!
    const context = { t, launcher: { registerLaunchers: mocks.registerLaunchers }, session: { agentId: 'agent-1' } }
    const { rerender } = render(<Runtime context={context as any} />)
    const submenu = mocks.registerLaunchers.mock.calls.at(-1)?.[0]?.[0]?.submenu ?? []
    submenu.find((item) => item.id === 'permission-mode-bypassPermissions')?.action?.({} as any)
    expect(await screen.findByRole('dialog')).toBeInTheDocument()

    mocks.permissionMode = 'plan'
    rerender(<Runtime context={context as any} />)

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.queryByRole('button', { name: 'Enable Full Access' })).not.toBeInTheDocument()
    expect(mocks.updateAgent).not.toHaveBeenCalled()
  })

  it('keeps the confirmation open when there is no agent to apply it to', async () => {
    const user = userEvent.setup()
    mocks.agent = undefined
    const submenu = renderRuntime()
    submenu.find((item) => item.id === 'permission-mode-bypassPermissions')?.action?.({} as any)
    expect(await screen.findByRole('dialog')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Enable Full Access' }))

    expect(mocks.updateAgent).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('keeps unrelated mode catalogs out of the permission toolbar', () => {
    const codexMode = {
      id: 'codex-mode',
      currentValue: 'workspace',
      options: [
        { value: 'readOnly', name: 'Read Only', permissionMode: 'plan' },
        { value: 'workspace', name: 'Workspace', permissionMode: 'acceptEdits' },
        { value: 'fullAccess', name: 'Full Access', permissionMode: 'bypassPermissions' }
      ]
    }
    const piMode = {
      id: 'mode',
      currentValue: 'medium',
      options: [
        { value: 'off', name: 'Thinking: off' },
        { value: 'medium', name: 'Thinking: medium' }
      ]
    }

    expect(
      permissionModeTool.condition?.({
        scope: 'session',
        session: { agentId: 'a1', sessionId: 's1', agentType: 'local', localPermission: { mode: codexMode } }
      } as any)
    ).toBe(true)
    expect(
      permissionModeTool.condition?.({
        scope: 'session',
        session: {
          agentId: 'a2',
          sessionId: 's2',
          agentType: 'local',
          localPermission: { mode: piMode }
        }
      } as any)
    ).toBe(false)
    expect(
      permissionModeTool.condition?.({
        scope: 'session',
        session: { agentId: 'a3', sessionId: 's3', agentType: 'local', localPermission: {} }
      } as any)
    ).toBe(false)
  })

  it('changes execution environment from session options and confirms disabling the sandbox separately', async () => {
    const user = userEvent.setup()
    const Runtime = permissionModeTool.composer!.runtime!
    render(
      <Runtime
        context={
          {
            t,
            launcher: { registerLaunchers: mocks.registerLaunchers },
            session: {
              agentId: 'agent-local',
              sessionId: 'session-local',
              agentType: 'local',
              localPermission: {
                options: [
                  {
                    id: 'environment',
                    name: 'Execution environment',
                    category: 'mode',
                    type: 'select',
                    currentValue: 'local',
                    options: [
                      { value: 'local', name: 'Local' },
                      { value: 'orb', name: 'Orb' }
                    ]
                  },
                  {
                    id: 'sandbox',
                    name: 'Sandbox',
                    role: 'security',
                    type: 'boolean',
                    currentValue: true,
                    confirmationValue: false
                  }
                ]
              }
            }
          } as any
        }
      />
    )
    const launchers = mocks.registerLaunchers.mock.calls.at(-1)?.[0] ?? []
    const sessionMenu = launchers.find((item) => item.id === 'local-session-options')
    const permissionMenu = launchers.find((item) => item.id === 'permission-mode')
    sessionMenu?.submenu
      ?.find((item) => item.id === 'local-option:environment')
      ?.submenu?.find((item) => item.label === 'Orb')
      ?.action?.({} as any)
    expect(mocks.ipcRequest).toHaveBeenCalledWith('ai.local_agents.set_config_option', {
      sessionId: 'session-local',
      configId: 'environment',
      value: 'orb'
    })
    expect(sessionMenu?.submenu?.some((item) => item.id === 'local-option:sandbox')).toBe(false)
    permissionMenu?.submenu
      ?.find((item) => item.id === 'local-option:sandbox')
      ?.submenu?.find((item) => item.label === 'common.disabled')
      ?.action?.({} as any)
    expect(mocks.ipcRequest).toHaveBeenCalledTimes(1)
    await user.click(await screen.findByRole('button', { name: 'Enable Full Access' }))
    expect(mocks.ipcRequest).toHaveBeenLastCalledWith('ai.local_agents.set_config_option', {
      sessionId: 'session-local',
      configId: 'sandbox',
      value: false
    })
  })

  it('keeps native search terms for Devin session choices without writing an Agent permission', async () => {
    const Runtime = permissionModeTool.composer!.runtime!
    const context = {
      t: i18n.t,
      launcher: { registerLaunchers: mocks.registerLaunchers },
      session: {
        agentId: 'agent-local',
        sessionId: 'session-devin',
        agentType: 'local',
        localPermission: {
          providerId: 'local-provider',
          presetId: 'devin',
          options: [
            {
              id: 'mode',
              name: 'Mode',
              role: 'mode',
              type: 'select',
              currentValue: 'ask',
              options: [
                { value: 'ask', name: 'Ask', workflowOnly: true },
                {
                  value: 'accept-edits',
                  name: 'accept-edits',
                  description: 'Edit workspace files',
                  permissionMode: 'default'
                }
              ]
            }
          ]
        }
      }
    }
    render(<Runtime context={context as any} />)
    const menu = mocks.registerLaunchers.mock.calls.at(-1)?.[0].find((item) => item.id === 'local-session-options')
    const edit = menu?.submenu
      ?.find((item) => item.id === 'local-option:mode')
      ?.submenu?.find((item) => item.label === zh['local_agents.modes.accept_edits'])!
    expectSearchMatch(edit, 'accept-edits')
    expectSearchMatch(edit, 'workspace files')
    expectSearchMatch(edit, zh['local_agents.modes.devin_accept_edits_description'])
    await act(async () => {
      edit.action?.({} as any)
    })
    expect(mocks.ipcRequest).toHaveBeenCalledWith('ai.local_agents.set_config_option', {
      sessionId: 'session-devin',
      configId: 'mode',
      value: 'accept-edits'
    })
    expect(mocks.updateAgent).not.toHaveBeenCalled()
  })

  it('localizes Antigravity permissions without changing the saved mode', () => {
    const Runtime = permissionModeTool.composer!.runtime!
    const context = {
      t: i18n.t,
      launcher: { registerLaunchers: mocks.registerLaunchers },
      session: {
        agentId: 'agent-1',
        agentType: 'local',
        localPermission: {
          providerId: 'local-provider',
          presetId: 'antigravity-acp',
          mode: {
            id: 'cherry:launch-permissions',
            nativePermissionNames: true,
            currentValue: 'auto',
            options: [
              {
                value: 'default',
                name: 'Default',
                description: 'Ask before edits and commands, per your permission settings.',
                permissionMode: 'default'
              },
              {
                value: 'accept-edits',
                name: 'Accept edits',
                description: 'Approve file edits in the workspace without asking.',
                permissionMode: 'acceptEdits'
              },
              {
                value: 'auto',
                name: 'Auto',
                description: 'Approve edits and safe commands; ask before irreversible actions.',
                permissionMode: 'auto'
              },
              {
                value: 'cherry:launch-bypass',
                name: 'Full Access',
                permissionMode: 'bypassPermissions',
                usesCanonicalLabel: true
              }
            ]
          }
        }
      }
    }
    mocks.permissionMode = undefined
    render(<Runtime context={context as any} />)
    const menu = mocks.registerLaunchers.mock.calls.at(-1)?.[0].find((item) => item.id === 'permission-mode')
    const entries = menu!.submenu!
    render(
      <>
        {entries.map(({ id, label, description }) => (
          <div key={id}>
            {label}
            {description}
          </div>
        ))}
      </>
    )
    const auto = zh['code.adv.permission_modes.auto']
    expect(menu?.tooltip).toContain(auto)
    expect(screen.getByText(zh['local_agents.modes.default'])).toBeInTheDocument()
    expect(screen.getByText(zh['local_agents.modes.antigravity_ask_description'])).toBeInTheDocument()
    expect(screen.getByText(zh['local_agents.modes.antigravity_workspace_edits_description'])).toBeInTheDocument()
    expect(screen.getByText(zh['local_agents.modes.antigravity_auto_description'])).toBeInTheDocument()
    expect(screen.getByText(zh['agent.settings.tooling.permissionMode.bypassPermissions.title'])).toBeInTheDocument()
    const autoItem = entries.find((item) => item.label === auto)!
    for (const query of [
      auto,
      'Auto',
      'irreversible',
      'safe commands',
      zh['local_agents.modes.antigravity_auto_description']
    ]) {
      expectSearchMatch(autoItem, query)
    }
    entries.find((item) => item.label === zh['local_agents.modes.accept_edits'])?.action?.({} as any)
    expect(mocks.updateAgent).toHaveBeenCalledWith(
      { id: 'agent-1', configuration: { permission_mode: 'acceptEdits' } },
      { showSuccessToast: false }
    )
  })

  it.each([
    ['denyUnmatched', zh['local_agents.modes.muse_deny_unmatched']],
    ['promptUnmatched', zh['local_agents.modes.muse_prompt_unmatched']]
  ])('shows the current Muse policy %s while saving the shared permission', (currentValue, expectedName) => {
    mocks.agent = { id: 'agent-local', name: 'Muse' }
    mocks.permissionMode = undefined
    const Runtime = permissionModeTool.composer!.runtime!
    const context = {
      t: i18n.t,
      launcher: { registerLaunchers: mocks.registerLaunchers },
      session: {
        agentId: 'agent-local',
        sessionId: 'session-muse',
        agentType: 'local',
        localPermission: {
          providerId: 'local-provider',
          presetId: 'muse-code',
          mode: {
            id: 'mode',
            currentValue,
            nativePermissionNames: true,
            options: [
              { value: 'onRequest', name: 'Ask on request', permissionMode: 'default' },
              { value: 'promptUnmatched', name: 'Ask before unmatched actions', permissionMode: 'default' },
              { value: 'denyUnmatched', name: 'Deny unmatched actions', permissionMode: 'default' },
              { value: 'allowAll', name: 'Allow all', permissionMode: 'bypassPermissions' }
            ]
          }
        }
      }
    }
    render(<Runtime context={context as any} />)

    const launchers = mocks.registerLaunchers.mock.calls.at(-1)?.[0] ?? []
    const menu = launchers.find((item) => item.id === 'permission-mode')
    expect(menu?.tooltip).toContain(expectedName)
    expect(menu?.description).toBe(expectedName)
    expect(mocks.updateAgent).not.toHaveBeenCalled()
    menu?.submenu?.find(({ label }) => label === zh['local_agents.modes.muse_on_request'])?.action?.({} as any)
    expect(mocks.updateAgent).toHaveBeenCalledWith(
      { id: 'agent-local', configuration: { permission_mode: 'default' } },
      { showSuccessToast: false }
    )
  })

  it('saves local Plan and permission choices on the Agent', async () => {
    const user = userEvent.setup()
    mocks.agent = { id: 'agent-local', name: 'ZCode Local' }
    mocks.permissionMode = 'acceptEdits'
    const Runtime = permissionModeTool.composer!.runtime!
    const zcodeMode = {
      id: 'mode',
      currentValue: 'build',
      options: [
        { value: 'plan', name: 'plan', permissionMode: 'plan' },
        { value: 'build', name: 'build', permissionMode: 'acceptEdits' },
        { value: 'edit', name: 'edit', permissionMode: 'acceptEdits' },
        { value: 'guarded', name: 'guarded', permissionMode: 'default' },
        { value: 'yolo', name: 'yolo', permissionMode: 'bypassPermissions' }
      ]
    }
    const context = {
      t,
      launcher: { registerLaunchers: mocks.registerLaunchers },
      session: {
        agentId: 'agent-local',
        sessionId: 'session-zcode',
        agentType: 'local',
        localPermission: { mode: zcodeMode, disabled: false }
      }
    }

    const { rerender } = render(<Runtime context={context as any} />)
    const launchers = mocks.registerLaunchers.mock.calls.at(-1)?.[0] ?? []
    const permission = launchers.find((item) => item.id === 'permission-mode')
    const plan = launchers.find((item) => item.id === 'plan-mode')
    const submenu = permission?.submenu ?? []
    expect(submenu.map((item) => item.id)).toEqual([
      'permission-mode-default',
      'permission-mode-acceptEdits',
      'permission-mode-bypassPermissions'
    ])
    expect(submenu.find((item) => item.id === 'permission-mode-acceptEdits')?.active).toBe(true)

    submenu.find((item) => item.id === 'permission-mode-default')?.action?.({} as any)
    expect(mocks.updateAgent).toHaveBeenCalledWith(
      { id: 'agent-local', configuration: { permission_mode: 'default' } },
      { showSuccessToast: false }
    )

    mocks.updateAgent.mockClear()
    expect(plan?.sources).toContain('root-panel')
    plan?.action?.({} as any)
    expect(mocks.updateAgent).toHaveBeenCalledWith(
      { id: 'agent-local', configuration: { permission_mode: 'plan' } },
      { showSuccessToast: false }
    )

    // Full Access requires confirmation.
    mocks.updateAgent.mockClear()
    submenu.find((item) => item.id === 'permission-mode-bypassPermissions')?.action?.({} as any)
    expect(mocks.updateAgent).not.toHaveBeenCalled()
    expect(await screen.findByRole('dialog')).toHaveTextContent('ZCode Local')
    await user.click(screen.getByRole('button', { name: 'Enable Full Access' }))
    expect(mocks.updateAgent).toHaveBeenCalledWith(
      { id: 'agent-local', configuration: { permission_mode: 'bypassPermissions' } },
      { showSuccessToast: false }
    )

    // Streaming disables submenu choices and blocks mode switches.
    mocks.updateAgent.mockClear()
    rerender(
      <Runtime
        context={
          {
            ...context,
            session: {
              ...context.session,
              localPermission: { mode: zcodeMode, disabled: true }
            }
          } as any
        }
      />
    )
    const disabledSubmenu = mocks.registerLaunchers.mock.calls.at(-1)?.[0]?.[0]?.submenu ?? []
    expect(disabledSubmenu.every((item) => item.disabled === true)).toBe(true)
    disabledSubmenu.find((item) => item.id === 'permission-mode-default')?.action?.({} as any)
    expect(mocks.updateAgent).not.toHaveBeenCalled()

    // Config-backed permissions use the same Agent update.
    mocks.updateAgent.mockClear()
    const ampConfigPermission = {
      id: 'permissions',
      currentValue: 'default',
      options: [
        { value: 'default', name: 'Default', permissionMode: 'default' },
        { value: 'bypass', name: 'Bypass', permissionMode: 'bypassPermissions' }
      ]
    }
    rerender(
      <Runtime
        context={
          {
            ...context,
            session: {
              agentId: 'agent-amp',
              sessionId: 'session-amp',
              agentType: 'local',
              localPermission: { mode: ampConfigPermission, disabled: false }
            }
          } as any
        }
      />
    )
    const ampSubmenu = mocks.registerLaunchers.mock.calls.at(-1)?.[0]?.[0]?.submenu ?? []
    expect(ampSubmenu.map((item) => item.id)).toEqual(['permission-mode-default', 'permission-mode-bypassPermissions'])
    act(() => {
      ampSubmenu.find((item) => item.id === 'permission-mode-bypassPermissions')?.action?.({} as any)
    })
    await user.click(await screen.findByRole('button', { name: 'Enable Full Access' }))
    expect(mocks.updateAgent).toHaveBeenCalledWith(
      { id: 'agent-amp', configuration: { permission_mode: 'bypassPermissions' } },
      { showSuccessToast: false }
    )
  })
})
