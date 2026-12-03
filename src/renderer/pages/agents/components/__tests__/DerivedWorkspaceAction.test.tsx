import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { defineUiPlugin, UiPluginRegistry } from '@cherrystudio/plugin-sdk/ui'
import { agentWorkspaceProvisionerOptionsSlot } from '@cherrystudio/plugin-sdk/ui/agent'
import { ipcApi } from '@renderer/ipc'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'

import { DerivedWorkspaceAction } from '../DerivedWorkspaceAction'

const session: AgentSessionEntity = {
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

const created = { ...session, id: 'derived-session', workspaceId: 'derived-ws' }

describe('DerivedWorkspaceAction', () => {
  let request: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.restoreAllMocks()
    vi.spyOn(ipcApi, 'on').mockImplementation(() => () => {})
    request = vi.spyOn(ipcApi, 'request').mockImplementation(async (route: string) => {
      if (route === 'agent.workspace.derived.list_provisioners') {
        return [{ pluginId: 'vcs', provisionerId: 'worktree', labelKey: 'Isolated copy' }]
      }
      if (route === 'agent.workspace.derived.create_session') return created
      throw new Error(`unexpected route ${route}`)
    })
  })

  it('creates the derived session directly when the provisioner has no options form', async () => {
    const onCreated = vi.fn()
    render(<DerivedWorkspaceAction session={session} onCreated={onCreated} registry={new UiPluginRegistry()} />)

    await userEvent.click(await screen.findByRole('button', { name: 'Isolated copy' }))

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(created))
    expect(request).toHaveBeenCalledWith(
      'agent.workspace.derived.create_session',
      expect.objectContaining({
        agentId: 'agent-1',
        parentWorkspaceId: 'ws-1',
        pluginId: 'vcs',
        provisionerId: 'worktree',
        options: {}
      })
    )
  })

  it('collects options from the plugin form before provisioning', async () => {
    const registry = new UiPluginRegistry()
    registry.registerPlugin(
      defineUiPlugin({
        id: 'vcs',
        setup(ctx) {
          ctx.slots.register(agentWorkspaceProvisionerOptionsSlot, {
            id: 'worktree-options',
            provisionerId: 'worktree',
            component: ({ parentPath, onSubmit }) => (
              <button type="button" onClick={() => onSubmit({ branch: 'feature', from: parentPath })}>
                Create branch
              </button>
            )
          })
        }
      })
    )
    const onCreated = vi.fn()
    render(<DerivedWorkspaceAction session={session} onCreated={onCreated} registry={registry} />)

    await userEvent.click(await screen.findByRole('button', { name: 'Isolated copy' }))
    expect(request).not.toHaveBeenCalledWith('agent.workspace.derived.create_session', expect.anything())
    await userEvent.click(screen.getByRole('button', { name: 'Create branch' }))

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(created))
    expect(request).toHaveBeenCalledWith(
      'agent.workspace.derived.create_session',
      expect.objectContaining({ options: { branch: 'feature', from: '/Users/jd/project' } })
    )
  })

  it('offers nothing when no plugin can derive a workspace here', async () => {
    request.mockImplementation(async () => [])
    const { container } = render(
      <DerivedWorkspaceAction session={session} onCreated={vi.fn()} registry={new UiPluginRegistry()} />
    )

    await waitFor(() => expect(request).toHaveBeenCalled())
    expect(container).toBeEmptyDOMElement()
  })
})
