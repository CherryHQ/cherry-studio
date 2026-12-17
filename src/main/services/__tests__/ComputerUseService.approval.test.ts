import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ComputerUse, type ComputerUseClient, ComputerUseError } from '@cherrystudio/computer-use'
import type * as ComputerUseModule from '@cherrystudio/computer-use'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { BaseService } from '@main/core/lifecycle'

import { ComputerUseService } from '../ComputerUseService'

vi.mock('@cherrystudio/computer-use', async (original) => ({
  ...(await original<typeof ComputerUseModule>()),
  ComputerUse: { start: vi.fn() }
}))

const app = { id: 'pid:1', name: 'Editor', identity: 'com.example.editor' }
let service: ComputerUseService
let effects: string[]
let running: boolean
let bypass: boolean
let client: ComputerUseClient
const authorization = {
  current: () => ({ sessionId: 'session', topicId: 'agent-session:session', windowId: 'window', bypass }),
  waiting: () => {}
}
beforeEach(() => {
  BaseService.resetInstances()
  MockMainPreferenceServiceUtils.resetMocks()
  effects = []
  running = true
  bypass = false
  client = {
    listApps: async () => (running ? [app] : []),
    getCapabilities: async () => ({ platform: process.platform, capabilities: [] }),
    resolveAppIdentity: async () => ({ id: app.identity, name: app.name, query: app.identity }),
    resolveApp: async () => {
      effects.push('launch')
      return app
    },
    openAppSession: async () => {
      effects.push('open')
      return { id: 'native', app, status: 'active' }
    },
    getAppState: async () => {
      effects.push('read')
      return {}
    },
    act: async () => {
      effects.push('input')
      return {}
    },
    stopAppSession: async () => ({ status: 'stopped', cleanup: 'complete' }),
    onClosed: () => () => {},
    close: async () => {}
  } as unknown as ComputerUseClient
  vi.mocked(ComputerUse.start).mockResolvedValue(client)
  service = new ComputerUseService()
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  toolApprovalRegistry.clear()
  await service._doStop()
})

async function respond(scope: 'always' | 'session' | 'reject') {
  await vi.waitFor(() => expect(service.approvals.list('window')).toHaveLength(1))
  const [{ approvalId }] = service.approvals.list('window')
  expect(service.approvals.respond(approvalId, scope, 'window')).toBe(true)
}

describe('native application authorization boundary', () => {
  it.each([true, false])('rejects before native launch, control or observation (running: %s)', async (isRunning) => {
    running = isRunning
    const task = service.createTask('owner', 'Agent', undefined, authorization)
    const result = service.resolveApp(task, 'Editor')
    const rejected = expect(result).rejects.toThrow('rejected')
    await respond('reject')
    await rejected
    expect(effects).toEqual([])
  })

  it('applies session consent across turns and rechecks Always revocation on an open handle', async () => {
    const task = service.createTask('owner', 'Agent', undefined, authorization)
    const opening = service.resolveApp(task, 'Editor')
    await respond('session')
    const opened = await opening
    await service.getAppState(task, { appSessionId: opened.id })
    await service.finishTask(task)
    const nextTask = service.createTask('owner', 'Agent', undefined, authorization)
    await service.resolveApp(nextTask, 'Editor')
    expect(service.approvals.list('window')).toEqual([])
    service.approvals.clear('owner')
    MockMainPreferenceServiceUtils.setPreferenceValue('app.computer_use.approved_apps', [app.identity])
    await service.getAppState(nextTask, { appSessionId: 'native' })
    MockMainPreferenceServiceUtils.setPreferenceValue('app.computer_use.approved_apps', [])
    const before = effects.slice()
    const read = service.getAppState(nextTask, { appSessionId: 'native' })
    const rejected = expect(read).rejects.toThrow('rejected')
    await respond('reject')
    await rejected
    expect(effects).toEqual(before)
  })

  it.each(['act', 'perform', 'launch'] as const)(
    'cancels a pending native %s when its Always grant is revoked',
    async (kind) => {
      running = kind !== 'launch'
      const task = service.createTask('owner', 'Agent', undefined, authorization)
      const waiting = Promise.withResolvers<AbortSignal>()
      const release = Promise.withResolvers<void>()
      const park = async (signal: AbortSignal) => {
        waiting.resolve(signal)
        await release.promise
        signal.throwIfAborted()
      }
      const { act, resolveApp } = client
      client.act = async (input, options) => {
        await park(options!.signal!)
        return act(input, options)
      }
      client.perform = async ({ appSessionId }, options) => {
        await park(options!.signal!)
        effects.push('input')
        return { status: 'completed', appSessionId }
      }
      client.resolveApp = async (input, options) => {
        await park(options!.signal!)
        return resolveApp(input, options)
      }
      const work = service.resolveApp(task, 'Editor').then(async ({ id }) => {
        if (kind !== 'launch')
          await service[kind](task, { type: 'click', appSessionId: id, elementId: 'ok', snapshotId: 's' })
      })
      await respond('always')
      const signal = await waiting.promise
      await service.approvals.revoke('com.example.other')
      expect(signal.aborted).toBe(false)
      await service.approvals.revoke(app.identity)
      // Granting access again must not revive the old request.
      MockMainPreferenceServiceUtils.setPreferenceValue('app.computer_use.approved_apps', [app.identity])
      release.resolve()
      await expect(work).rejects.toMatchObject({ name: 'AbortError' })
      expect(effects).toEqual(running ? ['open'] : [])
    }
  )

  function useX11() {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }))
    vi.stubEnv('WAYLAND_DISPLAY', undefined)
    vi.stubEnv('XDG_SESSION_TYPE', 'x11')
  }

  it.each(['UNSUPPORTED_CAPABILITY', 'CLEANUP_FAILED'] as const)(
    'does not restart X11 after unconfirmed cleanup (%s)',
    async (code) => {
      useX11()
      const failure = new ComputerUseError(code, 'Shutdown failed', { cleanup: 'unconfirmed' })
      vi.mocked(ComputerUse.start).mockRejectedValueOnce(failure)
      const task = service.createTask('owner', 'Agent', undefined, authorization)
      await expect(service.listApps(task)).rejects.toBe(failure)
      await service.finishTask(task)
      await expect(
        service.listApps(service.createTask('owner', 'Agent', undefined, authorization))
      ).rejects.toMatchObject({
        code: 'CLEANUP_UNCONFIRMED'
      })
    }
  )

  it('keeps X11 observations available without an idle source but blocks input and launch', async () => {
    useX11()
    const unavailable = Object.assign(new ComputerUseError('UNSUPPORTED_CAPABILITY', 'No idle source'), {
      code: 'INPUT_ACTIVITY_UNKNOWN'
    })
    vi.mocked(ComputerUse.start).mockImplementation(async (options) => {
      if (options && 'taskOptions' in options) throw unavailable
      return client
    })
    bypass = true
    const task = service.createTask('owner', 'Agent', undefined, authorization)
    const { id } = await service.resolveApp(task, 'Editor')
    await service.getAppState(task, { appSessionId: id })
    await expect(service.act(task, { type: 'click', appSessionId: id, elementId: 'ok', snapshotId: 's' })).rejects.toBe(
      unavailable
    )
    running = false
    await expect(service.resolveApp(task, 'Editor')).rejects.toBe(unavailable)
    expect(effects).toEqual(['open', 'read'])
  })

  it('bypass skips consent but still enforces the user stop and disabled setting', async () => {
    bypass = true
    const task = service.createTask('owner', 'Agent', undefined, authorization)
    await service.resolveApp(task, 'Editor')
    expect(service.approvals.list('window')).toEqual([])
    await service.stopApp('owner', app.id)
    await expect(service.resolveApp(task, 'Editor')).rejects.toMatchObject({ code: 'USER_STOPPED' })
    MockMainPreferenceServiceUtils.setPreferenceValue('app.computer_use.agent_control.enabled', false)
    const other = service.createTask('other', 'Other', undefined, authorization)
    await expect(service.resolveApp(other, 'Editor')).rejects.toMatchObject({ code: 'CONTROL_DISABLED' })
  })

  it('does not resume native work or save consent when the task is cancelled while asking', async () => {
    const abort = new AbortController()
    const task = service.createTask('owner', 'Agent', abort.signal, authorization)
    const opening = service.resolveApp(task, 'Editor')
    const rejected = expect(opening).rejects.toThrow()
    await vi.waitFor(() => expect(service.approvals.list('window')).toHaveLength(1))
    const [{ approvalId }] = service.approvals.list('window')
    abort.abort()
    expect(service.approvals.respond(approvalId, 'always', 'window')).toBe(false)
    await rejected
    expect(effects).toEqual([])
    expect(MockMainPreferenceServiceUtils.getPreferenceValue('app.computer_use.approved_apps')).toEqual([])
  })
})
