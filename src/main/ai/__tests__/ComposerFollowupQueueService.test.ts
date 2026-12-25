import path from 'node:path'

import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { BaseService } from '@main/core/lifecycle'
import type * as MainFileUtils from '@main/utils/file'
import { COMPOSER_FOLLOWUP_ACCEPTANCE_CACHE_KEY, COMPOSER_FOLLOWUPS_CACHE_KEY } from '@shared/ai/composerFollowups'
import type { ComposerQueuedMessagePayload } from '@shared/ai/transport'
import type { AbsoluteFilePath } from '@shared/types/file'

import { ComposerFollowupQueueService } from '../ComposerFollowupQueueService'

const agentWorkspace = vi.hoisted(() => ({ path: '/workspace', type: 'user' as 'user' | 'system' }))
const agentEnvironment = vi.hoisted(() => ({ current: null as { path: string } | null }))
const useWin32Paths = vi.hoisted(() => ({ enabled: false }))

vi.mock('@main/data/services/AgentSessionService', () => ({
  agentSessionService: { getById: vi.fn(() => ({ workspace: agentWorkspace, environment: agentEnvironment.current })) }
}))

vi.mock('@main/services/file', () => ({
  getMetadataByPath: vi.fn(async () => ({ kind: 'file', mime: 'text/plain', size: 4, mtimeMs: 1 }))
}))

vi.mock('@main/utils/file', async (importOriginal) => {
  const actual = await importOriginal<typeof MainFileUtils>()
  return {
    ...actual,
    isSameOrInside: vi.fn((candidate: string, container: string) => {
      if (!useWin32Paths.enabled) return actual.isSameOrInside(candidate, container)
      const a = path.win32.resolve(candidate).toLowerCase()
      const b = path.win32.resolve(container).toLowerCase()
      if (a === b) return true
      const rel = path.win32.relative(b, a)
      return rel.length > 0 && rel !== '..' && !rel.startsWith('..\\') && !path.win32.isAbsolute(rel)
    })
  }
})

const draft = { text: 'queued follow-up', tokens: [] }
const payload = (overrides: Partial<ComposerQueuedMessagePayload> = {}): ComposerQueuedMessagePayload => ({
  text: 'queued follow-up',
  userMessageParts: [{ type: 'text', text: 'queued follow-up' }],
  ...overrides
})

function createWindowManager() {
  const destroyed = new Set<(window: { id: string }) => void>()
  const released = new Set<(window: { id: string }) => void>()
  return {
    manager: {
      onWindowDestroyed: vi.fn((listener: (window: { id: string }) => void) => {
        destroyed.add(listener)
        return { dispose: () => destroyed.delete(listener) }
      }),
      onWindowReleasedToPool: vi.fn((listener: (window: { id: string }) => void) => {
        released.add(listener)
        return { dispose: () => released.delete(listener) }
      })
    },
    destroy(id: string) {
      for (const listener of destroyed) listener({ id })
    },
    release(id: string) {
      for (const listener of released) listener({ id })
    }
  }
}

describe('ComposerFollowupQueueService', () => {
  const topicId = 'topic-1'
  const cacheService = application.get('CacheService')
  let service: ComposerFollowupQueueService
  let dispatch: ReturnType<typeof vi.fn>
  let hasPendingSteerReply: ReturnType<typeof vi.fn>
  let windows: ReturnType<typeof createWindowManager>
  let statusListeners: Map<string, (value: unknown) => void>
  let createInternalEntry: ReturnType<typeof vi.fn>
  let deliveryKick: ReturnType<typeof vi.fn>

  beforeEach(() => {
    agentWorkspace.path = '/workspace'
    agentWorkspace.type = 'user'
    agentEnvironment.current = null
    useWin32Paths.enabled = false
    BaseService.resetInstances()
    MockMainCacheServiceUtils.resetMocks()
    MockApplicationUtils.resetServices()
    statusListeners = new Map()
    ;(cacheService.subscribeSharedChange as unknown as { mockImplementation(fn: unknown): void }).mockImplementation(
      (key: string, callback: (value: unknown) => void) => {
        statusListeners.set(key, callback)
        return vi.fn()
      }
    )

    dispatch = vi.fn(async () => ({ mode: 'started' }))
    createInternalEntry = vi.fn(async () => ({ id: 'entry-1' }))
    windows = createWindowManager()
    deliveryKick = vi.fn()
    MockApplicationUtils.setService('AgentSessionDeliveryService', { kick: deliveryKick })
    hasPendingSteerReply = vi.fn(() => false)
    MockApplicationUtils.setService('AiStreamManager', { dispatch, hasPendingSteerReply })
    MockApplicationUtils.setService('WindowManager', windows.manager)
    MockApplicationUtils.setService('FileManager', {
      createInternalEntry,
      getPhysicalPath: vi.fn(() => '/internal/entry-1.txt'),
      getMetadata: vi.fn(async () => ({ kind: 'file', mime: 'text/plain', size: 4, mtimeMs: 1 }))
    })
    service = new ComposerFollowupQueueService()
    ;(service as unknown as { onInit(): void }).onInit()
  })

  function completeTurn() {
    cacheService.setShared(`topic.stream.statuses.${topicId}`, {
      status: 'done',
      turnId: 'turn-1',
      activeExecutions: [],
      awaitingApprovalAnchors: [],
      lastCompletedAt: Date.now()
    })
    statusListeners.get(`topic.stream.statuses.${topicId}`)?.(
      cacheService.getShared(`topic.stream.statuses.${topicId}`)
    )
  }

  async function flush() {
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalled())
  }

  it('dispatches the queued head on done without depending on the holding window', async () => {
    const item = service.enqueue({ topicId, draft, payload: payload() })

    windows.destroy('owner-window')
    completeTurn()
    await flush()

    const [listener, request] = dispatch.mock.calls[0]
    expect(listener.isAlive()).toBe(false)
    expect(request).toMatchObject({
      trigger: 'submit-message',
      topicId,
      userMessageParts: [{ type: 'text', text: 'queued follow-up' }]
    })
    expect(cacheService.getShared(COMPOSER_FOLLOWUPS_CACHE_KEY(topicId))).toBeUndefined()
    expect(service.hasQueuedItems(topicId)).toBe(false)
    expect(item.id).toBeTruthy()
  })

  it('lets composer follow-ups own the next turn and wakes deliveries once they no longer block', () => {
    const agentTopicId = 'agent-session:agent-session-1'
    const item = service.enqueue({ topicId: agentTopicId, draft, payload: payload() })

    expect(service.hasRunnableItemsForSession('agent-session-1')).toBe(true)
    expect(deliveryKick).not.toHaveBeenCalled()

    service.setPaused(agentTopicId, true)
    expect(service.hasRunnableItemsForSession('agent-session-1')).toBe(false)
    expect(deliveryKick).toHaveBeenCalledWith('agent-session-1')

    deliveryKick.mockClear()
    service.remove(agentTopicId, item.id)
    expect(deliveryKick).toHaveBeenCalledWith('agent-session-1')
  })

  it('resolves concurrent cross-window edit and remove operations in main memory', () => {
    const item = service.enqueue({ topicId, draft, payload: payload() })

    expect(service.beginEdit(topicId, item.id, 'window-1')).toMatchObject({ id: item.id })
    expect(cacheService.getShared(COMPOSER_FOLLOWUPS_CACHE_KEY(topicId))?.items[0]).toMatchObject({
      id: item.id,
      editing: true
    })
    expect(service.beginEdit(topicId, item.id, 'window-2')).toBeNull()

    expect(service.remove(topicId, item.id)).toBe(true)
    expect(cacheService.getShared(COMPOSER_FOLLOWUPS_CACHE_KEY(topicId))).toBeUndefined()
  })

  it('retains the composer Default choice for editing but dispatches its captured effective effort', async () => {
    const item = service.enqueue({
      topicId,
      draft,
      payload: payload({ reasoningEffort: 'low', reasoningEffortSelection: 'default' })
    })
    expect(service.beginEdit(topicId, item.id, 'window-1')?.payload).toMatchObject({
      reasoningEffort: 'low',
      reasoningEffortSelection: 'default'
    })
    expect(service.releaseEdit(topicId, item.id, 'window-1')).toBe(true)
    await expect(service.send(topicId, item.id)).resolves.toBe(true)
    const [, request] = dispatch.mock.calls[0]
    expect(request.reasoningEffort).toBe('low')
    expect(request).not.toHaveProperty('reasoningEffortSelection')
  })

  it('continues successive queued turns from the accepted reply without moving other branches', async () => {
    const active = (parentAnchorId: string, fallbackParentAnchorId = 'question-a') =>
      payload({ chatTarget: { mode: 'active-path', parentAnchorId, fallbackParentAnchorId } })
    const enqueue = (value: ComposerQueuedMessagePayload) => service.enqueue({ topicId, draft, payload: value })
    const b = enqueue(active('reply-a'))
    const c = enqueue(active('reply-a'))
    const d = enqueue(active('reply-a'))
    const other = enqueue(active('reply-x', 'question-x'))
    const reserved = enqueue(payload({ chatTarget: { mode: 'reserved-branch', parentAnchorId: 'blank' } }))
    dispatch.mockImplementation(async (_listener, request) => {
      const id = request.parentAnchorId === 'reply-a' ? 'b' : request.parentAnchorId === 'reply-b' ? 'c' : 'd'
      return {
        mode: 'started',
        reservedMessages: [
          { id: `question-${id}`, role: 'user', parts: [] },
          { id: `reply-${id}-earlier`, role: 'assistant', parts: [], metadata: { parentId: `question-${id}` } },
          { id: `reply-${id}`, role: 'assistant', parts: [], metadata: { parentId: `question-${id}` } }
        ]
      }
    })
    for (const item of [b, c, d]) await expect(service.send(topicId, item.id)).resolves.toBe(true)
    expect(dispatch.mock.calls.map(([, request]) => request.parentAnchorId)).toEqual(['reply-a', 'reply-b', 'reply-c'])
    expect(
      cacheService
        .getShared(COMPOSER_FOLLOWUPS_CACHE_KEY(topicId))
        ?.items.map(({ id, payload }) => [id, payload.chatTarget?.parentAnchorId])
    ).toEqual([
      [other.id, 'reply-x'],
      [reserved.id, 'blank']
    ])
  })

  it('preserves the main-owned continuation when a window returns a stale edited payload', async () => {
    const original = payload({
      chatTarget: { mode: 'active-path', parentAnchorId: 'reply-a', fallbackParentAnchorId: 'question-a' }
    })
    const first = service.enqueue({ topicId, draft, payload: original })
    const held = service.enqueue({ topicId, draft, payload: original })
    const other = service.enqueue({ topicId, draft, payload: payload() })
    expect(service.beginEdit(topicId, held.id, 'window-1')).not.toBeNull()
    dispatch.mockResolvedValueOnce({
      mode: 'injected',
      submittedAssistantAnchorId: 'reply-b',
      reservedMessages: [{ id: 'question-b', role: 'user', parts: [] }]
    })
    await expect(service.send(topicId, first.id)).resolves.toBe(true)
    expect(service.beginEdit(topicId, other.id, 'window-1', { id: held.id, draft, payload: original })).not.toBeNull()
    expect(
      cacheService.getShared(COMPOSER_FOLLOWUPS_CACHE_KEY(topicId))?.items.find((item) => item.id === held.id)?.payload
        .chatTarget
    ).toEqual({ mode: 'active-path', parentAnchorId: 'reply-b', fallbackParentAnchorId: 'question-b' })
  })
  it('keeps the advanced target when a stale edited draft is requeued', async () => {
    const original = payload({ chatTarget: { mode: 'active-path', parentAnchorId: 'reply-a' } })
    const b = service.enqueue({ topicId, draft, payload: original })
    const c = service.enqueue({ topicId, draft, payload: original })
    expect(service.beginEdit(topicId, c.id, 'window-1')).not.toBeNull()
    dispatch.mockResolvedValueOnce({
      mode: 'injected',
      submittedAssistantAnchorId: 'reply-b',
      reservedMessages: [{ id: 'question-b', role: 'user', parts: [] }]
    })
    expect(await service.send(topicId, b.id)).toBe(true)
    const revised = service.enqueue({ topicId, draft, payload: original, consumeEditId: c.id }, 'window-1')
    expect(revised.payload.chatTarget).toEqual({
      mode: 'active-path',
      parentAnchorId: 'reply-b',
      fallbackParentAnchorId: 'question-b'
    })
    expect(cacheService.getShared(COMPOSER_FOLLOWUPS_CACHE_KEY(topicId))?.items.map((item) => item.id)).toEqual([
      revised.id
    ])
  })
  it('advances the target before automatically draining after pause and resume', async () => {
    const queued = payload({ chatTarget: { mode: 'active-path', parentAnchorId: 'reply-a' } })
    const b = service.enqueue({ topicId, draft, payload: queued })
    service.enqueue({ topicId, draft, payload: queued })
    dispatch.mockResolvedValueOnce({
      mode: 'started',
      reservedMessages: [
        { id: 'question-b', role: 'user', parts: [] },
        { id: 'reply-b', role: 'assistant', parts: [], metadata: { parentId: 'question-b' } }
      ]
    })
    expect(await service.send(topicId, b.id)).toBe(true)
    service.setPaused(topicId, true)
    completeTurn()
    expect(dispatch).toHaveBeenCalledTimes(1)
    service.setPaused(topicId, false)
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(2))
    expect(dispatch.mock.calls[1][1]).toMatchObject({
      parentAnchorId: 'reply-b',
      queuedFallbackParentAnchorId: 'question-b'
    })
  })

  it('does not serialize independent Agent queue submissions under the Chat guard', async () => {
    const agentTopicId = 'agent-session:agent-session-1'
    const first = service.enqueue({ topicId: agentTopicId, draft, payload: payload() })
    const second = service.enqueue({ topicId: agentTopicId, draft, payload: payload() })
    let finish: (value: { mode: 'injected' }) => void = () => {}
    dispatch.mockImplementationOnce(
      () =>
        new Promise<{ mode: 'injected' }>((resolve) => {
          finish = resolve
        })
    )
    const sending = service.send(agentTopicId, first.id)
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1))
    expect(await service.send(agentTopicId, second.id)).toBe(true)
    finish({ mode: 'injected' })
    expect(await sending).toBe(true)
    expect(dispatch).toHaveBeenCalledTimes(2)
  })
  it('keeps the next draft queued until its promised steer reply exists', async () => {
    const queued = payload({ chatTarget: { mode: 'active-path', parentAnchorId: 'reply-a' } })
    const b = service.enqueue({ topicId, draft, payload: queued })
    const c = service.enqueue({ topicId, draft, payload: queued })
    dispatch.mockResolvedValueOnce({
      mode: 'injected',
      submittedAssistantAnchorId: 'reply-b',
      reservedMessages: [{ id: 'question-b', role: 'user', parts: [] }]
    })
    expect(await service.send(topicId, b.id)).toBe(true)
    hasPendingSteerReply.mockImplementation((_topic, reply) => reply === 'reply-b')
    expect(await service.send(topicId, c.id)).toBe(false)
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(cacheService.getShared(COMPOSER_FOLLOWUPS_CACHE_KEY(topicId))?.paused).toBe(false)
    hasPendingSteerReply.mockReturnValue(false)
    expect(await service.send(topicId, c.id)).toBe(true)
    expect(dispatch.mock.calls[1][1]).toMatchObject({
      parentAnchorId: 'reply-b',
      queuedFallbackParentAnchorId: 'question-b'
    })
  })

  it('steers a queued item through the normal stream dispatch path', async () => {
    const item = service.enqueue({ topicId, draft, payload: payload() })

    await expect(service.send(topicId, item.id)).resolves.toBe(true)

    const [, request] = dispatch.mock.calls[0]
    expect(request).toMatchObject({ trigger: 'submit-message', topicId })
    expect(request.followUp).toBeUndefined()
  })

  it.each(['close', 'release'] as const)(
    'drains a completed turn when the edit hold is released by %s without another status change',
    async (releaseMode) => {
      const item = service.enqueue({ topicId, draft, payload: payload() })
      expect(service.beginEdit(topicId, item.id, 'window-1')).toMatchObject({ id: item.id })

      completeTurn()
      await Promise.resolve()
      expect(dispatch).not.toHaveBeenCalled()

      if (releaseMode === 'close') windows.destroy('window-1')
      else expect(service.releaseEdit(topicId, item.id, 'window-1')).toBe(true)

      await flush()
      expect(dispatch.mock.calls[0]?.[1]).toMatchObject({ topicId, trigger: 'submit-message' })
    }
  )

  it('rejects an unknown consumed edit before subscribing a queue record', () => {
    const subscriptions = statusListeners.size

    expect(() =>
      service.enqueue({ topicId, draft, payload: payload(), consumeEditId: 'missing-edit' }, 'window-1')
    ).toThrow('another window')

    expect(statusListeners.size, 'validation must happen before creating the queue record').toBe(subscriptions)
    expect(cacheService.getShared(COMPOSER_FOLLOWUPS_CACHE_KEY(topicId))).toBeUndefined()
  })

  it('consumes a held edit on successful requeue and preserves it when ownership validation fails', () => {
    const original = service.enqueue({ topicId, draft, payload: payload() })
    expect(service.beginEdit(topicId, original.id, 'window-1')).toMatchObject({ id: original.id })

    expect(() =>
      service.enqueue({ topicId, draft, payload: payload(), consumeEditId: original.id }, 'window-2')
    ).toThrow('another window')
    expect(cacheService.getShared(COMPOSER_FOLLOWUPS_CACHE_KEY(topicId))?.items).toHaveLength(1)
    expect(cacheService.getShared(COMPOSER_FOLLOWUPS_CACHE_KEY(topicId))?.items[0]).toMatchObject({
      id: original.id,
      editing: true
    })

    const revision = service.enqueue(
      {
        topicId,
        draft: { text: 'revision', tokens: [] },
        payload: payload({ text: 'revision' }),
        consumeEditId: original.id
      },
      'window-1'
    )
    const snapshot = cacheService.getShared(COMPOSER_FOLLOWUPS_CACHE_KEY(topicId))
    expect(snapshot?.items.map((item) => item.id)).toEqual([revision.id])
    expect(snapshot?.items[0]).not.toHaveProperty('editing')
  })

  it('consumes a held edit only when releaseEdit is marked consume', () => {
    const original = service.enqueue({ topicId, draft, payload: payload() })
    expect(service.beginEdit(topicId, original.id, 'window-1')).toMatchObject({ id: original.id })

    expect(service.releaseEdit(topicId, original.id, 'window-1', { consume: true })).toBe(true)
    expect(service.hasQueuedItems(topicId)).toBe(false)
    expect(cacheService.getShared(COMPOSER_FOLLOWUPS_CACHE_KEY(topicId))).toBeUndefined()
  })

  it('preserves a held edit when releaseEdit is not marked consume', () => {
    const original = service.enqueue({ topicId, draft, payload: payload() })
    expect(service.beginEdit(topicId, original.id, 'window-1')).toMatchObject({ id: original.id })

    expect(service.releaseEdit(topicId, original.id, 'window-1')).toBe(true)

    const items = cacheService.getShared(COMPOSER_FOLLOWUPS_CACHE_KEY(topicId))?.items
    expect(items).toEqual([expect.objectContaining({ id: original.id })])
    expect(items?.[0]).not.toHaveProperty('editing')
  })

  it('rejects a cross-window incoming edit before changing or unlocking the outgoing item', () => {
    const a = service.enqueue({ topicId, draft: { text: 'A', tokens: [] }, payload: payload({ text: 'A' }) })
    const b = service.enqueue({ topicId, draft: { text: 'B', tokens: [] }, payload: payload({ text: 'B' }) })
    expect(service.beginEdit(topicId, a.id, 'window-1')).toMatchObject({ id: a.id })
    expect(service.beginEdit(topicId, b.id, 'window-2')).toMatchObject({ id: b.id })

    const outgoing = {
      id: a.id,
      draft: { text: 'A edited', tokens: [] },
      payload: payload({ text: 'A edited' })
    }
    expect(service.beginEdit(topicId, b.id, 'window-1', outgoing)).toBeNull()

    expect(cacheService.getShared(COMPOSER_FOLLOWUPS_CACHE_KEY(topicId))?.items).toEqual([
      expect.objectContaining({ id: a.id, editing: true, draft: expect.objectContaining({ text: 'A' }) }),
      expect.objectContaining({ id: b.id, editing: true, draft: expect.objectContaining({ text: 'B' }) })
    ])
  })

  it('publishes an acceptance acknowledgement keyed to the dispatched queue item', async () => {
    const item = service.enqueue({ topicId, draft, payload: payload() })

    await expect(service.send(topicId, item.id)).resolves.toBe(true)

    expect(cacheService.getShared(COMPOSER_FOLLOWUP_ACCEPTANCE_CACHE_KEY(item.id))).toMatchObject({
      acceptedAt: expect.any(Number)
    })
  })

  it.each([
    ['user', false],
    ['system', true]
  ] as const)('uses a direct workspace file reference only for a %s workspace', async (workspaceType, copied) => {
    agentWorkspace.type = workspaceType
    const agentTopicId = 'agent-session:session-1'
    const path = '/workspace/system.txt' as AbsoluteFilePath
    const item = service.enqueue({
      topicId: agentTopicId,
      draft,
      payload: payload({
        attachments: [
          {
            fileTokenSourceId: 'source-1',
            path,
            name: 'system.txt',
            origin_name: 'system.txt',
            ext: '.txt',
            size: 4,
            type: 'document'
          }
        ]
      })
    })

    await expect(service.send(agentTopicId, item.id)).resolves.toBe(true)

    expect(createInternalEntry.mock.calls.some(([input]) => input.source === 'path' && input.path === path)).toBe(
      copied
    )
    const [, request] = dispatch.mock.calls[0]
    expect(request.userMessageParts.at(-1)).toMatchObject(
      copied ? { filename: 'system.txt' } : { url: 'file:///workspace/system.txt', filename: 'system.txt' }
    )
  })

  it('uses a direct file reference for files inside the bound workspace environment', async () => {
    agentWorkspace.type = 'user'
    agentEnvironment.current = { path: '/worktrees/session-env' }
    const agentTopicId = 'agent-session:session-1'
    const envFilePath = '/worktrees/session-env/src/index.ts' as AbsoluteFilePath
    const item = service.enqueue({
      topicId: agentTopicId,
      draft,
      payload: payload({
        attachments: [
          {
            fileTokenSourceId: 'source-env',
            path: envFilePath,
            name: 'index.ts',
            origin_name: 'index.ts',
            ext: '.ts',
            size: 12,
            type: 'document'
          }
        ]
      })
    })

    await expect(service.send(agentTopicId, item.id)).resolves.toBe(true)

    expect(createInternalEntry).not.toHaveBeenCalled()
    const [, request] = dispatch.mock.calls[0]
    expect(request.userMessageParts.at(-1)).toMatchObject({
      type: 'file',
      url: 'file:///worktrees/session-env/src/index.ts',
      filename: 'index.ts',
      providerMetadata: {
        cherry: {
          fileTokenSourceId: 'source-env',
          originalPath: envFilePath
        }
      }
    })
    expect(request.userMessageParts.at(-1)?.providerMetadata?.cherry?.fileEntryId).toBeUndefined()
  })

  it('internalizes parent-workspace files outside the bound workspace environment', async () => {
    agentWorkspace.type = 'user'
    agentEnvironment.current = { path: '/worktrees/session-env' }
    const agentTopicId = 'agent-session:session-1'
    const parentFilePath = '/workspace/parent.txt' as AbsoluteFilePath
    const item = service.enqueue({
      topicId: agentTopicId,
      draft,
      payload: payload({
        attachments: [
          {
            fileTokenSourceId: 'source-parent',
            path: parentFilePath,
            name: 'parent.txt',
            origin_name: 'parent.txt',
            ext: '.txt',
            size: 8,
            type: 'document'
          }
        ]
      })
    })

    await expect(service.send(agentTopicId, item.id)).resolves.toBe(true)

    expect(createInternalEntry).toHaveBeenCalledWith({
      source: 'path',
      path: parentFilePath,
      cleanupPolicy: 'delete_when_unreferenced'
    })
    const [, request] = dispatch.mock.calls[0]
    expect(request.userMessageParts.at(-1)).toMatchObject({
      type: 'file',
      url: 'file:///internal/entry-1.txt',
      filename: 'parent.txt',
      providerMetadata: {
        cherry: {
          fileEntryId: 'entry-1',
          fileTokenSourceId: 'source-parent',
          originalPath: parentFilePath
        }
      }
    })
  })

  it('internalizes files when a system workspace carries an environment path', async () => {
    agentWorkspace.type = 'system'
    agentEnvironment.current = { path: '/worktrees/session-env' }
    const agentTopicId = 'agent-session:session-1'
    const envFilePath = '/worktrees/session-env/notes.txt' as AbsoluteFilePath
    const item = service.enqueue({
      topicId: agentTopicId,
      draft,
      payload: payload({
        attachments: [
          {
            fileTokenSourceId: 'source-system-env',
            path: envFilePath,
            name: 'notes.txt',
            origin_name: 'notes.txt',
            ext: '.txt',
            size: 4,
            type: 'document'
          }
        ]
      })
    })

    await expect(service.send(agentTopicId, item.id)).resolves.toBe(true)

    expect(createInternalEntry).toHaveBeenCalledWith({
      source: 'path',
      path: envFilePath,
      cleanupPolicy: 'delete_when_unreferenced'
    })
  })

  it('internalizes Windows UNC environment attachments via managed copy without pausing the queue', async () => {
    useWin32Paths.enabled = true
    agentWorkspace.path = 'C:\\workspace'
    agentWorkspace.type = 'user'
    agentEnvironment.current = { path: '\\\\server\\share\\session-env' }
    const agentTopicId = 'agent-session:session-1'
    const uncFilePath = '\\\\server\\share\\session-env\\notes.txt' as AbsoluteFilePath
    const item = service.enqueue({
      topicId: agentTopicId,
      draft,
      payload: payload({
        attachments: [
          {
            fileTokenSourceId: 'source-unc',
            path: uncFilePath,
            name: 'notes.txt',
            origin_name: 'notes.txt',
            ext: '.txt',
            size: 4,
            type: 'document'
          }
        ]
      })
    })

    await expect(service.send(agentTopicId, item.id)).resolves.toBe(true)

    expect(createInternalEntry).toHaveBeenCalledWith({
      source: 'path',
      path: uncFilePath,
      cleanupPolicy: 'delete_when_unreferenced'
    })
    const [, request] = dispatch.mock.calls[0]
    expect(request.userMessageParts.at(-1)).toMatchObject({
      type: 'file',
      url: 'file:///internal/entry-1.txt',
      filename: 'notes.txt',
      providerMetadata: {
        cherry: {
          fileEntryId: 'entry-1',
          fileTokenSourceId: 'source-unc',
          originalPath: uncFilePath
        }
      }
    })
    expect(service.hasQueuedItems(agentTopicId)).toBe(false)
    expect(cacheService.getShared(COMPOSER_FOLLOWUPS_CACHE_KEY(agentTopicId))).toBeUndefined()
  })

  it('internalizes forward-slash UNC environment attachments instead of collapsing leading slashes', async () => {
    agentWorkspace.type = 'user'
    agentEnvironment.current = { path: '//server/share/session-env' }
    const agentTopicId = 'agent-session:session-1'
    const uncFilePath = '//server/share/session-env/notes.txt' as AbsoluteFilePath
    const item = service.enqueue({
      topicId: agentTopicId,
      draft,
      payload: payload({
        attachments: [
          {
            fileTokenSourceId: 'source-unc-slash',
            path: uncFilePath,
            name: 'notes.txt',
            origin_name: 'notes.txt',
            ext: '.txt',
            size: 4,
            type: 'document'
          }
        ]
      })
    })

    await expect(service.send(agentTopicId, item.id)).resolves.toBe(true)

    expect(createInternalEntry).toHaveBeenCalledWith({
      source: 'path',
      path: uncFilePath,
      cleanupPolicy: 'delete_when_unreferenced'
    })
    expect(service.hasQueuedItems(agentTopicId)).toBe(false)
  })

  it('materializes attachment bytes in main when dispatching a queued draft', async () => {
    const item = service.enqueue({
      topicId,
      draft,
      payload: payload({
        attachments: [
          {
            fileTokenSourceId: 'source-1',
            data: Uint8Array.from([1, 2, 3]),
            name: 'notes.txt',
            origin_name: 'notes.txt',
            ext: '.txt',
            size: 3,
            type: 'document'
          }
        ]
      })
    })

    await expect(service.send(topicId, item.id)).resolves.toBe(true)

    expect(createInternalEntry).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'bytes', name: 'notes.txt', cleanupPolicy: 'delete_when_unreferenced' })
    )
    const [, request] = dispatch.mock.calls[0]
    expect(request.userMessageParts.at(-1)).toMatchObject({
      type: 'file',
      url: 'file:///internal/entry-1.txt',
      mediaType: 'text/plain',
      filename: 'notes.txt'
    })
  })

  it('does not drain a second queued item while the head item is still preparing attachments', async () => {
    let resolveEntry!: (entry: { id: string }) => void
    createInternalEntry.mockImplementationOnce(
      () =>
        new Promise<{ id: string }>((resolve) => {
          resolveEntry = resolve
        })
    )

    const first = service.enqueue({
      topicId,
      draft: { text: 'first with attachment', tokens: [] },
      payload: payload({
        text: 'first with attachment',
        userMessageParts: [{ type: 'text', text: 'first with attachment' }],
        attachments: [
          {
            fileTokenSourceId: 'source-1',
            data: Uint8Array.from([1, 2, 3]),
            name: 'notes.txt',
            origin_name: 'notes.txt',
            ext: '.txt',
            size: 3,
            type: 'document'
          }
        ]
      })
    })
    const second = service.enqueue({
      topicId,
      draft: { text: 'second plain text', tokens: [] },
      payload: payload({
        text: 'second plain text',
        userMessageParts: [{ type: 'text', text: 'second plain text' }]
      })
    })

    completeTurn()
    await vi.waitFor(() => expect(createInternalEntry).toHaveBeenCalledTimes(1))

    // Enqueuing a third follow-up while `first` is preparing attachments triggers maybeDrain
    // before the stream status leaves `done`.
    const third = service.enqueue({
      topicId,
      draft: { text: 'third', tokens: [] },
      payload: payload({ text: 'third', userMessageParts: [{ type: 'text', text: 'third' }] })
    })
    await Promise.resolve()

    expect(dispatch).not.toHaveBeenCalled()

    resolveEntry({ id: 'entry-1' })
    await flush()

    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(dispatch.mock.calls[0]?.[1]).toMatchObject({
      topicId,
      userMessageParts: [
        { type: 'text', text: 'first with attachment' },
        expect.objectContaining({ type: 'file', filename: 'notes.txt' })
      ]
    })

    const snapshot = cacheService.getShared(COMPOSER_FOLLOWUPS_CACHE_KEY(topicId))
    expect(snapshot?.paused).toBe(false)
    expect(snapshot?.items.map((item) => item.id)).toEqual([second.id, third.id])
    expect(first.id).toBeTruthy()
  })

  it('does not double-dispatch or spuriously pause when a drain trigger arrives during an in-flight dispatch', async () => {
    let resolveDispatch!: (response: { mode: 'started' }) => void
    dispatch.mockImplementationOnce(
      () =>
        new Promise<{ mode: 'started' }>((resolve) => {
          resolveDispatch = resolve
        })
    )
    dispatch.mockImplementationOnce(async () => ({ mode: 'blocked' }))

    const first = service.enqueue({
      topicId,
      draft: { text: 'first', tokens: [] },
      payload: payload({ text: 'first', userMessageParts: [{ type: 'text', text: 'first' }] })
    })
    const second = service.enqueue({
      topicId,
      draft: { text: 'second', tokens: [] },
      payload: payload({ text: 'second', userMessageParts: [{ type: 'text', text: 'second' }] })
    })

    completeTurn()
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1))

    const third = service.enqueue({
      topicId,
      draft: { text: 'third', tokens: [] },
      payload: payload({ text: 'third', userMessageParts: [{ type: 'text', text: 'third' }] })
    })
    await Promise.resolve()

    expect(dispatch).toHaveBeenCalledTimes(1)

    resolveDispatch({ mode: 'started' })
    await vi.waitFor(() => {
      const snapshot = cacheService.getShared(COMPOSER_FOLLOWUPS_CACHE_KEY(topicId))
      expect(snapshot?.items.map((item) => item.id)).toEqual([second.id, third.id])
    })

    expect(cacheService.getShared(COMPOSER_FOLLOWUPS_CACHE_KEY(topicId))?.paused).toBe(false)
    expect(first.id).toBeTruthy()
  })

  it('refuses to remove a queued item while its dispatch is already in flight', async () => {
    let resolveEntry!: (entry: { id: string }) => void
    createInternalEntry.mockImplementationOnce(
      () =>
        new Promise<{ id: string }>((resolve) => {
          resolveEntry = resolve
        })
    )

    const first = service.enqueue({
      topicId,
      draft: { text: 'first', tokens: [] },
      payload: payload({
        text: 'first',
        userMessageParts: [{ type: 'text', text: 'first' }],
        attachments: [
          {
            fileTokenSourceId: 'source-1',
            data: Uint8Array.from([1, 2, 3]),
            name: 'notes.txt',
            origin_name: 'notes.txt',
            ext: '.txt',
            size: 3,
            type: 'document'
          }
        ]
      })
    })

    completeTurn()
    await vi.waitFor(() => expect(createInternalEntry).toHaveBeenCalledTimes(1))

    expect(service.remove(topicId, first.id)).toBe(false)
    expect(cacheService.getShared(COMPOSER_FOLLOWUPS_CACHE_KEY(topicId))?.items).toEqual([
      expect.objectContaining({ id: first.id, sending: true })
    ])

    const second = service.enqueue({
      topicId,
      draft: { text: 'second', tokens: [] },
      payload: payload({ text: 'second', userMessageParts: [{ type: 'text', text: 'second' }] })
    })
    await Promise.resolve()
    expect(dispatch).not.toHaveBeenCalled()

    resolveEntry({ id: 'entry-1' })
    await flush()

    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(cacheService.getShared(COMPOSER_FOLLOWUPS_CACHE_KEY(topicId))?.items.map((item) => item.id)).toEqual([
      second.id
    ])
  })
})
