import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { defineUiPlugin, UiPluginRegistry } from '@cherrystudio/plugin-sdk/ui'
import { agentWorkspaceInlineStatusSlot, agentWorkspaceProvisionerOptionsSlot } from '@cherrystudio/plugin-sdk/ui/agent'
import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { AgentWorkspaceEnvironmentEntity } from '@shared/data/api/schemas/agentWorkspaceEnvironments'

import {
  getUserWorkspaceId,
  type PendingEnvironmentProvision,
  WorkspaceEnvironmentComposerBar
} from '../WorkspaceEnvironmentAction'

const baseSession: AgentSessionEntity = {
  id: 'placeholder',
  agentId: 'agent-1',
  model: null,
  name: '',
  isNameManuallyEdited: false,
  workspaceId: 'ws-1',
  workspace: {
    id: 'ws-1',
    name: 'project',
    path: '/Users/jd/project',
    type: 'user',
    orderKey: 'a',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  },
  orderKey: 'a',
  lastActivityAt: '2026-01-01T00:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

const existingEnvironment: AgentWorkspaceEnvironmentEntity = {
  id: 'env-1',
  workspaceId: 'ws-1',
  name: 'project (feat/demo)',
  path: '/tmp/worktrees/project-feat-demo',
  pluginId: 'vcs',
  provisionerId: 'worktree',
  releasedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

function Harness({
  session = baseSession,
  registry,
  onSelectEnvironment = vi.fn(),
  operationId = null,
  onCancelProvision = vi.fn(),
  initialPending = null
}: {
  session?: AgentSessionEntity
  registry: UiPluginRegistry
  onSelectEnvironment?: (environmentId: string | null) => void
  operationId?: string | null
  onCancelProvision?: () => void
  initialPending?: PendingEnvironmentProvision | null
}) {
  const [pending, setPending] = useState<PendingEnvironmentProvision | null>(initialPending)
  return (
    <WorkspaceEnvironmentComposerBar
      session={session}
      pendingProvision={pending}
      onPendingProvisionChange={setPending}
      onSelectEnvironment={onSelectEnvironment}
      operationId={operationId}
      progress={null}
      onCancelProvision={onCancelProvision}
      registry={registry}
    />
  )
}

describe('WorkspaceEnvironmentComposerBar', () => {
  let request: ReturnType<typeof vi.spyOn>
  let environments: AgentWorkspaceEnvironmentEntity[]

  beforeEach(() => {
    vi.restoreAllMocks()
    environments = []
    request = vi.spyOn(ipcApi, 'request').mockImplementation(async (route: string) => {
      if (route === 'agent.workspace.environment.list_provisioners') {
        return [{ pluginId: 'vcs', provisionerId: 'worktree', labelKey: 'New copy' }]
      }
      if (route === 'agent.workspace.environment.list_by_workspace') {
        return { workspacePath: '/Users/jd/project', environments }
      }
      throw new Error(`unexpected route ${route}`)
    })
  })

  // Catches eager provisioning on dropdown click or broken controlled options slot wiring.
  it('switches into provisioner mode without creating immediately and passes controlled options props', async () => {
    const registry = new UiPluginRegistry()
    registry.registerPlugin(
      defineUiPlugin({
        id: 'vcs',
        setup(ctx) {
          ctx.slots.register(agentWorkspaceProvisionerOptionsSlot, {
            id: 'options',
            provisionerId: 'worktree',
            component: ({ parentPath, value, onChange }) => (
              <button type="button" onClick={() => onChange({ baseRef: 'origin/main', from: parentPath })}>
                Base: {(value as { baseRef?: string } | null)?.baseRef ?? 'HEAD'}
              </button>
            )
          })
        }
      })
    )

    render(<Harness registry={registry} />)

    await userEvent.click(await screen.findByRole('checkbox', { name: 'New copy' }))

    expect(request).not.toHaveBeenCalledWith('agent.workspace.environment.create_session', expect.anything())
    const optionsButton = await screen.findByRole('button', { name: 'Base: HEAD' })
    await userEvent.click(optionsButton)
    expect(screen.getByRole('button', { name: 'Base: origin/main' })).toBeInTheDocument()

    await userEvent.click(screen.getByRole('checkbox', { name: 'New copy' }))
    expect(screen.queryByRole('button', { name: 'Base: origin/main' })).not.toBeInTheDocument()
  })

  // Catches broken existing-environment selection or returning to the working copy.
  it('lists existing unreleased environments and switches between an environment and the working copy', async () => {
    environments = [existingEnvironment]
    const onSelectEnvironment = vi.fn()
    render(<Harness registry={new UiPluginRegistry()} onSelectEnvironment={onSelectEnvironment} />)

    await userEvent.click(await screen.findByTestId('derived-workspace-mode-trigger'))
    await userEvent.click(await screen.findByRole('button', { name: /project \(feat\/demo\)/ }))

    expect(onSelectEnvironment).toHaveBeenCalledWith('env-1')

    const isolatedSession: AgentSessionEntity = {
      ...baseSession,
      environmentId: existingEnvironment.id,
      environment: existingEnvironment
    }
    const onClear = vi.fn()
    render(<Harness session={isolatedSession} registry={new UiPluginRegistry()} onSelectEnvironment={onClear} />)
    const triggers = await screen.findAllByTestId('derived-workspace-mode-trigger')
    await userEvent.click(triggers[1])
    const currentCopyButtons = await screen.findAllByRole('button', {
      name: i18n.t('agent.session.derived_workspace.current_copy')
    })
    await userEvent.click(currentCopyButtons[currentCopyButtons.length - 1])

    expect(onClear).toHaveBeenCalledWith(null)
  })

  // Catches Checkbox unchecking on an isolated session failing to clear the active environment.
  it('clears an isolated environment when unchecking the single-provisioner checkbox', async () => {
    const isolatedSession: AgentSessionEntity = {
      ...baseSession,
      environmentId: existingEnvironment.id,
      environment: existingEnvironment
    }
    const onSelectEnvironment = vi.fn()
    render(
      <Harness session={isolatedSession} registry={new UiPluginRegistry()} onSelectEnvironment={onSelectEnvironment} />
    )

    const checkbox = await screen.findByRole('checkbox', { name: 'New copy' })
    expect(checkbox).toBeChecked()
    await userEvent.click(checkbox)
    expect(onSelectEnvironment).toHaveBeenCalledWith(null)
  })

  // Catches leadingControl disappearing when the session uses the system workspace.
  it('renders leadingControl without provisioner or branch controls when using system workspace', async () => {
    const systemSession: AgentSessionEntity = {
      ...baseSession,
      workspaceId: 'sys-ws',
      workspace: {
        ...baseSession.workspace,
        id: 'sys-ws',
        type: 'system'
      }
    }
    const registry = new UiPluginRegistry()
    registry.registerPlugin(
      defineUiPlugin({
        id: 'vcs',
        setup(ctx) {
          ctx.slots.register(agentWorkspaceInlineStatusSlot, {
            id: 'status',
            component: () => <span data-testid="inline-status">branch</span>
          })
        }
      })
    )
    render(
      <WorkspaceEnvironmentComposerBar
        session={systemSession}
        leadingControl={<button type="button">Choose folder</button>}
        pendingProvision={null}
        onPendingProvisionChange={vi.fn()}
        onSelectEnvironment={vi.fn()}
        operationId={null}
        progress={null}
        onCancelProvision={vi.fn()}
        registry={registry}
      />
    )

    expect(screen.getByRole('button', { name: 'Choose folder' })).toBeInTheDocument()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(screen.queryByTestId('inline-status')).not.toBeInTheDocument()
  })

  // Catches inline status slot receiving parent path instead of environment path when isolated.
  it('passes the active environment path and isIsolated flag to inline status slot', async () => {
    const registry = new UiPluginRegistry()
    registry.registerPlugin(
      defineUiPlugin({
        id: 'vcs',
        setup(ctx) {
          ctx.slots.register(agentWorkspaceInlineStatusSlot, {
            id: 'status',
            component: ({ workspacePath, isIsolated }) => (
              <span data-testid="inline-status">
                {workspacePath}:{String(isIsolated)}
              </span>
            )
          })
        }
      })
    )

    const isolatedSession: AgentSessionEntity = {
      ...baseSession,
      environmentId: existingEnvironment.id,
      environment: existingEnvironment
    }
    render(<Harness session={isolatedSession} registry={registry} />)

    await waitFor(() =>
      expect(screen.getByTestId('inline-status')).toHaveTextContent('/tmp/worktrees/project-feat-demo:true')
    )
  })

  // Catches cancel button failing to invoke cancellation during in-flight provisioning.
  it('shows progress and calls onCancelProvision when cancelling an active provision', async () => {
    const onCancelProvision = vi.fn()
    render(
      <Harness
        registry={new UiPluginRegistry()}
        operationId="op-1"
        onCancelProvision={onCancelProvision}
        initialPending={{ pluginId: 'vcs', provisionerId: 'worktree', labelKey: 'New copy', options: {} }}
      />
    )

    const cancelButton = await screen.findByRole('button', {
      name: i18n.t('agent.session.derived_workspace.cancel')
    })
    await userEvent.click(cancelButton)
    expect(onCancelProvision).toHaveBeenCalledOnce()
  })

  it('returns null from getUserWorkspaceId when session workspace is missing', () => {
    expect(getUserWorkspaceId({ workspaceId: 'ws-1', workspace: undefined })).toBeNull()
  })
})
