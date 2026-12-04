import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { defineUiPlugin, UiPluginRegistry } from '@cherrystudio/plugin-sdk/ui'
import { agentWorkspaceInlineStatusSlot, agentWorkspaceProvisionerOptionsSlot } from '@cherrystudio/plugin-sdk/ui/agent'
import { ipcApi } from '@renderer/ipc'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'

import {
  DerivedWorkspaceComposerBar,
  getParentWorkspaceId,
  type PendingDerivedProvision
} from '../DerivedWorkspaceAction'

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

const derivedWorkspace: AgentWorkspaceEntity = {
  id: 'derived-ws-1',
  name: 'project (feat/demo)',
  path: '/tmp/worktrees/project-feat-demo',
  type: 'derived',
  derived: {
    parentId: 'ws-1',
    origin: 'vcs:worktree',
    releasedAt: null
  },
  orderKey: 'b',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

function Harness({
  session = baseSession,
  registry,
  onSelectWorkspace = vi.fn(),
  operationId = null,
  onCancelProvision = vi.fn(),
  initialPending = null
}: {
  session?: AgentSessionEntity
  registry: UiPluginRegistry
  onSelectWorkspace?: (workspaceId: string) => void
  operationId?: string | null
  onCancelProvision?: () => void
  initialPending?: PendingDerivedProvision | null
}) {
  const [pending, setPending] = useState<PendingDerivedProvision | null>(initialPending)
  return (
    <DerivedWorkspaceComposerBar
      session={session}
      pendingProvision={pending}
      onPendingProvisionChange={setPending}
      onSelectWorkspace={onSelectWorkspace}
      operationId={operationId}
      progress={null}
      onCancelProvision={onCancelProvision}
      registry={registry}
    />
  )
}

describe('DerivedWorkspaceComposerBar', () => {
  let request: ReturnType<typeof vi.spyOn>
  let existingWorkspaces: AgentWorkspaceEntity[]

  beforeEach(() => {
    vi.restoreAllMocks()
    existingWorkspaces = []
    request = vi.spyOn(ipcApi, 'request').mockImplementation(async (route: string) => {
      if (route === 'agent.workspace.derived.list_provisioners') {
        return [{ pluginId: 'vcs', provisionerId: 'worktree', labelKey: 'New copy' }]
      }
      if (route === 'agent.workspace.derived.list_by_parent') {
        return { parentPath: '/Users/jd/project', workspaces: existingWorkspaces }
      }
      throw new Error(`unexpected route ${route}`)
    })
  })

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

    await userEvent.click(await screen.findByTestId('derived-workspace-mode-trigger'))
    await userEvent.click(await screen.findByRole('button', { name: 'New copy' }))

    expect(request).not.toHaveBeenCalledWith('agent.workspace.derived.create_session', expect.anything())
    const optionsButton = await screen.findByRole('button', { name: 'Base: HEAD' })
    await userEvent.click(optionsButton)
    expect(screen.getByRole('button', { name: 'Base: origin/main' })).toBeInTheDocument()
  })

  it('lists existing unreleased derived workspaces and selects one on click', async () => {
    existingWorkspaces = [derivedWorkspace]
    const onSelectWorkspace = vi.fn()
    render(<Harness registry={new UiPluginRegistry()} onSelectWorkspace={onSelectWorkspace} />)

    await userEvent.click(await screen.findByTestId('derived-workspace-mode-trigger'))
    await userEvent.click(await screen.findByRole('button', { name: /project \(feat\/demo\)/i }))

    expect(onSelectWorkspace).toHaveBeenCalledWith('derived-ws-1')
  })

  it('switches back to the parent working copy from an existing derived session', async () => {
    existingWorkspaces = [derivedWorkspace]
    const onSelectWorkspace = vi.fn()
    const derivedSession: AgentSessionEntity = {
      ...baseSession,
      workspaceId: derivedWorkspace.id,
      workspace: derivedWorkspace
    }

    render(<Harness session={derivedSession} registry={new UiPluginRegistry()} onSelectWorkspace={onSelectWorkspace} />)

    const trigger = await screen.findByTestId('derived-workspace-mode-trigger')
    expect(trigger).toHaveTextContent('project (feat/demo)')
    await userEvent.click(trigger)
    await userEvent.click(await screen.findByRole('button', { name: /Current working copy|当前工作副本/i }))

    expect(onSelectWorkspace).toHaveBeenCalledWith('ws-1')
  })

  it('renders inline status slot when not staging a provisioner', async () => {
    const registry = new UiPluginRegistry()
    registry.registerPlugin(
      defineUiPlugin({
        id: 'vcs',
        setup(ctx) {
          ctx.slots.register(agentWorkspaceInlineStatusSlot, {
            id: 'status',
            component: ({ workspacePath, workspaceType }) => (
              <span>
                status:{workspaceType}:{workspacePath}
              </span>
            )
          })
        }
      })
    )

    render(<Harness registry={registry} />)

    expect(await screen.findByText('status:user:/Users/jd/project')).toBeInTheDocument()
  })

  it('shows progress with cancel action while provisioning is in flight', async () => {
    const onCancelProvision = vi.fn()
    render(
      <Harness
        registry={new UiPluginRegistry()}
        operationId="op-1"
        onCancelProvision={onCancelProvision}
        initialPending={{ pluginId: 'vcs', provisionerId: 'worktree', labelKey: 'New copy', options: {} }}
      />
    )

    await userEvent.click(
      await screen.findByRole('button', { name: /Cancel creating the isolated copy|取消创建隔离副本/i })
    )
    expect(onCancelProvision).toHaveBeenCalledTimes(1)
  })

  it('renders nothing when no provisioner, existing derived workspace, or inline status applies', async () => {
    request.mockImplementation(async (route: string) => {
      if (route === 'agent.workspace.derived.list_provisioners') return []
      if (route === 'agent.workspace.derived.list_by_parent') {
        return { parentPath: '/Users/jd/project', workspaces: [] }
      }
      throw new Error(`unexpected route ${route}`)
    })
    const { container } = render(<Harness registry={new UiPluginRegistry()} />)

    await waitFor(() => expect(request).toHaveBeenCalled())
    expect(container).toBeEmptyDOMElement()
  })

  it('returns null from getParentWorkspaceId when session workspace is missing', () => {
    expect(getParentWorkspaceId({ workspaceId: 'ws-1', workspace: undefined })).toBeNull()
  })
})
