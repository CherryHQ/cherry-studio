import { afterEach, expect, it, vi } from 'vitest'

import { PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type { PluginApi, WorkspaceEnvironmentProgress } from '@cherrystudio/plugin-sdk/api'
import { defineUiPlugin } from '@cherrystudio/plugin-sdk/ui'
import { ipcApi } from '@renderer/ipc'

import { pluginApiService } from '../PluginApiService'
import { UiPluginRegistry } from '../uiPluginRegistry'

afterEach(() => vi.restoreAllMocks())

it('routes trusted setup session creation and turn submission through controlled plugin.host.call with pluginId', async () => {
  const session = {
    id: 'session-a',
    agentId: 'assistant',
    name: 'Review',
    workspaceId: 'repo',
    workspacePath: '/repo',
    environmentId: null,
    environmentName: null,
    updatedAt: 'now'
  }
  const request = vi.spyOn(ipcApi, 'request').mockImplementation(async (channel, input) => {
    if (channel === 'plugin.host.call') {
      const payload = input as { path: string[] }
      if (payload.path.join('.') === 'agent.sessions.create') return { ok: true, data: session }
      if (payload.path.join('.') === 'agent.turns.submit') return { ok: true, data: false }
    }
    throw new Error(`Unexpected IPC route: ${channel}`)
  })

  let result!: Promise<boolean>
  const registry = new UiPluginRegistry()
  const registration = registry.registerPlugin(
    defineUiPlugin({
      id: 'fixture.review',
      setup({ api }) {
        result = api.agent.sessions
          .create({ agentId: 'assistant', name: 'Review', workspaceId: 'repo' })
          .then((created) => api.agent.turns.submit(created.id, 'Review'))
      }
    }),
    { enabled: false }
  )
  try {
    await registry.sync({ id: 'fixture.review', installState: 'installed-enabled', generation: 3 })
    expect(await result).toBe(false)
    expect(request).toHaveBeenNthCalledWith(
      1,
      'plugin.host.call',
      expect.objectContaining({
        caller: { kind: 'plugin', pluginId: 'fixture.review', generation: 3 },
        path: ['agent', 'sessions', 'create'],
        input: { agentId: 'assistant', name: 'Review', workspaceId: 'repo' },
        callId: expect.any(String)
      })
    )
    expect(request).toHaveBeenNthCalledWith(
      2,
      'plugin.host.call',
      expect.objectContaining({
        caller: { kind: 'plugin', pluginId: 'fixture.review', generation: 3 },
        path: ['agent', 'turns', 'submit'],
        input: { sessionId: 'session-a', text: 'Review' },
        callId: expect.any(String)
      })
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
    await expect(pick()).rejects.toMatchObject({ code: PluginErrorCode.UNAVAILABLE })
    expect(await api.files.pickDirectory()).toBe('/repo')
    expect(request).toHaveBeenCalledTimes(1)
  } finally {
    second.dispose()
  }
})

it('cancels only its own pending host call, scopes progress by callId, and isolates observer exceptions', async () => {
  const pending = Promise.withResolvers<{ ok: false; error: { code: string; message: string } }>()
  let progressHandler: ((event: { callId: string; progress: WorkspaceEnvironmentProgress }) => void) | undefined
  const off = vi.fn()
  vi.spyOn(ipcApi, 'on').mockImplementation((event, handler) => {
    if (event === 'plugin.host.progress') {
      progressHandler = handler as typeof progressHandler
    }
    return off
  })
  const request = vi.spyOn(ipcApi, 'request').mockImplementation(async (channel) => {
    if (channel === 'plugin.host.call') return pending.promise
    if (channel === 'plugin.host.cancel') return { cancelled: true }
    throw new Error(channel)
  })

  const observed: string[] = []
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
          {
            signal: controller.signal,
            onProgress(progress) {
              observed.push(progress.stageKey)
              if (progress.stageKey === 'boom') throw new Error('observer boom')
            }
          }
        )
      }
    })
  )

  const payload = request.mock.calls[0][1] as { callId: string }
  progressHandler?.({ callId: 'unrelated-call', progress: { stageKey: 'foreign' } })
  progressHandler?.({ callId: payload.callId, progress: { stageKey: 'boom' } })
  progressHandler?.({ callId: payload.callId, progress: { stageKey: 'second' } })

  registration.dispose()
  controller.abort()
  progressHandler?.({ callId: payload.callId, progress: { stageKey: 'late' } })

  expect(off).toHaveBeenCalledTimes(1)
  expect(request).toHaveBeenCalledTimes(2)
  expect(request).toHaveBeenCalledWith('plugin.host.cancel', { callId: payload.callId })
  expect(observed).toEqual(['boom', 'second'])

  pending.resolve({ ok: false, error: { code: PluginErrorCode.CANCELLED, message: 'cancelled' } })
  await expect(result).rejects.toMatchObject({ code: PluginErrorCode.CANCELLED })
  expect(off).toHaveBeenCalledTimes(1)
})

it('keeps session interactions in the renderer domain and revokes captured window methods', async () => {
  const open = vi.fn()
  const requestDeletion = vi.fn().mockResolvedValue(false)
  const detach = pluginApiService.attach({ sessions: { open, requestDeletion } })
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
    await expect(sessions.requestDeletion('s')).rejects.toMatchObject({ code: PluginErrorCode.UNAVAILABLE })
    expect(requestDeletion).toHaveBeenCalledTimes(1)
  } finally {
    registration.dispose()
    detach()
  }
})

it('detaches progress on completion so later disposal does not emit cancel', async () => {
  const off = vi.fn()
  vi.spyOn(ipcApi, 'on').mockReturnValue(off)
  const session = {
    id: 's',
    agentId: 'a',
    name: 'Review',
    workspaceId: 'repo',
    workspacePath: '/repo',
    environmentId: null,
    environmentName: null,
    updatedAt: 'now'
  }
  const request = vi.spyOn(ipcApi, 'request').mockResolvedValue({ ok: true, data: session })
  const controller = new AbortController()
  const created = await pluginApiService.host(controller.signal).agent.sessions.create(
    {
      agentId: 'a',
      name: 'Review',
      workspaceId: 'repo',
      provisioner: { pluginId: 'fixture.provider', provisionerId: 'checkout', options: {} }
    },
    { onProgress: vi.fn() }
  )
  expect(created).toEqual(session)
  expect(off).toHaveBeenCalledOnce()
  controller.abort()
  expect(request).toHaveBeenCalledOnce()
})

it('renews the scoped API when Main restarts a still-enabled plugin', async () => {
  const registry = new UiPluginRegistry()
  const id = 'fixture.restart'
  const registration = registry.registerPlugin(defineUiPlugin({ id, setup() {} }), { enabled: false })
  const request = vi.spyOn(ipcApi, 'request').mockResolvedValue({ ok: true, data: [] })
  const summary = { id, installState: 'installed-enabled', generation: 3, revision: 10 }
  try {
    await registry.sync(summary)
    const first = registry.getApi(id)!
    await registry.sync({ ...summary, revision: 11 })
    expect(registry.getApi(id)).toBe(first)
    await registry.sync({ ...summary, generation: 5, revision: 12 })
    await expect(first.agent.list()).rejects.toMatchObject({ code: PluginErrorCode.UNAVAILABLE })
    await registry.getApi(id)!.agent.list()
    expect(request).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledWith(
      'plugin.host.call',
      expect.objectContaining({
        caller: { kind: 'plugin', pluginId: id, generation: 5 }
      })
    )
  } finally {
    registration.dispose()
  }
})
