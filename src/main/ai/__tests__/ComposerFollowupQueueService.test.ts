import path from 'node:path'

import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { BaseService } from '@main/core/lifecycle'
import { getMetadataByPath } from '@main/services/file'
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
    MockApplicationUtils.setService('AiStreamManager', { dispatch })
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

  it('tracks monotonic queueRevision across empty cycles and per-item revisions with CAS updateItem', async () => {
    expect(service.getSnapshot(topicId)).toEqual({ items: [], paused: false, queueRevision: 0 })

    const first = service.enqueue({ topicId, draft: { text: 'v0', tokens: [] }, payload: payload({ text: 'v0' }) })
    expect(first.revision).toBe(0)
    const rev1 = service.getSnapshot(topicId).queueRevision
    expect(rev1).toBe(1)

    // Stale expectedRevision is rejected without mutating.
    expect(
      service.updateItem(topicId, first.id, 99, { text: 'stale', tokens: [] }, payload({ text: 'stale' }))
    ).toBeNull()
    expect(service.getSnapshot(topicId).queueRevision).toBe(rev1)

    // Matching expectedRevision succeeds and bumps both item.revision and queueRevision.
    const updated = service.updateItem(
      topicId,
      first.id,
      0,
      { text: 'v1', tokens: [] },
      payload({ text: 'v1', userMessageParts: [{ type: 'text', text: 'v1' }] })
    )
    expect(updated).toMatchObject({ id: first.id, revision: 1, draft: { text: 'v1' } })
    const rev2 = service.getSnapshot(topicId).queueRevision
    expect(rev2).toBeGreaterThan(rev1)

    // Rejects updateItem while held by a Desktop editor.
    expect(service.beginEdit(topicId, first.id, 'window-1')).not.toBeNull()
    expect(service.updateItem(topicId, first.id, 1, { text: 'v2', tokens: [] }, payload({ text: 'v2' }))).toBeNull()
    expect(service.releaseEdit(topicId, first.id, 'window-1')).toBe(true)

    // Stale expectedQueueRevision / expectedRevision guards on setPaused, remove, send.
    const currentQueueRev = service.getSnapshot(topicId).queueRevision
    expect(service.setPaused(topicId, true, { expectedQueueRevision: currentQueueRev - 1 })).toBe(false)
    expect(service.setPaused(topicId, true, { expectedQueueRevision: currentQueueRev })).toBe(true)
    expect(service.remove(topicId, first.id, { expectedRevision: 0 })).toBe(false)
    await expect(service.send(topicId, first.id, { expectedRevision: 0 })).resolves.toBe(false)

    // Removing the last item still advances queueRevision monotonically.
    const revBeforeEmpty = service.getSnapshot(topicId).queueRevision
    expect(service.remove(topicId, first.id, { expectedRevision: 1 })).toBe(true)
    const emptySnapshot = service.getSnapshot(topicId)
    expect(emptySnapshot.items).toEqual([])
    expect(emptySnapshot.queueRevision).toBeGreaterThan(revBeforeEmpty)

    // Re-enqueueing after empty continues monotonically rather than resetting.
    service.enqueue({ topicId, draft: { text: 'again', tokens: [] }, payload: payload({ text: 'again' }) })
    expect(service.getSnapshot(topicId).queueRevision).toBeGreaterThan(emptySnapshot.queueRevision)
  })

  it('rejects updateItem while an item is currently sending', async () => {
    let resolveDispatch!: (response: { mode: 'started' }) => void
    dispatch.mockImplementationOnce(
      () =>
        new Promise<{ mode: 'started' }>((resolve) => {
          resolveDispatch = resolve
        })
    )
    const item = service.enqueue({ topicId, draft, payload: payload() })
    const sending = service.send(topicId, item.id, { expectedRevision: 0 })

    expect(service.getSnapshot(topicId).items[0]).toMatchObject({ id: item.id, sending: true })
    expect(service.updateItem(topicId, item.id, 0, { text: 'race', tokens: [] }, payload({ text: 'race' }))).toBeNull()

    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1))
    resolveDispatch({ mode: 'started' })
    await expect(sending).resolves.toBe(true)
  })

  it('retains pre-published FileManager temporary entries until dispatch persists, drop, remove, or stop', async () => {
    const disposed = new Map<string, number>()
    const retainTemporaryEntry = vi.fn((id: string) => ({
      dispose: vi.fn(() => {
        disposed.set(id, (disposed.get(id) ?? 0) + 1)
      })
    }))
    MockApplicationUtils.setService('FileManager', {
      createInternalEntry,
      getPhysicalPath: vi.fn(() => '/internal/entry-1.txt'),
      getMetadata: vi.fn(async () => ({ kind: 'file', mime: 'text/plain', size: 4, mtimeMs: 1 })),
      retainTemporaryEntry
    })

    const filePart = (entryId: string) => ({
      type: 'file' as const,
      url: `file:///internal/${entryId}.png`,
      mediaType: 'image/png',
      filename: `${entryId}.png`,
      providerMetadata: { cherry: { fileEntryId: entryId } }
    })

    // 1. Enqueue retains entry-a.
    const itemA = service.enqueue({
      topicId,
      draft: { text: 'with file', tokens: [] },
      payload: payload({
        text: 'with file',
        userMessageParts: [{ type: 'text', text: 'with file' }, filePart('entry-a')]
      })
    })
    expect(retainTemporaryEntry).toHaveBeenCalledWith('entry-a')
    expect(disposed.get('entry-a')).toBeUndefined()

    // 2. updateItem keeps entry-a without re-acquiring, adds entry-b, then later drops entry-a.
    const edited1 = service.updateItem(
      topicId,
      itemA.id,
      0,
      { text: 'two files', tokens: [] },
      payload({
        text: 'two files',
        userMessageParts: [{ type: 'text', text: 'two files' }, filePart('entry-a'), filePart('entry-b')]
      })
    )
    expect(edited1?.revision).toBe(1)
    expect(retainTemporaryEntry).toHaveBeenCalledTimes(2)
    expect(retainTemporaryEntry).toHaveBeenLastCalledWith('entry-b')
    expect(disposed.get('entry-a')).toBeUndefined()

    const edited2 = service.updateItem(
      topicId,
      itemA.id,
      1,
      { text: 'only b', tokens: [] },
      payload({
        text: 'only b',
        userMessageParts: [{ type: 'text', text: 'only b' }, filePart('entry-b')]
      })
    )
    expect(edited2?.revision).toBe(2)
    expect(disposed.get('entry-a')).toBe(1)
    expect(disposed.get('entry-b')).toBeUndefined()

    // 3. Failed dispatch keeps entry-b retained; successful dispatch disposes entry-b afterwards.
    dispatch.mockResolvedValueOnce({ mode: 'blocked' })
    await expect(service.send(topicId, itemA.id, { expectedRevision: 2 })).resolves.toBe(false)
    expect(disposed.get('entry-b')).toBeUndefined()

    dispatch.mockResolvedValueOnce({ mode: 'started' })
    await expect(service.send(topicId, itemA.id, { expectedRevision: 2 })).resolves.toBe(true)
    expect(disposed.get('entry-b')).toBe(1)

    // 4. remove disposes entry-c.
    const itemC = service.enqueue({
      topicId,
      draft: { text: 'c', tokens: [] },
      payload: payload({ text: 'c', userMessageParts: [filePart('entry-c')] })
    })
    expect(service.remove(topicId, itemC.id)).toBe(true)
    expect(disposed.get('entry-c')).toBe(1)

    // 5. Service stop disposes remaining entry-d.
    service.enqueue({
      topicId,
      draft: { text: 'd', tokens: [] },
      payload: payload({ text: 'd', userMessageParts: [filePart('entry-d')] })
    })
    expect(disposed.get('entry-d')).toBeUndefined()
    ;(service as unknown as { onStop(): void }).onStop()
    expect(disposed.get('entry-d')).toBe(1)
  })

  it('retains and dispatches prePublishedPart attachments and forwards execution fence options without pausing', async () => {
    const disposed = new Map<string, number>()
    const retainTemporaryEntry = vi.fn((id: string) => ({
      dispose: vi.fn(() => {
        disposed.set(id, (disposed.get(id) ?? 0) + 1)
      })
    }))
    MockApplicationUtils.setService('FileManager', {
      createInternalEntry,
      getPhysicalPath: vi.fn(() => '/internal/entry-1.txt'),
      getMetadata: vi.fn(async () => ({ kind: 'file', mime: 'text/plain', size: 4, mtimeMs: 1 })),
      retainTemporaryEntry
    })

    const prePart = {
      type: 'file' as const,
      url: 'file:///internal/pre-1.txt',
      mediaType: 'text/plain',
      filename: 'pre.txt',
      providerMetadata: { cherry: { fileEntryId: 'pre-1' } }
    }
    const item = service.enqueue({
      topicId,
      userMessageId: 'preassigned-msg-1',
      draft: {
        text: 'remote file',
        tokens: [{ id: 'file:remote-pre-1', kind: 'file', label: 'pre.txt', index: 0, textOffset: 11 }]
      },
      payload: payload({
        text: 'remote file',
        userMessageParts: [{ type: 'text', text: 'remote file' }],
        attachments: [
          {
            fileTokenSourceId: 'remote-pre-1',
            previewUrl: prePart.url,
            name: 'pre.txt',
            origin_name: 'pre.txt',
            ext: '.txt',
            size: 4,
            type: 'document',
            prePublishedPart: prePart
          }
        ]
      })
    })
    expect(retainTemporaryEntry).toHaveBeenCalledWith('pre-1')

    // A blocked fenced steer must NOT pause the queue and must keep the item + retention intact.
    const verifyExecution = vi.fn(() => false)
    dispatch.mockResolvedValueOnce({ mode: 'blocked', reason: 'busy' })
    await expect(
      service.send(topicId, item.id, {
        expectedRevision: 0,
        requireBusy: true,
        requireNativeSteer: true,
        expectedTurnId: 'turn-1',
        verifyExecution
      })
    ).resolves.toBe(false)
    expect(service.getSnapshot(topicId).paused).toBe(false)
    expect(service.getSnapshot(topicId).items).toHaveLength(1)
    expect(disposed.get('pre-1')).toBeUndefined()
    expect(dispatch.mock.calls[0]?.[1]).toMatchObject({
      userMessageId: 'preassigned-msg-1',
      requireBusy: true,
      requireNativeSteer: true,
      expectedTurnId: 'turn-1',
      verifyExecution
    })

    // A successful dispatch reuses prePublishedPart verbatim without createInternalEntry and disposes retention.
    dispatch.mockResolvedValueOnce({ mode: 'started' })
    await expect(service.send(topicId, item.id, { expectedRevision: 0, requireBusy: true })).resolves.toBe(true)
    expect(createInternalEntry).not.toHaveBeenCalled()
    expect(dispatch.mock.calls[1]?.[1].userMessageParts).toEqual([{ type: 'text', text: 'remote file' }, prePart])
    expect(disposed.get('pre-1')).toBe(1)
  })

  it('rejects untrusted or tampered prePublishedPart attachments over renderer IPC while allowing untampered round-trips', () => {
    const retainTemporaryEntry = vi.fn((_id: string) => ({ dispose: vi.fn() }))
    MockApplicationUtils.setService('FileManager', {
      createInternalEntry,
      getPhysicalPath: vi.fn(() => '/internal/pre-1.txt'),
      getMetadata: vi.fn(async () => ({ kind: 'file', mime: 'text/plain', size: 4, mtimeMs: 1 })),
      retainTemporaryEntry
    })

    const trustedPart = {
      type: 'file' as const,
      url: 'file:///internal/pre-1.txt',
      mediaType: 'text/plain',
      filename: 'pre.txt',
      providerMetadata: { cherry: { fileEntryId: 'pre-1' } }
    }
    const forgedPart = {
      type: 'file' as const,
      url: 'file:///etc/passwd',
      mediaType: 'text/plain',
      filename: 'passwd'
    }
    const remoteAttachment = {
      fileTokenSourceId: 'remote-pre-1',
      previewUrl: trustedPart.url,
      name: 'pre.txt',
      origin_name: 'pre.txt',
      ext: '.txt',
      size: 4,
      type: 'document' as const,
      prePublishedPart: trustedPart
    }

    // 1. Fresh renderer enqueue cannot inject any prePublishedPart.
    expect(() =>
      service.enqueue(
        {
          topicId,
          draft: { text: 'forged', tokens: [] },
          payload: payload({ text: 'forged', attachments: [{ ...remoteAttachment, prePublishedPart: forgedPart }] })
        },
        'window-1'
      )
    ).toThrow('Untrusted prePublishedPart')

    // 2. Main-enqueued item with trustedPart can be round-tripped untouched during a Desktop edit,
    //    but tampering with its prePublishedPart is rejected on both enqueue(consumeEditId) and beginEdit(outgoing).
    const first = service.enqueue({
      topicId,
      draft: { text: 'remote', tokens: [] },
      payload: payload({ text: 'remote', attachments: [remoteAttachment] })
    })
    const second = service.enqueue({
      topicId,
      draft: { text: 'second', tokens: [] },
      payload: payload({ text: 'second' })
    })
    expect(service.beginEdit(topicId, first.id, 'window-1')).not.toBeNull()

    expect(() =>
      service.enqueue(
        {
          topicId,
          consumeEditId: first.id,
          draft: { text: 'tampered', tokens: [] },
          payload: payload({ text: 'tampered', attachments: [{ ...remoteAttachment, prePublishedPart: forgedPart }] })
        },
        'window-1'
      )
    ).toThrow('Untrusted prePublishedPart')

    expect(
      service.beginEdit(topicId, second.id, 'window-1', {
        id: first.id,
        draft: { text: 'tampered outgoing', tokens: [] },
        payload: payload({
          text: 'tampered outgoing',
          attachments: [{ ...remoteAttachment, prePublishedPart: forgedPart }]
        })
      })
    ).toBeNull()

    // Untampered round-trip succeeds.
    const edited = service.enqueue(
      {
        topicId,
        consumeEditId: first.id,
        draft: { text: 'edited cleanly', tokens: [] },
        payload: payload({ text: 'edited cleanly', attachments: [remoteAttachment] })
      },
      'window-1'
    )
    expect(edited.payload.attachments?.[0]?.prePublishedPart).toEqual(trustedPart)
  })

  it('forwards explicit steer config overrides and re-kicks auto-drain after a failed fenced steer races turn completion', async () => {
    let resolveBlockedSteer!: (response: { mode: 'blocked' }) => void
    dispatch
      .mockImplementationOnce(
        () =>
          new Promise<{ mode: 'blocked' }>((resolve) => {
            resolveBlockedSteer = resolve
          })
      )
      .mockResolvedValueOnce({ mode: 'started' })

    const item = service.enqueue({
      topicId,
      draft: { text: 'steer me', tokens: [] },
      payload: payload({ text: 'steer me', reasoningEffort: 'low', serviceTier: 'standard' })
    })

    const steerPromise = service.send(topicId, item.id, {
      expectedRevision: 0,
      requireBusy: true,
      requireNativeSteer: true,
      expectedTurnId: 'turn-1',
      reasoningEffort: 'high',
      serviceTier: 'flex',
      fastMode: true
    })

    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1))
    expect(dispatch.mock.calls[0][1]).toMatchObject({
      requireBusy: true,
      requireNativeSteer: true,
      expectedTurnId: 'turn-1',
      reasoningEffort: 'high',
      serviceTier: 'flex',
      fastMode: true
    })

    // Turn finishes while strict steer is still in flight; maybeDrain is blocked by sendingIds.
    completeTurn()
    await Promise.resolve()
    expect(dispatch).toHaveBeenCalledTimes(1)

    // Strict steer fails because the turn ended; finally clears sendingIds and re-kicks maybeDrain.
    resolveBlockedSteer({ mode: 'blocked' })
    await expect(steerPromise).resolves.toBe(false)
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(2))
    expect(dispatch.mock.calls[1][1]).not.toHaveProperty('requireBusy')
    expect(service.getSnapshot(topicId).items).toEqual([])
  })

  describe('empty and unavailable queued attachments (#31425)', () => {
    it('blocks dispatch and pauses queue when a Chat PDF is truncated to 0 bytes, then dispatches once restored', async () => {
      const pdfAttachment = {
        fileTokenSourceId: 'queued-pdf',
        path: '/tmp/queued-31425.pdf' as AbsoluteFilePath,
        name: 'queued-31425.pdf',
        origin_name: 'queued-31425.pdf',
        ext: '.pdf',
        size: 24,
        type: 'document' as const
      }
      const item = service.enqueue({
        topicId,
        draft: { text: 'read pdf', tokens: [] },
        payload: payload({ text: 'read pdf', attachments: [pdfAttachment] })
      })

      vi.mocked(getMetadataByPath).mockResolvedValueOnce({
        kind: 'file',
        mime: 'application/pdf',
        size: 0,
        mtimeMs: 2
      })
      await expect(service.send(topicId, item.id)).resolves.toBe(false)
      expect(createInternalEntry).not.toHaveBeenCalled()
      expect(dispatch).not.toHaveBeenCalled()
      expect(service.getSnapshot(topicId).items.map((entry) => entry.id)).toContain(item.id)
      expect(service.getSnapshot(topicId).paused).toBe(true)

      vi.mocked(getMetadataByPath).mockResolvedValueOnce({
        kind: 'file',
        mime: 'application/pdf',
        size: 24,
        mtimeMs: 3
      })
      vi.mocked(application.get('FileManager').getMetadata).mockResolvedValueOnce({
        kind: 'file',
        mime: 'application/pdf',
        size: 24,
        mtimeMs: 3
      })
      await expect(service.send(topicId, item.id)).resolves.toBe(true)
      expect(createInternalEntry).toHaveBeenCalledTimes(1)
      expect(dispatch).toHaveBeenCalledTimes(1)
      expect(service.getSnapshot(topicId).items).toEqual([])
    })

    it('blocks dispatch and pauses queue when a Chat PDF is deleted before dispatch', async () => {
      const pdfAttachment = {
        fileTokenSourceId: 'deleted-pdf',
        path: '/tmp/deleted-31425.pdf' as AbsoluteFilePath,
        name: 'deleted-31425.pdf',
        origin_name: 'deleted-31425.pdf',
        ext: '.pdf',
        size: 24,
        type: 'document' as const
      }
      const item = service.enqueue({
        topicId,
        draft: { text: 'read deleted pdf', tokens: [] },
        payload: payload({ text: 'read deleted pdf', attachments: [pdfAttachment] })
      })

      vi.mocked(getMetadataByPath).mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
      await expect(service.send(topicId, item.id)).resolves.toBe(false)
      expect(createInternalEntry).not.toHaveBeenCalled()
      expect(dispatch).not.toHaveBeenCalled()
      expect(service.getSnapshot(topicId).items.map((entry) => entry.id)).toContain(item.id)
      expect(service.getSnapshot(topicId).paused).toBe(true)
    })

    it('blocks dispatch and pauses queue for empty in-memory binary attachment bytes in a Chat topic', async () => {
      const emptyImage = {
        fileTokenSourceId: 'empty-image',
        name: 'empty.png',
        origin_name: 'empty.png',
        ext: '.png',
        size: 0,
        type: 'image' as const,
        data: new Uint8Array(0)
      }
      const item = service.enqueue({
        topicId,
        draft: { text: 'see image', tokens: [] },
        payload: payload({ text: 'see image', attachments: [emptyImage] })
      })

      await expect(service.send(topicId, item.id)).resolves.toBe(false)
      expect(createInternalEntry).not.toHaveBeenCalled()
      expect(dispatch).not.toHaveBeenCalled()
      expect(service.getSnapshot(topicId).items.map((entry) => entry.id)).toContain(item.id)
      expect(service.getSnapshot(topicId).paused).toBe(true)
    })

    it('still dispatches a 0-byte .txt file in a Chat topic', async () => {
      const emptyTxt = {
        fileTokenSourceId: 'empty-txt',
        path: '/tmp/empty.txt' as AbsoluteFilePath,
        name: 'empty.txt',
        origin_name: 'empty.txt',
        ext: '.txt',
        size: 0,
        type: 'text' as const
      }
      const item = service.enqueue({
        topicId,
        draft: { text: 'read txt', tokens: [] },
        payload: payload({ text: 'read txt', attachments: [emptyTxt] })
      })

      vi.mocked(getMetadataByPath).mockResolvedValueOnce({
        kind: 'file',
        mime: 'text/plain',
        size: 0,
        mtimeMs: 1
      })
      vi.mocked(application.get('FileManager').getMetadata).mockResolvedValueOnce({
        kind: 'file',
        mime: 'text/plain',
        size: 0,
        mtimeMs: 1
      })
      await expect(service.send(topicId, item.id)).resolves.toBe(true)
      expect(createInternalEntry).toHaveBeenCalledTimes(1)
      expect(dispatch).toHaveBeenCalledTimes(1)
      expect(service.getSnapshot(topicId).items).toEqual([])
    })

    it('leaves 0-byte workspace files unaffected on agent session topics', async () => {
      const agentTopicId = 'agent-session:agent-session-1'
      const workspacePdf = {
        fileTokenSourceId: 'agent-empty-pdf',
        path: '/workspace/empty.pdf' as AbsoluteFilePath,
        name: 'empty.pdf',
        origin_name: 'empty.pdf',
        ext: '.pdf',
        size: 0,
        type: 'document' as const
      }
      const item = service.enqueue({
        topicId: agentTopicId,
        draft: { text: 'agent workspace file', tokens: [] },
        payload: payload({ text: 'agent workspace file', attachments: [workspacePdf] })
      })

      vi.mocked(getMetadataByPath).mockResolvedValueOnce({
        kind: 'file',
        mime: 'application/pdf',
        size: 0,
        mtimeMs: 1
      })
      await expect(service.send(agentTopicId, item.id)).resolves.toBe(true)
      expect(dispatch).toHaveBeenCalledTimes(1)
      expect(service.getSnapshot(agentTopicId).items).toEqual([])
    })
  })
})
