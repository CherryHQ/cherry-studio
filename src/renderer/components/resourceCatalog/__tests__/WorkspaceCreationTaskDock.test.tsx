import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { WorkspaceCreationTaskService } from '@renderer/services/WorkspaceCreationTaskService'
import type { AgentWorkspaceEntity } from '@shared/data/api/schemas/agentWorkspaces'

import { WorkspaceCreationTaskDock } from '../WorkspaceCreationTaskDock'

const request = vi.hoisted(() => vi.fn())
vi.mock('@renderer/ipc', () => ({ ipcApi: { request, on: () => () => {} } }))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('looks up artwork only for the registered workspace when a visible task completes in automatic mode', async () => {
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(private readonly notify: (entries: unknown[]) => void) {}
      observe(target: Element) {
        this.notify([{ target, isIntersecting: true }])
      }
      unobserve() {}
      disconnect() {}
    }
  )
  const thumbnail = 'data:image/webp;base64,AQ=='
  request.mockResolvedValue([{ workspaceId: 'ws-saved', revision: 1, status: 'found', thumbnail }])
  const registration = Promise.withResolvers<AgentWorkspaceEntity>()
  const registerWorkspace = vi.fn(() => registration.promise)
  const service = new WorkspaceCreationTaskService({
    registerWorkspace,
    invalidateCache: async () => {},
    autoDismissMs: 0
  })
  service.startTask({
    sourceKey: 'builtin.github:repos',
    name: 'demo',
    trimmedName: '',
    isNameManuallyEdited: false,
    icon: null,
    isIconManuallyEdited: false,
    prepare: async () => ({ path: '/tmp/demo', suggestedIcon: 'lucide:rocket' })
  })
  const card = render(<WorkspaceCreationTaskDock taskService={service} />)
  await waitFor(() => expect(registerWorkspace).toHaveBeenCalled())
  expect(request).not.toHaveBeenCalled()
  await act(async () =>
    registration.resolve({
      id: 'ws-saved',
      name: 'demo',
      path: '/tmp/demo',
      type: 'user',
      icon: null,
      orderKey: 'a',
      createdAt: '2026-12-18T00:00:00.000Z',
      updatedAt: '2026-12-18T00:00:00.000Z'
    })
  )
  expect(await card.findByAltText('')).toHaveAttribute('src', thumbnail)
  expect(request).toHaveBeenCalledWith('ai.agent.workspace.icon.query', {
    items: [expect.objectContaining({ workspaceId: 'ws-saved' })]
  })
})
