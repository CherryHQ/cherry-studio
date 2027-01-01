import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BaseService } from '@main/core/lifecycle/BaseService'
import { DataApiErrorFactory } from '@shared/data/api/errors'

import type { StreamListener } from '../../types'

const events: string[] = []
const prepareResolvers: Array<() => void> = []

const prepareDispatchMock = vi.fn((primary: StreamListener, req: { topicId: string }) => {
  const seq = prepareResolvers.length
  events.push(`prepare:${req.topicId}:${seq}`)
  return new Promise((resolve) => {
    prepareResolvers.push(() =>
      resolve({
        topicId: req.topicId,
        models: [],
        listeners: [primary],
        isMultiModel: false,
        siblingsGroupId: undefined,
        lifecycle: undefined
      })
    )
  })
})

const { sessionGetById, runtimeBusy, backgroundBusy } = vi.hoisted(() => ({
  sessionGetById: vi.fn(),
  runtimeBusy: vi.fn(() => false),
  backgroundBusy: vi.fn(() => false)
}))

vi.mock('../../context/AgentChatContextProvider', () => ({
  agentChatContextProvider: { prepareAgentSessionDispatch: prepareDispatchMock }
}))

vi.mock('@data/services/AgentSessionService', () => ({
  agentSessionService: { getById: sessionGetById }
}))

const managerHolder: { current: unknown } = { current: undefined }
vi.mock('@application', () => ({
  application: {
    get: (name: string) => {
      if (name === 'AiStreamManager') return managerHolder.current
      if (name === 'AgentSessionRuntimeService')
        return {
          getSessionBusyState: (_sessionId: string, options?: { scope?: string }) => {
            if (runtimeBusy()) return { busy: true, reason: 'foreground_busy' as const }
            if (options?.scope === 'runtime' && backgroundBusy()) {
              return { busy: true, reason: 'background_work' as const }
            }
            return { busy: false as const }
          },
          isSessionBusy: runtimeBusy
        }
      throw new Error(`startAgentSessionRun.test: unexpected application.get('${name}')`)
    }
  }
}))

const { AiStreamManager } = await import('../../AiStreamManager')
const { startAgentSessionRun } = await import('../startAgentSessionRun')

type ManagerInstance = InstanceType<typeof AiStreamManager>

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
const text = (value: string) => ({ type: 'text' as const, text: value })
function listener(id: string): StreamListener {
  return { id, onChunk: vi.fn(), onDone: vi.fn(), onPaused: vi.fn(), onError: vi.fn(), isAlive: () => true }
}

describe('startAgentSessionRun — per-topic dispatch serialization', () => {
  let sendSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    BaseService.resetInstances()
    events.length = 0
    prepareResolvers.length = 0
    prepareDispatchMock.mockClear()
    sessionGetById.mockReset().mockReturnValue({ agentId: 'agent-1' })
    runtimeBusy.mockReset().mockReturnValue(false)
    backgroundBusy.mockReset().mockReturnValue(false)

    const Ctor = AiStreamManager as unknown as new () => ManagerInstance
    const manager = new Ctor()
    managerHolder.current = manager
    vi.spyOn(manager, 'hasLiveStream').mockReturnValue(false)
    sendSpy = vi.spyOn(manager, 'send').mockImplementation((input: { topicId: string }) => {
      events.push(`send:${input.topicId}`)
      return { mode: 'started', activeExecutions: [] }
    })
  })

  afterEach(() => {
    BaseService.resetInstances()
  })

  it('serializes two concurrent runs on the same Session', async () => {
    const first = startAgentSessionRun({ sessionId: 's1', userParts: [text('a')], listeners: [listener('l1')] })
    const second = startAgentSessionRun({ sessionId: 's1', userParts: [text('b')], listeners: [listener('l2')] })
    await flush()

    expect(events).toEqual(['prepare:agent-session:s1:0'])

    prepareResolvers[0]()
    await flush()
    await first
    expect(events).toEqual(['prepare:agent-session:s1:0', 'send:agent-session:s1', 'prepare:agent-session:s1:1'])

    prepareResolvers[1]()
    await flush()
    await second
    expect(events).toEqual([
      'prepare:agent-session:s1:0',
      'send:agent-session:s1',
      'prepare:agent-session:s1:1',
      'send:agent-session:s1'
    ])
  })

  it('does not serialize runs on different Sessions', async () => {
    const first = startAgentSessionRun({ sessionId: 'a', userParts: [text('a')], listeners: [listener('la')] })
    const second = startAgentSessionRun({ sessionId: 'b', userParts: [text('b')], listeners: [listener('lb')] })
    await flush()

    expect(events).toEqual(['prepare:agent-session:a:0', 'prepare:agent-session:b:1'])
    prepareResolvers[0]()
    prepareResolvers[1]()
    await flush()
    await Promise.all([first, second])
  })

  it('passes notification authority through the Agent Session admission contract', async () => {
    const primary = listener('task')
    const trustedNotifyChannels = [{ id: 'channel-1', type: 'telegram' }] as const
    const run = startAgentSessionRun({
      sessionId: 's',
      userParts: [text('scheduled')],
      listeners: [primary],
      headless: true,
      autoApproveHeadlessTools: true,
      trustedNotifyChannels
    })
    await flush()

    const [, request, authority] = prepareDispatchMock.mock.calls[0] as unknown as [
      StreamListener,
      { topicId: string },
      unknown
    ]
    expect(request).toMatchObject({ headless: true })
    expect(request).not.toHaveProperty('trustedNotifyChannels')
    expect(request).not.toHaveProperty('autoApproveHeadlessTools')
    expect(authority).toEqual({ trustedNotifyChannels, autoApproveHeadlessTools: true })

    prepareResolvers[0]()
    await run
  })

  it.each([
    { mode: 'inherited', options: {} },
    { mode: 'explicit', options: { permissionModeOverride: 'default' as const } }
  ])('does not grant tool auto-approval to a headless channel with $mode permissions', async ({ options }) => {
    const run = startAgentSessionRun({
      sessionId: 'channel',
      userParts: [text('channel message')],
      listeners: [listener('channel')],
      headless: true,
      ...options
    })
    await flush()
    prepareResolvers[0]()
    await run

    const [, request, authority] = prepareDispatchMock.mock.calls[0] as unknown as [
      StreamListener,
      { topicId: string },
      unknown
    ]
    expect(request).toMatchObject({ headless: true })
    expect(request).not.toHaveProperty('autoApproveHeadlessTools')
    expect(authority).not.toHaveProperty('autoApproveHeadlessTools')
    if ('permissionModeOverride' in options) {
      expect(authority).toHaveProperty('permissionModeOverride', 'default')
    } else {
      expect(authority).not.toHaveProperty('permissionModeOverride')
    }
  })

  it('returns busy before preparing a task turn', async () => {
    const manager = managerHolder.current as ManagerInstance
    vi.spyOn(manager, 'hasLiveStream').mockReturnValue(true)

    await expect(
      startAgentSessionRun({
        sessionId: 's',
        userParts: [text('scheduled')],
        listeners: [listener('task')],
        requireIdle: { expectedAgentId: 'agent-1' }
      })
    ).resolves.toEqual({ mode: 'not-started', reason: 'busy' })

    expect(prepareDispatchMock).not.toHaveBeenCalled()
    expect(sendSpy).not.toHaveBeenCalled()
  })

  it('waits for the previous terminal dispatch to settle before checking liveness', async () => {
    const manager = managerHolder.current as ManagerInstance
    let releaseTerminal!: () => void
    vi.spyOn(manager, 'whenTerminalDispatchSettled').mockReturnValue(
      new Promise<void>((resolve) => {
        releaseTerminal = resolve
      })
    )
    const hasLiveStream = vi.spyOn(manager, 'hasLiveStream').mockReturnValue(false)

    const run = startAgentSessionRun({
      sessionId: 's',
      userParts: [text('queued')],
      listeners: [listener('task')],
      requireIdle: { expectedAgentId: 'agent-1' }
    })
    await flush()
    expect(hasLiveStream).not.toHaveBeenCalled()
    expect(runtimeBusy).not.toHaveBeenCalled()
    expect(events).toEqual([])

    releaseTerminal()
    await flush()
    expect(events).toEqual(['prepare:agent-session:s:0'])
    prepareResolvers[0]()
    await expect(run).resolves.toEqual({ mode: 'started' })
    expect(events).toEqual(['prepare:agent-session:s:0', 'send:agent-session:s'])
  })

  it('returns busy when the runtime becomes active during preparation', async () => {
    prepareDispatchMock.mockRejectedValueOnce(
      DataApiErrorFactory.resourceLocked('Agent session', 's', 'an active turn')
    )

    await expect(
      startAgentSessionRun({
        sessionId: 's',
        userParts: [text('scheduled')],
        listeners: [listener('task')],
        requireIdle: { expectedAgentId: 'agent-1' }
      })
    ).resolves.toEqual({ mode: 'not-started', reason: 'busy' })

    expect(sendSpy).not.toHaveBeenCalled()
  })

  it('places task listeners before the runtime terminal listener', async () => {
    const runtimeTerminal = listener('agent-runtime:s')
    prepareDispatchMock.mockImplementationOnce(async (primary: StreamListener, req: { topicId: string }) => ({
      topicId: req.topicId,
      models: [],
      listeners: [primary, runtimeTerminal],
      isMultiModel: false
    }))
    const task = listener('task')
    const channel = listener('channel')

    await startAgentSessionRun({
      sessionId: 's',
      userParts: [text('scheduled')],
      listeners: [task, channel],
      requireIdle: { expectedAgentId: 'agent-1' }
    })

    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ listeners: [task, channel, runtimeTerminal] }))
  })

  it('rejects idle-only headless runs while background work is active without blocking interactive runs', async () => {
    backgroundBusy.mockReturnValue(true)

    const headless = startAgentSessionRun({
      sessionId: 's',
      userParts: [text('channel msg')],
      listeners: [listener('channel')],
      headless: true,
      requireIdle: { expectedAgentId: 'agent-1' }
    })
    await flush()
    // Drain any unexpectedly started prepare promise so baseline fails on assertion instead of timing out.
    while (prepareResolvers.length > 0) prepareResolvers.shift()!()
    await expect(headless).resolves.toEqual({ mode: 'not-started', reason: 'busy' })

    expect(prepareDispatchMock).not.toHaveBeenCalled()
    expect(sendSpy).not.toHaveBeenCalled()

    const interactive = startAgentSessionRun({
      sessionId: 's',
      userParts: [text('interactive')],
      listeners: [listener('ui')],
      headless: false,
      requireIdle: { expectedAgentId: 'agent-1' }
    })
    await flush()
    expect(prepareDispatchMock).toHaveBeenCalledTimes(1)
    prepareResolvers.shift()!()
    await expect(interactive).resolves.toEqual({ mode: 'started' })
  })
})
