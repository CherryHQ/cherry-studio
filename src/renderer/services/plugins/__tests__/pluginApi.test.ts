import { afterEach, expect, it, vi } from 'vitest'

import { PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type {
  AgentSummary,
  HostApiTransport,
  HostOperation,
  PluginApi,
  WorkspaceEnvironmentProgress
} from '@cherrystudio/plugin-sdk/api'
import { defineUiPlugin } from '@cherrystudio/plugin-sdk/ui'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import * as websiteService from '@renderer/services/website'

import { createIpcHostApiTransport } from '../hostApiTransport'
import { createHostPluginApi, resetExternalUrlCooldownsForTest } from '../rendererPluginApi'
import { UiPluginRegistry } from '../uiPluginRegistry'

function setUserActivation(isActive: boolean): () => void {
  const original = Object.getOwnPropertyDescriptor(navigator, 'userActivation')
  Object.defineProperty(navigator, 'userActivation', { configurable: true, value: { isActive } })
  return () => {
    if (original) Object.defineProperty(navigator, 'userActivation', original)
    else Reflect.deleteProperty(navigator, 'userActivation')
  }
}

afterEach(() => {
  resetExternalUrlCooldownsForTest()
  vi.restoreAllMocks()
})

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
  let api!: PluginApi
  const registration = new UiPluginRegistry(undefined, {
    agent: { sessions: { open, requestDeletion } }
  }).registerPlugin(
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
    expect(() => sessions.open('')).toThrowError(expect.objectContaining({ code: PluginErrorCode.INVALID_ARGUMENT }))
    expect(open).toHaveBeenCalledTimes(1)
    expect(await sessions.requestDeletion('s')).toBe(false)
    registration.dispose()
    expect(() => sessions.open('s')).toThrow()
    await expect(sessions.requestDeletion('s')).rejects.toMatchObject({ code: PluginErrorCode.UNAVAILABLE })
    expect(requestDeletion).toHaveBeenCalledTimes(1)
  } finally {
    registration.dispose()
  }
})

it('routes default sessions.open through navigation IPC and rejects default requestDeletion', async () => {
  const request = vi.spyOn(ipcApi, 'request').mockResolvedValue(undefined)
  let api!: PluginApi
  const registration = new UiPluginRegistry().registerPlugin(
    defineUiPlugin({
      id: 'fixture.default-sessions',
      setup(ctx) {
        api = ctx.api
      }
    })
  )

  try {
    api.agent.sessions.open('session-42')
    expect(request).toHaveBeenCalledWith('navigation.focus_or_open_conversation', {
      target: { conversationType: 'agent', conversationId: 'session-42' },
      title: ''
    })
    expect(() => api.agent.sessions.open('   ')).toThrowError(
      expect.objectContaining({ code: PluginErrorCode.INVALID_ARGUMENT })
    )
    await expect(api.agent.sessions.requestDeletion('')).rejects.toMatchObject({
      code: PluginErrorCode.INVALID_ARGUMENT
    })
    await expect(api.agent.sessions.requestDeletion('session-42')).rejects.toMatchObject({
      code: PluginErrorCode.UNAVAILABLE
    })
  } finally {
    registration.dispose()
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
  const created = await createHostPluginApi(controller.signal).agent.sessions.create(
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

it('renews scoped APIs across two open windows after clear_data broadcasts a new revision and generation', async () => {
  const windowA = new UiPluginRegistry()
  const windowB = new UiPluginRegistry()
  const id = 'fixture.multiwindow'
  const plugin = defineUiPlugin({ id, setup() {} })
  const regA = windowA.registerPlugin(plugin, { enabled: false })
  const regB = windowB.registerPlugin(plugin, { enabled: false })
  const request = vi.spyOn(ipcApi, 'request').mockResolvedValue({ ok: true, data: [] })
  const initial = { id, installState: 'installed-enabled', generation: 1, revision: 1 }
  const afterClear = { id, installState: 'installed-enabled', generation: 3, revision: 2 }

  try {
    await Promise.all([windowA.sync(initial, true), windowB.sync(initial, true)])
    const oldApiA = windowA.getApi(id)!
    const oldApiB = windowB.getApi(id)!

    await Promise.all([windowA.sync(afterClear), windowB.sync(afterClear)])
    const newApiA = windowA.getApi(id)!
    const newApiB = windowB.getApi(id)!

    expect(newApiA).not.toBe(oldApiA)
    expect(newApiB).not.toBe(oldApiB)
    await expect(oldApiA.agent.list()).rejects.toMatchObject({ code: PluginErrorCode.UNAVAILABLE })
    await expect(oldApiB.agent.list()).rejects.toMatchObject({ code: PluginErrorCode.UNAVAILABLE })
    expect(request).not.toHaveBeenCalled()

    await newApiA.agent.list()
    await newApiB.workspace.list()
    expect(request).toHaveBeenNthCalledWith(
      1,
      'plugin.host.call',
      expect.objectContaining({
        caller: { kind: 'plugin', pluginId: id, generation: 3 },
        path: ['agent', 'list']
      })
    )
    expect(request).toHaveBeenNthCalledWith(
      2,
      'plugin.host.call',
      expect.objectContaining({
        caller: { kind: 'plugin', pluginId: id, generation: 3 },
        path: ['workspace', 'list']
      })
    )
  } finally {
    regA.dispose()
    regB.dispose()
  }
})

it('binds createIpcHostApiTransport to HostApiContract and rejects fake contracts at compile time', async () => {
  type FakeHostContract = {
    readonly agent: {
      readonly list: HostOperation<void, string>
    }
  }
  const transport = createIpcHostApiTransport({ kind: 'host' })

  // @ts-expect-error Production IPC transport is fixed to HostApiContract and accepts no contract type parameter.
  void createIpcHostApiTransport<FakeHostContract>({ kind: 'host' })
  // @ts-expect-error Production IPC transport cannot be typed as a fake contract with a mismatched return type.
  const fakeTransport: HostApiTransport<FakeHostContract> = createIpcHostApiTransport({ kind: 'host' })
  void fakeTransport

  const sample: readonly AgentSummary[] = [{ id: 'a1', name: 'Assistant', model: null }]
  vi.spyOn(ipcApi, 'request').mockResolvedValue({ ok: true, data: sample })
  const agents: readonly AgentSummary[] = await transport.call(['agent', 'list'], undefined)
  expect(agents).toEqual(sample)
})

it('validates window.notify and window.openExternalUrl inputs and revokes them on disposal', async () => {
  const infoSpy = vi.spyOn(toast, 'info').mockImplementation(() => '')
  const warnSpy = vi.spyOn(toast, 'warning').mockImplementation(() => '')
  const successSpy = vi.spyOn(toast, 'success').mockImplementation(() => '')
  const errorSpy = vi.spyOn(toast, 'error').mockImplementation(() => '')
  const openWebsiteSpy = vi.spyOn(websiteService, 'openExternalWebsite').mockResolvedValue(undefined)

  let api!: PluginApi
  const registration = new UiPluginRegistry().registerPlugin(
    defineUiPlugin({
      id: 'fixture.window',
      setup(ctx) {
        api = ctx.api
      }
    })
  )

  const restoreActivation = setUserActivation(true)
  let now = 10_000
  vi.spyOn(performance, 'now').mockImplementation(() => now)

  try {
    api.window.notify({ level: 'info', title: 'Info' })
    api.window.notify({ level: 'warn', title: 'Warn', description: 'careful' })
    api.window.notify({ level: 'success', title: 'Done' })
    api.window.notify({ level: 'error', title: 'Failed' })

    expect(infoSpy).toHaveBeenCalledWith({ title: 'Info', description: undefined })
    expect(warnSpy).toHaveBeenCalledWith({ title: 'Warn', description: 'careful' })
    expect(successSpy).toHaveBeenCalledWith({ title: 'Done', description: undefined })
    expect(errorSpy).toHaveBeenCalledWith({ title: 'Failed', description: undefined })

    expect(() => api.window.notify({ level: 'info', title: '' })).toThrowError(
      expect.objectContaining({ code: PluginErrorCode.INVALID_ARGUMENT })
    )
    expect(() =>
      api.window.notify({ level: 'info', title: 'Hi', extra: true } as unknown as Parameters<
        PluginApi['window']['notify']
      >[0])
    ).toThrowError(expect.objectContaining({ code: PluginErrorCode.INVALID_ARGUMENT }))

    await expect(api.window.openExternalUrl('https://example.org/docs')).resolves.toBeUndefined()
    expect(openWebsiteSpy).toHaveBeenCalledWith('https://example.org/docs')

    // Rapid second open within 1s fails with RATE_LIMITED without opening browser.
    await expect(api.window.openExternalUrl('https://example.org/second')).rejects.toMatchObject({
      code: PluginErrorCode.RATE_LIMITED
    })

    // Advancing past the 1s cooldown permits another open.
    now += 1_000
    await expect(api.window.openExternalUrl('https://example.org/after-cooldown')).resolves.toBeUndefined()
    expect(openWebsiteSpy).toHaveBeenCalledTimes(2)

    await expect(api.window.openExternalUrl('javascript:alert(1)')).rejects.toMatchObject({
      code: PluginErrorCode.INVALID_ARGUMENT
    })
    await expect(api.window.openExternalUrl('file:///etc/passwd')).rejects.toMatchObject({
      code: PluginErrorCode.INVALID_ARGUMENT
    })
    await expect(api.window.openExternalUrl(' https://example.org/docs')).rejects.toMatchObject({
      code: PluginErrorCode.INVALID_ARGUMENT
    })

    // Missing transient user activation fails with PERMISSION_DENIED and does not consume cooldown.
    const restoreInactive = setUserActivation(false)
    try {
      now += 1_000
      await expect(api.window.openExternalUrl('https://example.org/unactivated')).rejects.toMatchObject({
        code: PluginErrorCode.PERMISSION_DENIED
      })
    } finally {
      restoreInactive()
    }
    setUserActivation(true)
    await expect(api.window.openExternalUrl('https://example.org/reactivated')).resolves.toBeUndefined()
    expect(openWebsiteSpy).toHaveBeenCalledTimes(3)
  } finally {
    restoreActivation()
    registration.dispose()
  }

  expect(() => api.window.notify({ level: 'info', title: 'After dispose' })).toThrowError(
    expect.objectContaining({ code: PluginErrorCode.UNAVAILABLE })
  )
  await expect(api.window.openExternalUrl('https://example.org/late')).rejects.toMatchObject({
    code: PluginErrorCode.UNAVAILABLE
  })
})

it('blocks plugin openExternalUrl during setup without user activation while allowing host callers', async () => {
  const openWebsiteSpy = vi.spyOn(websiteService, 'openExternalWebsite').mockResolvedValue(undefined)
  const restoreActivation = setUserActivation(false)
  let setupPromise!: Promise<void>
  const registration = new UiPluginRegistry().registerPlugin(
    defineUiPlugin({
      id: 'fixture.setup-open',
      setup({ api }) {
        setupPromise = api.window.openExternalUrl('https://example.org/during-setup')
      }
    })
  )

  try {
    await expect(setupPromise).rejects.toMatchObject({ code: PluginErrorCode.PERMISSION_DENIED })
    await expect(
      createHostPluginApi(new AbortController().signal).window.openExternalUrl('https://example.org/host')
    ).resolves.toBeUndefined()
    expect(openWebsiteSpy).toHaveBeenCalledExactlyOnceWith('https://example.org/host')
  } finally {
    restoreActivation()
    registration.dispose()
  }
})
