import { afterEach, expect, it, vi } from 'vitest'

import type { PluginApi } from '@cherrystudio/plugin-sdk/api'
import { defineUiPlugin } from '@cherrystudio/plugin-sdk/ui'
import { dataApiService } from '@data/DataApiService'
import { ipcApi } from '@renderer/ipc'

import { pluginApiService } from '../PluginApiService'
import { UiPluginRegistry } from '../uiPluginRegistry'

afterEach(() => vi.restoreAllMocks())

it('creates a session and submits a turn from trusted setup without a mounted page', async () => {
  const post = vi.spyOn(dataApiService, 'post').mockResolvedValue({
    id: 'session-a',
    agentId: 'assistant',
    name: 'Review',
    workspace: { path: '/repo' }
  })
  const request = vi.spyOn(ipcApi, 'request').mockResolvedValue({ mode: 'blocked' })
  let result!: Promise<boolean>
  const registry = new UiPluginRegistry()
  const registration = registry.registerPlugin(
    defineUiPlugin({
      id: 'fixture.review',
      setup({ api }) {
        result = api.agent.sessions
          .create({ agentId: 'assistant', name: 'Review', workspaceId: 'repo' })
          .then((session) => api.agent.turns.submit(session.id, 'Review'))
      }
    })
  )
  try {
    expect(await result).toBe(false)
    expect(post).toHaveBeenCalledWith('/agent-sessions', {
      body: {
        agentId: 'assistant',
        name: 'Review',
        workspace: { type: 'user', workspaceId: 'repo' }
      }
    })
    expect(request).toHaveBeenCalledWith(
      'ai.stream.open',
      expect.objectContaining({ topicId: 'agent-session:session-a' })
    )
  } finally {
    registration.dispose()
  }
})

it('revokes captured commands on disposal even when the same plugin is registered again', async () => {
  const registry = new UiPluginRegistry()
  const request = vi.spyOn(ipcApi, 'request').mockResolvedValue('/repo')
  let api!: PluginApi
  const plugin = defineUiPlugin({
    id: 'fixture.files',
    setup(ctx) {
      api = ctx.api
    }
  })
  const first = registry.registerPlugin(plugin)
  const pick = api.files.pickDirectory
  first.dispose()
  const second = registry.registerPlugin(plugin)
  try {
    await expect(pick()).rejects.toThrow()
    expect(await api.files.pickDirectory()).toBe('/repo')
    expect(request).toHaveBeenCalledTimes(1)
  } finally {
    second.dispose()
  }
})

it('cancels only its own provision and detaches progress immediately on disable', async () => {
  const pending = Promise.withResolvers<never>()
  const request = vi.spyOn(ipcApi, 'request').mockImplementation(async (channel) => {
    if (channel === 'agent.workspace.environment.create_session') return pending.promise
    if (channel === 'agent.workspace.environment.cancel') return undefined
    throw new Error(channel)
  })
  const off = vi.fn()
  vi.spyOn(ipcApi, 'on').mockReturnValue(off)
  const controller = new AbortController()
  let result!: Promise<unknown>
  const registration = new UiPluginRegistry().registerPlugin(
    defineUiPlugin({
      id: 'fixture.environment',
      setup({ api }) {
        result = api.agent.sessions.create(
          {
            agentId: 'assistant',
            name: 'Review',
            workspaceId: 'repo',
            provisioner: { pluginId: 'fixture.provider', provisionerId: 'checkout', options: {} }
          },
          { signal: controller.signal }
        )
      }
    })
  )
  const operation = request.mock.calls[0][1]
  if (!operation || typeof operation !== 'object' || !('operationId' in operation)) {
    throw new Error('Missing provisioning operation')
  }
  registration.dispose()
  controller.abort()
  expect(off).toHaveBeenCalledTimes(1)
  expect(request).toHaveBeenCalledTimes(2)
  expect(request).toHaveBeenCalledWith('agent.workspace.environment.cancel', {
    operationId: operation.operationId
  })
  pending.reject(new Error('cancelled'))
  await expect(result).rejects.toThrow('cancelled')
  expect(off).toHaveBeenCalledTimes(1)
})

it('keeps session interactions in the renderer domain and revokes captured window methods', async () => {
  const open = vi.fn()
  const requestDeletion = vi.fn().mockResolvedValue(false)
  const detach = pluginApiService.attach({ open, requestDeletion, invalidate: vi.fn() })
  let api!: PluginApi
  const registration = new UiPluginRegistry().registerPlugin(
    defineUiPlugin({
      id: 'fixture.interactions',
      setup(ctx) {
        api = ctx.api
      }
    })
  )
  try {
    expect(api).not.toHaveProperty('ui')
    const sessions = api.agent.sessions
    sessions.open('s')
    expect(open).toHaveBeenCalledWith('s')
    expect(await sessions.requestDeletion('s')).toBe(false)
    registration.dispose()
    expect(() => sessions.open('s')).toThrow()
    await expect(sessions.requestDeletion('s')).rejects.toMatchObject({ code: 'UNAVAILABLE' })
    expect(requestDeletion).toHaveBeenCalledTimes(1)
  } finally {
    registration.dispose()
    detach()
  }
})

it('detaches progress before cache refresh so disposal cannot cancel a completed operation', async () => {
  const off = vi.fn()
  vi.spyOn(ipcApi, 'on').mockReturnValue(off)
  const request = vi
    .spyOn(ipcApi, 'request')
    .mockResolvedValue({ id: 's', agentId: 'a', name: 'Review', workspace: { path: '/repo' } })
  const refresh = Promise.withResolvers<void>()
  const invalidate = vi.fn(() => refresh.promise)
  const detach = pluginApiService.attach({ open: vi.fn(), requestDeletion: vi.fn(), invalidate })
  const controller = new AbortController()
  try {
    const pending = pluginApiService.host(controller.signal).agent.sessions.create({
      agentId: 'a',
      name: 'Review',
      workspaceId: 'repo',
      provisioner: { pluginId: 'fixture.provider', provisionerId: 'checkout', options: {} }
    })
    await vi.waitFor(() => expect(invalidate).toHaveBeenCalledOnce())
    expect(off).toHaveBeenCalledOnce()
    controller.abort()
    refresh.resolve()
    await expect(pending).resolves.toMatchObject({ id: 's' })
    expect(request).toHaveBeenCalledOnce()
  } finally {
    refresh.resolve()
    detach()
  }
})
