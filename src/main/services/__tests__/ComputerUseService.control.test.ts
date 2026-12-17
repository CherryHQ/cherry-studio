import { defaultServiceInstances } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  ComputerUse,
  type Action,
  type ComputerUseClient,
  type ClosedEvent,
  type Snapshot
} from '@cherrystudio/computer-use'
import type * as ComputerUseModule from '@cherrystudio/computer-use'
import { BaseService } from '@main/core/lifecycle'

import { ComputerUseService } from '../ComputerUseService'

vi.mock('@cherrystudio/computer-use', async (original) => ({
  ...(await original<typeof ComputerUseModule>()),
  ComputerUse: { start: vi.fn() }
}))

class TestService extends ComputerUseService {
  override createTask(ownerId: string, label: string, signal?: AbortSignal) {
    return super.createTask(ownerId, label, signal, {
      current: () => ({ sessionId: ownerId, topicId: ownerId, bypass: true }),
      waiting: () => {}
    })
  }
  init() {
    this.onInit()
  }
  stop() {
    return this.onStop()
  }
}

function backend(overrides: Partial<ComputerUseClient> = {}) {
  const events: string[] = []
  let sequence = 0
  const listeners = new Set<(event: ClosedEvent) => void>()
  const disconnect = (event: ClosedEvent) => {
    for (const listener of listeners) listener(event)
    listeners.clear()
  }
  const snapshot: Snapshot = {
    id: 'snapshot',
    appSessionId: 'app-1',
    app: { id: 'app', name: 'Editor' },
    window: { id: 'window', title: 'Document' },
    inputChannel: { kind: 'accessibility' },
    tree: { status: 'available', elements: [], truncated: [] },
    screenshot: { status: 'unavailable', reason: { code: 'CAPTURE_FAILED', message: 'No capture' } }
  }
  const client: ComputerUseClient = {
    resolveApp: vi.fn(),
    resolveAppIdentity: vi.fn(),
    perform: vi.fn(),
    listWindows: vi.fn(),
    getWindowInventory: vi.fn(),
    queryControls: vi.fn(),
    query: vi.fn(),
    getAppIcon: async () => ({ status: 'unavailable' }),
    getCapabilities: async () => ({ platform: 'darwin', capabilities: [] }),
    getPermissionStatus: async () => ({ permissions: [] }),
    requestPermissions: async () => ({ permissions: [] }),
    listApps: async () => [{ id: 'app', name: 'Editor' }],
    openAppSession: async ({ appId }) => {
      events.push(`open:${appId}`)
      return { id: `${appId}-${++sequence}`, app: { id: appId, name: appId }, status: 'active' }
    },
    listAppSessions: async () => [],
    stopAppSession: async ({ appSessionId }) => {
      events.push(`stop:${appSessionId}`)
      return { appSessionId, status: 'stopped', cleanup: 'complete' }
    },
    getAppState: async () => snapshot,
    act: async (input) => {
      events.push(`click:${input.appSessionId}`)
      return { status: 'completed', observation: { status: 'available', snapshot } }
    },
    onClosed: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    close: async () => {
      events.push('close')
      disconnect({ cleanup: 'complete' })
    },
    ...overrides
  }
  return { client, events, disconnect }
}

beforeEach(() => {
  BaseService.resetInstances()
  vi.clearAllMocks()
  MockMainPreferenceServiceUtils.resetMocks()
  MockMainPreferenceServiceUtils.setPreferenceValue('app.computer_use.agent_control.enabled', true)
})

describe('desktop control ownership and user stop', () => {
  it('serializes input across owners and drops a stopped app before its queued dispatch', async () => {
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const first = backend({
      perform: async (input) => {
        entered.resolve()
        await resume.promise
        return { status: 'completed', appSessionId: input.appSessionId }
      }
    })
    const second = backend()
    vi.mocked(ComputerUse.start).mockResolvedValueOnce(first.client).mockResolvedValueOnce(second.client)
    const service = new TestService()
    const a = service.createTask('first', 'First')
    const b = service.createTask('other', 'Other')
    const left = await service.openApp(a, 'editor')
    const right = await service.openApp(b, 'mail')
    const click = (appSessionId: string): Action => ({ type: 'click', elementId: 'ok', appSessionId, snapshotId: 's' })
    const writing = service.perform(a, click(left.id))
    await entered.promise
    const queued = service.act(b, click(right.id))
    await new Promise((resolve) => setImmediate(resolve))
    expect(second.events).toEqual(['open:mail'])
    await service.stopApp('other', 'mail')
    resume.resolve()
    await writing
    await expect(queued).rejects.toMatchObject({ code: 'UNKNOWN_APP_SESSION' })
    expect(second.events).not.toContain('click:' + right.id)
    await service.stop()
  })

  it.each(['com.example.editor', '/Applications/Editor.app'])(
    'rejects a stopped app alias before launch: %s',
    async (query) => {
      const app = { id: 'app', name: 'Localized Editor', identity: 'com.example.editor' }
      let running = true
      let launches = 0
      const native = backend({
        listApps: async () => (running ? [app] : []),
        openAppSession: async () => ({ id: 'control', app, status: 'active' }),
        resolveApp: async () => {
          launches++
          running = true
          return app
        }
      })
      Object.assign(native.client, {
        resolveAppIdentity: async () => ({ id: app.identity, name: 'Editor', query: '/Applications/Editor.app' })
      })
      vi.mocked(ComputerUse.start).mockResolvedValue(native.client)
      const service = new TestService()
      const task = service.createTask('owner', 'Conversation')
      await service.resolveApp(task, app.name)
      await service.stopApp('owner', app.id)
      running = false
      await expect(service.resolveApp(task, query)).rejects.toMatchObject({ code: 'USER_STOPPED', effect: 'none' })
      expect(running).toBe(false)
      expect(launches).toBe(0)
      service.allowControl('owner', app.id)
      await expect(service.resolveApp(task, query)).resolves.toMatchObject({ app, status: 'active' })
      expect(running).toBe(true)
      expect(launches).toBe(1)
      await service.stop()
    }
  )

  it('rechecks user stop after identity lookup and before launching', async () => {
    const identity = Promise.withResolvers<{ id: string; name: string; query: string }>()
    const entered = Promise.withResolvers<void>()
    let launches = 0
    const native = backend({
      listApps: async () => [],
      resolveApp: async () => {
        launches++
        return { id: 'app', name: 'Editor' }
      }
    })
    Object.assign(native.client, {
      resolveAppIdentity: () => {
        entered.resolve()
        return identity.promise
      }
    })
    vi.mocked(ComputerUse.start).mockResolvedValue(native.client)
    const service = new TestService()
    const task = service.createTask('owner', 'Conversation')
    const result = service.resolveApp(task, 'Editor')
    await entered.promise
    await service.stopApp('owner', 'com.example.editor')
    identity.resolve({ id: 'com.example.editor', name: 'Editor', query: '/Applications/Editor.app' })
    await expect(result).rejects.toMatchObject({ code: 'USER_STOPPED', effect: 'none' })
    expect(launches).toBe(0)
    await service.stop()
  })

  it('reports possible effects if a stop arrives after launch has started', async () => {
    const started = Promise.withResolvers<void>()
    const complete = Promise.withResolvers<void>()
    const app = { id: 'app', name: 'Editor', identity: 'com.example.editor' }
    const native = backend({
      listApps: async () => [],
      resolveApp: async () => {
        started.resolve()
        await complete.promise
        return app
      }
    })
    Object.assign(native.client, {
      resolveAppIdentity: async () => ({ id: app.identity, name: app.name, query: '/Applications/Editor.app' })
    })
    vi.mocked(ComputerUse.start).mockResolvedValue(native.client)
    const service = new TestService()
    const task = service.createTask('owner', 'Conversation')
    const result = service.resolveApp(task, 'Editor')
    await started.promise
    await service.stopApp('owner', app.id)
    complete.resolve()
    await expect(result).rejects.toMatchObject({ code: 'USER_STOPPED', effect: 'possible' })
    expect(native.events).not.toContain('open:app')
    await service.stop()
  })

  it('retains unconfirmed negotiation cleanup across REPL release until acknowledged', async () => {
    const native = backend({
      getCapabilities: async () => {
        throw new Error('Discovery failed')
      },
      close: async () => {
        native.disconnect({ cleanup: 'unconfirmed' })
        throw new Error('Shutdown failed')
      }
    })
    vi.mocked(ComputerUse.start).mockResolvedValueOnce(native.client).mockResolvedValue(backend().client)
    const service = new TestService()
    const task = service.createTask('owner', 'Conversation')
    await expect(service.listApps(task)).rejects.toThrow('Shutdown failed')
    await service.finishTask(task)
    expect(service.getControls()).toContainEqual(expect.objectContaining({ ownerId: 'owner', status: 'unconfirmed' }))
    const next = service.createTask('owner', 'Conversation')
    await expect(service.listApps(next)).rejects.toMatchObject({ code: 'CLEANUP_UNCONFIRMED' })
    service.allowControl('owner')
    await expect(service.listApps(next)).resolves.toHaveProperty('apps')
    await service.stop()
  })

  it.each(['drain', 'acknowledge'])(
    'requires both peer cleanup and user acknowledgement after group failure (%s first)',
    async (firstStep) => {
      const coordinated = () =>
        backend({
          getCapabilities: async () => ({
            platform: 'darwin',
            capabilities: [
              { name: 'getWindowInventory', availability: { status: 'available' } },
              { name: 'windowSelection', availability: { status: 'available' } }
            ]
          })
        })
      const a = coordinated()
      const b = coordinated()
      const draining = Promise.withResolvers<void>()
      const close = b.client.close
      b.client.close = async () => {
        await draining.promise
        await close()
      }
      const fresh = coordinated()
      vi.mocked(ComputerUse.start)
        .mockResolvedValueOnce(a.client)
        .mockResolvedValueOnce(b.client)
        .mockResolvedValue(fresh.client)
      const service = new TestService()
      const first = service.createTask('first', 'First')
      const peer = service.createTask('peer', 'Peer')
      await service.openApp(first, 'one')
      await service.openApp(peer, 'two')
      a.disconnect({ cleanup: 'unconfirmed' })
      expect(peer.closed).toBe(true)
      expect(service.getControls()).not.toContainEqual(expect.objectContaining({ status: 'active' }))
      const drain = async () => {
        draining.resolve()
        await service.finishTask(peer)
      }
      if (firstStep === 'drain') await drain()
      else service.allowControl('first')
      const next = service.createTask('peer', 'Peer')
      await expect(service.openApp(next, 'app')).rejects.toMatchObject({ code: 'CLEANUP_UNCONFIRMED' })
      if (firstStep === 'drain') service.allowControl('first')
      else await drain()
      const session = await service.openApp(next, 'app')
      await service.getAppState(next, { appSessionId: session.id })
      await service.act(next, { type: 'click', appSessionId: session.id, snapshotId: 'snapshot', elementId: 'button' })
      expect(fresh.events).toContain('click:app-1')
      await service.stop()
    }
  )

  it('reports an unexpected unconfirmed native exit separately from user stop and recovers when the user allows control again', async () => {
    const native = backend({
      close: async () => {
        throw new Error('Native runtime is gone')
      }
    })
    vi.mocked(ComputerUse.start).mockResolvedValue(native.client)
    const service = new TestService()
    const task = service.createTask('owner', 'Conversation')
    await service.openApp(task, 'app')
    native.disconnect({ cleanup: 'unconfirmed' })
    await expect(service.listApps(task)).rejects.toMatchObject({ code: 'CLEANUP_UNCONFIRMED' })
    service.allowControl('owner')
    await expect(service.listApps(service.createTask('owner', 'Conversation'))).resolves.toMatchObject({
      apps: [{ id: 'app', name: 'Editor' }]
    })
    // Acknowledging the unconfirmed cleanup also releases the application reservation it kept alive.
    await expect(service.openApp(service.createTask('other', 'Other'), 'app')).resolves.toMatchObject({
      status: 'active'
    })
    await service.stop()
  })

  it('restores permission queries after a service restart without reviving stopped tasks', async () => {
    const native = backend()
    vi.mocked(ComputerUse.start).mockResolvedValue(native.client)
    const service = new TestService()
    await service._doInit()
    const task = service.createTask('owner', 'Conversation')
    await service.openApp(task, 'app')
    await service._doStop()
    await service._doInit()
    try {
      await expect(service.getPermissionStatus()).resolves.toEqual({
        permissions: [],
        ...(process.platform === 'darwin' && { features: { pointerActivity: false, lockedUse: false } })
      })
      await expect(service.listApps(task)).rejects.toMatchObject({ code: 'TASK_CLOSED' })
      await expect(service.listApps(service.createTask('owner', 'Conversation'))).rejects.toMatchObject({
        code: 'USER_STOPPED'
      })
      service.allowControl('owner')
      await expect(service.listApps(service.createTask('owner', 'Conversation'))).resolves.toMatchObject({
        apps: [{ id: 'app', name: 'Editor' }]
      })
    } finally {
      await service._doStop()
      await service._doDestroy()
    }
  })

  it('delivers control state changes to existing and new subscribers after a service restart', async () => {
    const native = backend()
    vi.mocked(ComputerUse.start).mockResolvedValue(native.client)
    const service = new TestService()
    await service._doInit()
    await service.openApp(service.createTask('owner', 'Conversation'), 'app')
    let existingView = service.getControls()
    const existing = service.onControlsChanged(() => {
      existingView = service.getControls()
    })
    await service._doStop()
    await service._doInit()
    let newView = service.getControls()
    const added = service.onControlsChanged(() => {
      newView = service.getControls()
    })
    try {
      expect(existingView).toMatchObject([
        { ownerId: 'owner', status: 'stopped' },
        { ownerId: 'owner', appId: 'app', status: 'stopped' }
      ])
      expect(newView).toMatchObject([
        { ownerId: 'owner', status: 'stopped' },
        { ownerId: 'owner', appId: 'app', status: 'stopped' }
      ])
      service.allowControl('owner')
      expect(existingView).toEqual([])
      expect(newView).toEqual([])
    } finally {
      existing.dispose()
      added.dispose()
      await service._doStop()
      await service._doDestroy()
    }
  })

  it('keeps an application owned across observations and clicks, sharing one runtime per task', async () => {
    const native = backend()
    vi.mocked(ComputerUse.start).mockResolvedValue(native.client)
    const service = new TestService()
    const first = service.createTask('first', 'First conversation')
    const other = service.createTask('other', 'Other conversation')
    const app = await service.openApp(first, 'app')
    expect(await service.openApp(first, 'app')).toEqual(app)
    await service.getAppState(first, { appSessionId: app.id })
    await expect(service.openApp(other, 'app')).rejects.toMatchObject({ code: 'APP_BUSY' })
    await expect(
      service.act(other, { appSessionId: app.id, snapshotId: 'snapshot', elementId: 'button', type: 'click' })
    ).rejects.toMatchObject({ code: 'UNKNOWN_APP_SESSION' })
    await service.act(first, { appSessionId: app.id, snapshotId: 'snapshot', elementId: 'button', type: 'click' })
    expect(native.events).toEqual(['open:app', 'click:app-1'])
    expect(ComputerUse.start).toHaveBeenCalledTimes(1)
    await service.finishTask(first)
    await expect(
      service.act(first, { appSessionId: app.id, snapshotId: 'snapshot', elementId: 'button', type: 'click' })
    ).rejects.toMatchObject({ code: 'TASK_CLOSED' })
    expect(native.events.at(-1)).toBe('close')
    await expect(service.openApp(other, 'app')).resolves.toMatchObject({ status: 'active' })
    await service.stop()
  })

  it('blocks retries and replacement runtimes after single-app stop while leaving another app usable', async () => {
    const stopped = Promise.withResolvers<void>()
    const native = backend({
      stopAppSession: async ({ appSessionId }) => {
        await stopped.promise
        return { appSessionId, status: 'stopped', cleanup: 'complete' }
      }
    })
    vi.mocked(ComputerUse.start).mockResolvedValue(native.client)
    const service = new TestService()
    const task = service.createTask('owner', 'Conversation')
    const app = await service.openApp(task, 'app')
    const second = await service.openApp(task, 'second')
    const stopping = service.stopApp('owner', 'app')
    expect(service.getControls().find((row) => row.appId === 'app')?.status).toBe('stopping')
    service.allowControl('owner', 'app')
    await expect(service.openApp(task, 'app')).rejects.toMatchObject({ code: 'USER_STOPPED' })
    await expect(
      service.act(task, { appSessionId: app.id, snapshotId: 'snapshot', elementId: 'button', type: 'click' })
    ).rejects.toMatchObject({ code: 'USER_STOPPED' })
    await service.act(task, { appSessionId: second.id, snapshotId: 'snapshot', elementId: 'button', type: 'click' })
    stopped.resolve()
    await stopping
    expect(service.getControls().find((row) => row.appId === 'app')?.status).toBe('stopped')
    const retry = service.createTask('owner', 'Conversation')
    await expect(service.openApp(retry, 'app')).rejects.toMatchObject({ code: 'USER_STOPPED' })
    service.allowControl('owner', 'app')
    const reopened = await service.openApp(task, 'app')
    expect(reopened.id).not.toBe(app.id)
    await expect(service.getAppState(task, { appSessionId: app.id })).rejects.toMatchObject({
      code: 'UNKNOWN_APP_SESSION'
    })
    expect(native.events).toEqual(['open:app', 'open:second', 'click:second-2', 'open:app'])
    await service.stop()
  })

  it('stops an application whose native open has not completed yet', async () => {
    const entered = Promise.withResolvers<void>()
    const opened = Promise.withResolvers<void>()
    const native = backend({
      openAppSession: async ({ appId }) => {
        entered.resolve()
        await opened.promise
        return { id: 'late-session', app: { id: appId, name: 'Late app' }, status: 'active' }
      }
    })
    vi.mocked(ComputerUse.start).mockResolvedValue(native.client)
    const service = new TestService()
    const task = service.createTask('owner', 'Conversation')
    const opening = service.openApp(task, 'app').catch((error) => error.code)
    await entered.promise
    const stopping = service.stopApp('owner', 'app')
    opened.resolve()
    expect(await opening).toBe('USER_STOPPED')
    await stopping
    expect(native.events).toEqual(['stop:late-session'])
    expect(service.getControls()[0].status).toBe('stopped')
    await service.stop()
  })

  it('drains pending startup on stop-all and does not allow a new target through a replacement task', async () => {
    const starting = Promise.withResolvers<ComputerUseClient>()
    const native = backend()
    const entered = Promise.withResolvers<void>()
    vi.mocked(ComputerUse.start).mockImplementation(() => {
      entered.resolve()
      return starting.promise
    })
    const service = new TestService()
    const task = service.createTask('owner', 'Conversation')
    const opening = service.openApp(task, 'app').catch((error) => error.code)
    await entered.promise
    const stopping = service.stopAll()
    expect(service.getControls().some((row) => row.status === 'stopping')).toBe(true)
    starting.resolve(native.client)
    await stopping
    await opening
    expect(native.events).toEqual(['close'])
    await expect(service.openApp(service.createTask('owner', 'Conversation'), 'different')).rejects.toMatchObject({
      code: 'USER_STOPPED'
    })
    service.allowControl('owner')
    await expect(service.openApp(service.createTask('owner', 'Conversation'), 'different')).resolves.toMatchObject({
      status: 'active'
    })
    await service.stop()
  })

  it('retains uncertain cleanup until the user allows control again instead of claiming stopped', async () => {
    const native = backend({
      stopAppSession: async () => {
        throw new Error('Cleanup unconfirmed')
      },
      close: async () => {
        throw new Error('Cleanup unconfirmed')
      }
    })
    vi.mocked(ComputerUse.start).mockResolvedValue(native.client)
    const service = new TestService()
    await service.openApp(service.createTask('owner', 'Conversation'), 'app')
    await service.stopApp('owner', 'app')
    expect(service.getControls().filter((row) => row.appId === 'app')).toMatchObject([{ status: 'unconfirmed' }])
    // Until the user acknowledges, both the owner and the application stay blocked.
    await expect(service.openApp(service.createTask('owner', 'Conversation'), 'app')).rejects.toMatchObject({
      code: 'CLEANUP_UNCONFIRMED'
    })
    await expect(service.openApp(service.createTask('other', 'Other'), 'app')).rejects.toMatchObject({
      code: 'APP_BUSY'
    })
    service.allowControl('owner')
    expect(service.getControls().filter((row) => row.appId === 'app')).toEqual([])
    await expect(service.openApp(service.createTask('owner', 'Conversation'), 'app')).resolves.toMatchObject({
      status: 'active'
    })
    await service.stop()
  })

  it('revokes current and queued work when the user disables desktop control', async () => {
    const native = backend()
    vi.mocked(ComputerUse.start).mockResolvedValue(native.client)
    const service = new TestService()
    service.init()
    const task = service.createTask('owner', 'Conversation')
    const app = await service.openApp(task, 'app')
    MockMainPreferenceServiceUtils.simulateExternalPreferenceChange('app.computer_use.agent_control.enabled', false)
    await expect(
      service.act(task, { appSessionId: app.id, snapshotId: 'snapshot', elementId: 'button', type: 'click' })
    ).rejects.toBeInstanceOf(Error)
    await vi.waitFor(() => expect(native.events).toEqual(['open:app', 'close']))
    MockMainPreferenceServiceUtils.simulateExternalPreferenceChange('app.computer_use.agent_control.enabled', true)
    await expect(service.openApp(service.createTask('owner', 'Conversation'), 'app')).rejects.toMatchObject({
      code: 'USER_STOPPED'
    })
    await service.stop()
  })

  it('sends the user global input choice to SDK act and perform calls', async () => {
    const flags: boolean[] = []
    const snapshot: Snapshot = {
      id: 'snapshot',
      appSessionId: 'app-1',
      app: { id: 'app', name: 'Editor' },
      window: { id: 'window', title: 'Document' },
      inputChannel: { kind: 'accessibility' },
      tree: { status: 'available', elements: [], truncated: [] },
      screenshot: { status: 'unavailable', reason: { code: 'CAPTURE_FAILED', message: 'No capture' } }
    }
    const native = backend({
      act: async (input) => {
        flags.push(input.allowGlobalInput ?? false)
        return { status: 'completed', observation: { status: 'available', snapshot } }
      },
      perform: async (input) => {
        flags.push(input.allowGlobalInput ?? false)
        return { status: 'completed', appSessionId: input.appSessionId }
      }
    })
    vi.mocked(ComputerUse.start).mockResolvedValue(native.client)
    const service = new TestService()
    const task = service.createTask('owner', 'Conversation')
    const app = await service.openApp(task, 'app')
    const click: Action = { appSessionId: app.id, snapshotId: 'snapshot', elementId: 'button', type: 'click' }
    await service.act(task, click)
    await service.perform(task, click)
    expect(flags).toEqual([false, false])
    MockMainPreferenceServiceUtils.setPreferenceValue('app.computer_use.agent_control.global_input', true)
    await service.act(task, click)
    await service.perform(task, click)
    expect(flags).toEqual([false, false, true, true])
    await service.stop()
  })

  it('retains named apps after stop-all while live cleanup takes precedence and allow remains owner-scoped', async () => {
    const closing = Promise.withResolvers<void>()
    const native = backend({
      openAppSession: async ({ appId }) => ({
        id: appId,
        app: { id: appId, name: appId === 'one' ? 'Editor' : 'Browser' },
        status: 'active'
      }),
      close: async () => {
        await closing.promise
      }
    })
    vi.mocked(ComputerUse.start).mockResolvedValue(native.client)
    const service = new TestService()
    const task = service.createTask('owner', 'Conversation')
    await service.openApp(task, 'one')
    await service.openApp(task, 'two')
    const stopping = service.stopAll()
    expect(
      service
        .getControls()
        .filter((row) => row.appId)
        .map(({ appName, status }) => [appName, status])
    ).toEqual([
      ['Editor', 'stopping'],
      ['Browser', 'stopping']
    ])
    closing.resolve()
    await stopping
    expect(
      service
        .getControls()
        .filter((row) => row.appId)
        .map(({ appName, status }) => [appName, status])
    ).toEqual([
      ['Editor', 'stopped'],
      ['Browser', 'stopped']
    ])
    service.allowControl('owner', 'one')
    expect(service.getControls().map((row) => row.appName)).toEqual([undefined, 'Browser'])
    await expect(service.openApp(service.createTask('owner', 'Conversation'), 'one')).rejects.toMatchObject({
      code: 'USER_STOPPED'
    })
    service.allowControl('owner')
    expect(service.getControls()).toEqual([])
  })

  it('keeps stop-all cleanup failures unconfirmed instead of exposing remembered stopped rows', async () => {
    const native = backend({
      close: async () => {
        throw new Error('cleanup failed')
      }
    })
    vi.mocked(ComputerUse.start).mockResolvedValue(native.client)
    const service = new TestService()
    await service.openApp(service.createTask('owner', 'Conversation'), 'app')
    await service.stopAll()
    expect(service.getControls()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ownerId: 'owner', status: 'unconfirmed' }),
        expect.objectContaining({ appId: 'app', status: 'unconfirmed' })
      ])
    )
  })

  it('broadcasts snapshots for service changes and does not duplicate the bridge after restart', async () => {
    const stopped = Promise.withResolvers<void>()
    const native = backend({
      stopAppSession: async ({ appSessionId }) => {
        await stopped.promise
        return { appSessionId, status: 'stopped', cleanup: 'complete' }
      }
    })
    vi.mocked(ComputerUse.start).mockResolvedValue(native.client)
    const broadcast = defaultServiceInstances.IpcApiService.broadcast
    const service = new TestService()
    await service._doInit()
    const task = service.createTask('owner', 'Conversation')
    await service.openApp(task, 'app')
    const stopping = service.stopApp('owner', 'app')
    stopped.resolve()
    await stopping
    const snapshots = broadcast.mock.calls.map(([, rows]) => rows as { status: string; appId?: string }[])
    expect(snapshots.map((rows) => rows.find((row) => row.appId === 'app')?.status)).toEqual(
      expect.arrayContaining(['opening', 'active', 'stopping', 'stopped'])
    )
    expect(broadcast.mock.calls.every(([event]) => event === 'computer_use.controls_changed')).toBe(true)
    await service._doStop()
    await service._doInit()
    broadcast.mockClear()
    await service.stopApp('owner', 'missing')
    expect(broadcast.mock.calls).toHaveLength(1)
    expect(broadcast.mock.calls[0][1]).toEqual(
      expect.arrayContaining([expect.objectContaining({ appId: 'missing', status: 'stopped' })])
    )
    service.allowControl('owner')
    const normal = service.createTask('normal', 'Normal')
    await service.openApp(normal, 'another')
    await service.finishTask(normal)
    expect(broadcast.mock.calls.at(-1)?.[1]).toEqual([])
    await service._doStop()
    await service._doDestroy()
  })

  it('broadcasts an unconfirmed snapshot when stop-all cleanup fails', async () => {
    const native = backend({
      close: async () => {
        throw new Error('cleanup failed')
      }
    })
    vi.mocked(ComputerUse.start).mockResolvedValue(native.client)
    const service = new TestService()
    await service._doInit()
    await service.openApp(service.createTask('owner', 'Conversation'), 'app')
    await service.stopAll()
    expect(defaultServiceInstances.IpcApiService.broadcast.mock.calls).toEqual(
      expect.arrayContaining([
        [
          'computer_use.controls_changed',
          expect.arrayContaining([expect.objectContaining({ appId: 'app', status: 'unconfirmed' })])
        ]
      ])
    )
    await service._doStop()
    await service._doDestroy()
  })

  it('cancels and closes owned resources when the task signal ends', async () => {
    const abort = new AbortController()
    const native = backend()
    vi.mocked(ComputerUse.start).mockResolvedValue(native.client)
    const service = new TestService()
    const task = service.createTask('owner', 'Conversation', abort.signal)
    await service.openApp(task, 'app')
    abort.abort()
    await service.finishTask(task)
    expect(native.events).toEqual(['open:app', 'close'])
    expect(service.getControls()).toEqual([])
    await expect(service.listApps(task)).rejects.toMatchObject({ code: 'TASK_CLOSED' })
  })
})

it('exposes stable app identity for control-list presentation before and after stopping', async () => {
  const app = { id: 'finder', name: 'Finder', identity: 'com.apple.finder' }
  const native = backend({ openAppSession: async () => ({ id: 'finder-session', app, status: 'active' }) })
  vi.mocked(ComputerUse.start).mockResolvedValue(native.client)
  const service = new TestService()
  service.init()
  try {
    await service.openApp(service.createTask('owner', 'Agent'), app.id, undefined, app)
    expect(service.getControls()).toContainEqual(
      expect.objectContaining({ appId: app.id, appIdentity: app.identity, status: 'active' })
    )
    await service.stopApp('owner', app.id)
    expect(service.getControls()).toContainEqual(
      expect.objectContaining({ appId: app.id, appIdentity: app.identity, status: 'stopped' })
    )
  } finally {
    await service.stop()
  }
})
