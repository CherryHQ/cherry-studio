import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ComputerUse, type ComputerUseClient, type Snapshot } from '@cherrystudio/computer-use'
import type * as ComputerUseModule from '@cherrystudio/computer-use'
import { BaseService } from '@main/core/lifecycle'

import { ComputerAutomationSession } from '../automation/ComputerAutomationSession'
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
  stop() {
    return this.onStop()
  }
}

function helperSnapshot(): Snapshot {
  return {
    id: 'snapshot',
    appSessionId: 'explorer-1',
    app: { id: 'explorer', name: 'Explorer' },
    window: { id: 'window', title: '' },
    inputChannel: { kind: 'accessibility' },
    tree: {
      status: 'available' as const,
      elements: [
        {
          id: '0',
          role: 'Pane',
          name: '',
          actions: [],
          secondaryActions: [],
          bounds: { x: 0, y: 0, width: 1, height: 1 }
        }
      ],
      truncated: []
    },
    screenshot: {
      status: 'available' as const,
      image: { mimeType: 'image/png' as const, width: 1, height: 1, data: new Uint8Array([1]) }
    }
  }
}

function axOnlyHelperSnapshot(): Snapshot {
  return {
    ...helperSnapshot(),
    screenshot: { status: 'unavailable', reason: { code: 'CAPTURE_NOT_REQUESTED', message: 'not requested' } }
  }
}

function backend(getAppState: () => Promise<Snapshot>) {
  const client = {
    listApps: async () => [{ id: 'explorer', name: 'Explorer' }],
    openAppSession: async ({ appId }: { appId: string }) => ({
      id: `${appId}-1`,
      app: { id: appId, name: 'Explorer' },
      status: 'active' as const
    }),
    getAppState,
    act: async () => {
      throw new Error('must not act on a helper window')
    },
    stopAppSession: async ({ appSessionId }: { appSessionId: string }) => ({
      appSessionId,
      status: 'stopped' as const,
      cleanup: 'complete' as const
    }),
    onClosed: () => () => {},
    close: async () => {},
    getCapabilities: async () => ({ platform: 'win32' as const, capabilities: [] }),
    getPermissionStatus: async () => ({ permissions: [] }),
    requestPermissions: async () => ({ permissions: [] }),
    getAppIcon: async () => ({ status: 'unavailable' as const }),
    listAppSessions: async () => [],
    ...{ resolveApp: vi.fn(), resolveAppIdentity: vi.fn(), perform: vi.fn() }
  } as unknown as ComputerUseClient
  return client
}

beforeEach(() => {
  BaseService.resetInstances()
  vi.clearAllMocks()
  MockMainPreferenceServiceUtils.resetMocks()
  MockMainPreferenceServiceUtils.setPreferenceValue('app.computer_use.agent_control.enabled', true)
})

describe('hidden Explorer helper window (#26501)', () => {
  it('rejects getAppState with TARGET_UNAVAILABLE and no side effect', async () => {
    vi.mocked(ComputerUse.start).mockResolvedValue(backend(async () => helperSnapshot()))
    const service = new TestService()
    const task = service.createTask('owner', 'Conversation')
    const session = await service.openApp(task, 'explorer')
    await expect(service.getAppState(task, { appSessionId: session.id })).rejects.toMatchObject({
      code: 'TARGET_UNAVAILABLE',
      effect: 'none'
    })
    await service.stop()
  })

  it('rejects AX-only initial binding without forcing a possible effect', async () => {
    vi.mocked(ComputerUse.start).mockResolvedValue(backend(async () => axOnlyHelperSnapshot()))
    const service = new TestService()
    const task = service.createTask('owner', 'Conversation')
    const automation = new ComputerAutomationSession(service, task)
    const error = await automation
      .execute('getApp', { query: 'Explorer' }, undefined, new AbortController().signal)
      .catch((e) => e)
    // execute() wraps initial observation failures; the wrapper must preserve `none`.
    await expect(
      automation.execute('getApp', { query: 'Explorer' }, undefined, new AbortController().signal)
    ).rejects.toMatchObject({ code: 'TARGET_UNAVAILABLE', effect: 'none' })
    expect(String(error?.message ?? error)).toContain('initial observation failed')
    await service.stop()
  })

  it('disables coordinate input when the capture comes back 1x1 on a rich window', async () => {
    const richWithTinyCapture = {
      ...helperSnapshot(),
      window: { id: 'window', title: 'Documents' },
      tree: {
        status: 'available' as const,
        elements: [
          { id: '0', role: 'List', name: 'Files', actions: [], secondaryActions: [] },
          { id: '1', role: 'ListItem', name: 'a.txt', actions: ['click'], secondaryActions: [] }
        ],
        truncated: [] as []
      }
    } as unknown as Snapshot
    vi.mocked(ComputerUse.start).mockResolvedValue(backend(async () => richWithTinyCapture))
    const service = new TestService()
    const task = service.createTask('owner', 'Conversation')
    const automation = new ComputerAutomationSession(service, task)
    const signal = new AbortController().signal
    // Screenshot observation succeeds (AX is usable) but must not grant coordinates.
    await automation.execute('getApp', { query: 'Explorer' }, undefined, signal)
    await automation.execute('getAXStateAndScreenshot', {}, 'Explorer', signal)
    await expect(automation.execute('clickAt', { x: 0, y: 0 }, 'Explorer', signal)).rejects.toMatchObject({
      code: 'STALE_SNAPSHOT'
    })
    await service.stop()
  })
})
