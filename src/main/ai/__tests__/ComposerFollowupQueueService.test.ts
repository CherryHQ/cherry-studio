import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { BaseService } from '@main/core/lifecycle'
import { COMPOSER_FOLLOWUPS_CACHE_KEY } from '@shared/ai/composerFollowups'
import type { ComposerQueuedMessagePayload } from '@shared/ai/transport'

import { ComposerFollowupQueueService } from '../ComposerFollowupQueueService'

vi.mock('@main/data/services/AgentSessionService', () => ({
  agentSessionService: { getById: vi.fn(() => ({ workspace: { path: '/workspace' } })) }
}))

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

  beforeEach(() => {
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

  it('steers a queued item through the normal stream dispatch path', async () => {
    const item = service.enqueue({ topicId, draft, payload: payload() })

    await expect(service.send(topicId, item.id)).resolves.toBe(true)

    const [, request] = dispatch.mock.calls[0]
    expect(request).toMatchObject({ trigger: 'submit-message', topicId })
    expect(request.followUp).toBeUndefined()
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
})
