import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { net } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { t } from '@main/i18n'
import { cherryCloudHandlers } from '@main/ipc/handlers/cherryCloud'
import type { CherryCloudStatus } from '@shared/ipc/schemas/cherryCloud'

import type { CherryAccountCredentials } from '../CherryAccountCredentialStore'
import { CherryCloudNotificationService } from '../CherryCloudNotificationService'
import { CherryCloudService } from '../CherryCloudService'
import { CLOUD_API_ORIGINS } from '../cloudOrigin'
import { createDeviceKeyPair } from '../crypto'

const edition = { current: 'cn' as 'cn' | 'global' }

const { publish } = vi.hoisted(() => ({
  publish: vi.fn<(input: unknown, options?: { recordOnly?: boolean }) => Promise<boolean>>(async () => true)
}))
const announced = () => publish.mock.calls.filter(([, options]) => !options?.recordOnly).map(([record]) => record)
const recorded = () => publish.mock.calls.filter(([, options]) => options?.recordOnly).map(([record]) => record)

let startupCredentials: CherryAccountCredentials | null = null

vi.mock('@main/services/DesktopRegionService', () => ({
  desktopRegionService: {
    getEdition: () => edition.current,
    takeStartupCredentials: () => startupCredentials,
    resetToSystemEdition: vi.fn()
  }
}))

vi.mock('../CherryAccountCredentialStore', () => ({
  cherryAccountCredentialStore: { replace: vi.fn(), clearSession: vi.fn() }
}))

vi.mock('systeminformation', () => ({
  uuid: async () => ({ os: 'abcdef12123456789abc1234567890ab' })
}))

vi.mock('@data/services/ModelService', () => ({ modelService: { list: () => [] } }))

type Reply = Response | (() => Response)

const signedIn = (accountId: string): CherryCloudStatus => ({
  phase: 'signed-in',
  accountId,
  displayName: null,
  scopeId: accountId,
  revision: 1
})
const signedOut: CherryCloudStatus = {
  phase: 'signed-out',
  accountId: null,
  displayName: null,
  scopeId: 'out',
  revision: 2
}

/** An open SSE response whose events the test pushes; it never ends on its own. */
function eventStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) })
  return {
    response: new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }),
    send(event: string, data: unknown) {
      controller.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
    },
    heartbeat() {
      controller.enqueue(new TextEncoder().encode(': heartbeat\n\n'))
    }
  }
}

const jsonError = (status: number, code: string) =>
  new Response(JSON.stringify({ type: 'error', error: { code } }), { status })
const page = (items: unknown[], nextCursor: string, hasMore = false) =>
  new Response(JSON.stringify({ items, next_cursor: nextCursor, has_more: hasMore }))
const notification = (id: string, cursor: string, refresh: string[] = ['account', 'models']) => ({
  id,
  cursor,
  refresh
})

let status: CherryCloudStatus
let statusListener: ((status: CherryCloudStatus) => void) | null
let notifications: CherryCloudNotificationService | undefined
let routes: Map<string, Reply[]>
const authenticatedFetch = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(async (path) => {
  const reply = routes.get(path.split('?')[0])?.shift()
  if (!reply) return new Promise<Response>(() => {})
  return typeof reply === 'function' ? reply() : reply
})
const refreshAccount = vi.fn(async () => ({ outcome: 'refreshed' }))

const requestedPaths = () => authenticatedFetch.mock.calls.map(([path]) => path)
const refreshesAnnounced = () => refreshAccount.mock.calls.length
const storedCursors = () => application.get('CacheService').getPersist('cherry_cloud.notification_cursors')
const storedCursor = () => storedCursors()['account-1'] ?? null

function reply(path: string, ...replies: Reply[]) {
  routes.set(path, [...(routes.get(path) ?? []), ...replies])
}

async function start() {
  notifications = new CherryCloudNotificationService()
  await notifications._doInit()
  return notifications
}

beforeEach(() => {
  CherryCloudNotificationService.resetInstances()
  MockMainCacheServiceUtils.resetMocks()
  vi.clearAllMocks()
  edition.current = 'cn'
  status = signedIn('account-1')
  statusListener = null
  routes = new Map()
  MockApplicationUtils.setService('CherryCloudService', {
    getStatus: async () => status,
    onStatusChanged: (listener: (status: CherryCloudStatus) => void) => {
      statusListener = listener
      return { dispose: () => (statusListener = null) }
    },
    getAccessTokenRefreshAt: () => null,
    onCredentialsRefreshed: () => ({ dispose: () => undefined }),
    authenticatedFetch,
    refreshAccount
  })
  MockApplicationUtils.setService('NotificationService', { publish })
})

afterEach(async () => {
  await notifications?._doStop()
  notifications = undefined
  MockApplicationUtils.resetServices()
})

describe('CherryCloudNotificationService', () => {
  it('starts notifications for a global account too', async () => {
    edition.current = 'global'
    reply('/api/v1/notifications/stream', eventStream().response)
    await start()

    await vi.waitFor(() => expect(requestedPaths()).toEqual(['/api/v1/notifications/stream']))
  })

  it('builds a baseline on the first connection and refreshes the account on ready', async () => {
    const stream = eventStream()
    reply('/api/v1/notifications/stream', stream.response)
    const service = await start()
    MockApplicationUtils.setService('CherryCloudNotificationService', service)
    const getActive = () => cherryCloudHandlers['cherry_cloud.notifications.active.get'](undefined, { senderId: null })

    await expect(getActive()).resolves.toBe(false)
    await vi.waitFor(() => expect(requestedPaths()).toEqual(['/api/v1/notifications/stream']))
    expect(authenticatedFetch.mock.calls[0][1]).toMatchObject({ headers: { Accept: 'text/event-stream' } })
    stream.send('ready', { cursor: 'c-0' })

    await vi.waitFor(() => expect(refreshesAnnounced()).toBe(1))
    expect(refreshAccount).toHaveBeenCalledOnce()
    expect(storedCursor()).toBe('c-0')
    await expect(getActive()).resolves.toBe(true)
  })

  it('refreshes once per notification id and still advances the cursor for duplicates', async () => {
    const stream = eventStream()
    reply('/api/v1/notifications/stream', stream.response)
    await start()
    stream.send('ready', { cursor: 'c-0' })
    await vi.waitFor(() => expect(refreshesAnnounced()).toBe(1))

    stream.send('notification', notification('n-1', 'c-1'))
    stream.send('notification', notification('n-1', 'c-2'))
    stream.send('notification', notification('n-2', 'c-3', []))

    await vi.waitFor(() => expect(storedCursor()).toBe('c-3'))
    expect(refreshAccount).toHaveBeenCalledTimes(2)
    expect(refreshesAnnounced()).toBe(2)
  })

  it('catches up from the stored cursor before reconnecting to the stream', async () => {
    application.get('CacheService').setPersist('cherry_cloud.notification_cursors', { 'account-1': 'c-5' })
    reply(
      '/api/v1/notifications',
      page([notification('n-6', 'c-6'), notification('n-7', 'c-7')], 'c-7', true),
      page([notification('n-8', 'c-8', [])], 'c-8')
    )
    await start()

    await vi.waitFor(() =>
      expect(requestedPaths()).toEqual([
        '/api/v1/notifications?after=c-5&limit=50',
        '/api/v1/notifications?after=c-7&limit=50',
        '/api/v1/notifications/stream?after=c-8'
      ])
    )
    expect(refreshAccount).toHaveBeenCalledOnce()
    expect(storedCursor()).toBe('c-8')
  })

  it.each([
    [400, 'INVALID_CURSOR'],
    [410, 'RESYNC_REQUIRED'],
    [410, 'UNDOCUMENTED']
  ])('rebuilds the baseline when the cursor is rejected with %i %s', async (code, errorCode) => {
    application.get('CacheService').setPersist('cherry_cloud.notification_cursors', { 'account-1': 'stale' })
    reply('/api/v1/notifications', jsonError(code, errorCode))
    await start()

    await vi.waitFor(() =>
      expect(requestedPaths()).toEqual(['/api/v1/notifications?after=stale&limit=50', '/api/v1/notifications/stream'])
    )
    expect(storedCursor()).toBeNull()
  })

  it('rebuilds the baseline when the stream ends with a cursor error frame, without advancing the cursor', async () => {
    application.get('CacheService').setPersist('cherry_cloud.notification_cursors', { 'account-1': 'c-5' })
    reply('/api/v1/notifications', page([], 'c-5'))
    const stream = eventStream()
    reply('/api/v1/notifications/stream', stream.response)
    await start()
    await vi.waitFor(() => expect(requestedPaths()).toContain('/api/v1/notifications/stream?after=c-5'))

    stream.send('error', { code: 'RESYNC_REQUIRED' })

    await vi.waitFor(() => expect(requestedPaths().at(-1)).toBe('/api/v1/notifications/stream'))
    expect(storedCursor()).toBeNull()
  })

  it('waits as long as Retry-After asks before reconnecting', async () => {
    vi.useFakeTimers()
    try {
      reply(
        '/api/v1/notifications/stream',
        new Response(null, { status: 429, headers: { 'Retry-After': '20' } }),
        eventStream().response
      )
      await start()
      await vi.waitFor(() => expect(requestedPaths()).toHaveLength(1))

      await vi.advanceTimersByTimeAsync(19_000)
      expect(requestedPaths()).toHaveLength(1)

      await vi.advanceTimersByTimeAsync(2_000)
      expect(requestedPaths()).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reconnects when the stream stops sending heartbeats, but not while they arrive', async () => {
    vi.useFakeTimers()
    try {
      const stream = eventStream()
      reply('/api/v1/notifications/stream', stream.response, eventStream().response)
      await start()
      stream.send('ready', { cursor: 'c-0' })
      await vi.waitFor(() => expect(refreshAccount).toHaveBeenCalledOnce())

      for (let elapsed = 0; elapsed < 90_000; elapsed += 15_000) {
        stream.heartbeat()
        await vi.advanceTimersByTimeAsync(15_000)
      }
      expect(requestedPaths()).toHaveLength(1)

      await vi.advanceTimersByTimeAsync(45_000 + 3_000)
      expect(requestedPaths()).toEqual(['/api/v1/notifications/stream', '/api/v1/notifications?after=c-0&limit=50'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('gives up on a stalled catch-up page and reconnects', async () => {
    vi.useFakeTimers()
    const deadline = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
    try {
      application.get('CacheService').setPersist('cherry_cloud.notification_cursors', { 'account-1': 'c-5' })
      await start()
      await vi.waitFor(() => expect(requestedPaths()).toEqual(['/api/v1/notifications?after=c-5&limit=50']))

      deadline.abort(new DOMException('The operation timed out.', 'TimeoutError'))
      await vi.advanceTimersByTimeAsync(2_000)

      expect(requestedPaths().length).toBeGreaterThanOrEqual(2)
    } finally {
      timeout.mockRestore()
      vi.useRealTimers()
    }
  })

  it('connects once the notification endpoints go live after a 404, without fast retries', async () => {
    vi.useFakeTimers()
    try {
      const stream = eventStream()
      reply('/api/v1/notifications/stream', new Response(null, { status: 404 }), stream.response)
      await start()
      await vi.waitFor(() => expect(requestedPaths()).toHaveLength(1))

      await vi.advanceTimersByTimeAsync(4 * 60_000)
      expect(requestedPaths()).toHaveLength(1)

      await vi.advanceTimersByTimeAsync(60_000)
      expect(requestedPaths()).toHaveLength(2)
      stream.send('ready', { cursor: 'c-0' })
      await vi.waitFor(() => expect(refreshAccount).toHaveBeenCalledOnce())
      expect(storedCursor()).toBe('c-0')
    } finally {
      vi.useRealTimers()
    }
  })

  it('announces live notifications in the notification center and records caught-up history silently', async () => {
    application.get('CacheService').setPersist('cherry_cloud.notification_cursors', { 'account-1': 'c-0' })
    reply('/api/v1/notifications', page([notification('n-1', 'c-1')], 'c-1'))
    const stream = eventStream()
    reply('/api/v1/notifications/stream', stream.response)
    const service = await start()

    await vi.waitFor(() => expect(recorded()).toHaveLength(1))
    expect(recorded()[0]).toMatchObject({
      eventKey: 'cherry-cloud:n-1',
      target: { kind: 'settings', tab: 'profile' },
      readAt: expect.any(Number)
    })
    expect(announced()).toHaveLength(0)
    expect(service.isActive()).toBe(false)

    stream.send('ready', { cursor: 'c-1' })
    await vi.waitFor(() => expect(service.isActive()).toBe(true))
    stream.send('notification', notification('n-2', 'c-2'))

    await vi.waitFor(() => expect(announced()).toHaveLength(1))
    expect(announced()[0]).toMatchObject({ eventKey: 'cherry-cloud:n-2', category: 'usage' })
    expect(recorded()).toHaveLength(1)
  })

  it('announces a live notification with the server copy and time, but not once past its presentation deadline', async () => {
    const stream = eventStream()
    reply('/api/v1/notifications/stream', stream.response)
    const service = await start()
    stream.send('ready', { cursor: 'c-0' })
    await vi.waitFor(() => expect(service.isActive()).toBe(true))

    const server = {
      title: '已关闭自动续费',
      body: '已关闭后续自动续费，已付周期内的权益仍可使用。',
      occurred_at: '2026-11-03T05:48:59Z'
    }
    stream.send('notification', { ...notification('n-1', 'c-1'), ...server, expires_at: '2999-01-01T00:00:00Z' })
    await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce())
    expect(publish.mock.calls[0][0]).toMatchObject({
      title: server.title,
      message: server.body,
      createdAt: Date.parse(server.occurred_at)
    })

    stream.send('notification', { ...notification('n-2', 'c-2'), ...server, expires_at: '2000-01-01T00:00:00Z' })
    await vi.waitFor(() => expect(recorded()).toHaveLength(1))
    expect(recorded()[0]).toMatchObject({ eventKey: 'cherry-cloud:n-2', readAt: expect.any(Number) })
    expect(announced()).toHaveLength(1)
  })

  it('announces an activation with the product copy that points to the CherryAI models', async () => {
    const stream = eventStream()
    reply('/api/v1/notifications/stream', stream.response)
    const service = await start()
    stream.send('ready', { cursor: 'c-0' })
    await vi.waitFor(() => expect(service.isActive()).toBe(true))

    stream.send('notification', {
      ...notification('n-1', 'c-1'),
      type: 'subscription.activated',
      title: '订阅已生效',
      body: '订阅权益已更新，请查看当前套餐。'
    })

    await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce())
    expect(publish.mock.calls[0][0]).toMatchObject({
      title: '订阅已生效',
      message: t('notification.subscription.activated_message')
    })
    expect(t('notification.subscription.activated_message')).not.toBe('notification.subscription.activated_message')
  })

  it.each([
    [
      'subscription.renewal_reminder',
      '2026-12-03T12:00:00Z',
      () => t('notification.subscription.renewal_reminder_message', { date: '2026-12-03' })
    ],
    ['subscription.expired', '2999-01-01T00:00:00Z', () => t('notification.subscription.expired_message')],
    ['subscription.renewed', '2999-01-01T00:00:00Z', () => t('notification.subscription.renewed_message')],
    [
      'subscription.auto_renew_enabled',
      '2999-01-01T00:00:00Z',
      () => t('notification.subscription.auto_renew_enabled_message')
    ],
    [
      'subscription.entitlement_revoked',
      '2999-01-01T00:00:00Z',
      () => t('notification.subscription.entitlement_revoked_message')
    ],
    [
      'subscription.entitlement_restored',
      '2999-01-01T00:00:00Z',
      () => t('notification.subscription.entitlement_restored_message')
    ]
  ])('announces %s with product copy', async (type, expiresAt, expected) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-30T00:00:00Z'))
    try {
      const stream = eventStream()
      reply('/api/v1/notifications/stream', stream.response)
      const service = await start()
      stream.send('ready', { cursor: 'c-0' })
      await vi.waitFor(() => expect(service.isActive()).toBe(true))

      stream.send('notification', { ...notification('n-1', 'c-1'), type, body: 'server text', expires_at: expiresAt })

      await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce())
      expect(publish.mock.calls[0][0]).toMatchObject({ message: expected() })
      expect(expected()).not.toContain('notification.subscription')
    } finally {
      vi.useRealTimers()
    }
  })

  it('stays active across a transient disconnect so the catch-up is not announced by the client', async () => {
    vi.useFakeTimers()
    try {
      let close = () => {}
      const body = new ReadableStream<Uint8Array>({
        start: (controller) => {
          controller.enqueue(new TextEncoder().encode(`event: ready\ndata: ${JSON.stringify({ cursor: 'c-0' })}\n\n`))
          close = () => controller.close()
        }
      })
      reply('/api/v1/notifications/stream', new Response(body))
      const service = await start()
      await vi.waitFor(() => expect(service.isActive()).toBe(true))

      close()
      await vi.waitFor(() => expect(requestedPaths()).toContain('/api/v1/notifications/stream'))
      await vi.advanceTimersByTimeAsync(100)

      expect(service.isActive()).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports the stream inactive when the endpoints are not available', async () => {
    reply('/api/v1/notifications/stream', new Response(null, { status: 404 }))
    const service = await start()
    await vi.waitFor(() => expect(requestedPaths()).toHaveLength(1))

    expect(service.isActive()).toBe(false)
  })

  it('records one event once even when the server sends it under two ids', async () => {
    const stream = eventStream()
    reply('/api/v1/notifications/stream', stream.response)
    const service = await start()
    stream.send('ready', { cursor: 'c-0' })
    await vi.waitFor(() => expect(service.isActive()).toBe(true))

    const event = { type: 'subscription.activated', subscription_id: 'sub-1', occurred_at: '2026-11-09T11:24:22Z' }
    stream.send('notification', { ...notification('n-1', 'c-1'), ...event })
    stream.send('notification', { ...notification('n-2', 'c-2'), ...event })

    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2))
    const keys = publish.mock.calls.map(([record]) => (record as { eventKey: string }).eventKey)
    expect(keys[0]).toBe('cherry-cloud:subscription.activated:sub-1:2026-11-09T11:24:22Z')
    expect(keys[1]).toBe(keys[0])
  })

  it("never reuses another account's cursor", async () => {
    application.get('CacheService').setPersist('cherry_cloud.notification_cursors', { 'account-1': 'c-9' })
    status = signedIn('account-2')
    await start()

    await vi.waitFor(() => expect(requestedPaths()).toEqual(['/api/v1/notifications/stream']))
  })

  it("keeps each account's cursor, so switching back catches that account up", async () => {
    application
      .get('CacheService')
      .setPersist('cherry_cloud.notification_cursors', { 'account-1': 'a-9', 'account-2': 'b-3' })
    status = signedIn('account-2')
    await start()
    await vi.waitFor(() => expect(requestedPaths()).toEqual(['/api/v1/notifications?after=b-3&limit=50']))

    statusListener?.(signedOut)
    statusListener?.(signedIn('account-1'))

    await vi.waitFor(() => expect(requestedPaths()).toContain('/api/v1/notifications?after=a-9&limit=50'))
    expect(storedCursors()).toEqual({ 'account-1': 'a-9', 'account-2': 'b-3' })
  })

  it('opens a fresh baseline for the next account after a sign-in change', async () => {
    const first = eventStream()
    reply('/api/v1/notifications/stream', first.response)
    await start()
    await vi.waitFor(() => expect(requestedPaths()).toHaveLength(1))

    statusListener?.(signedOut)
    statusListener?.(signedIn('account-2'))

    await vi.waitFor(() =>
      expect(requestedPaths()).toEqual(['/api/v1/notifications/stream', '/api/v1/notifications/stream'])
    )
  })

  it('retries a notification whose refresh failed when it is caught up again', async () => {
    vi.useFakeTimers()
    try {
      const stream = eventStream()
      reply('/api/v1/notifications/stream', stream.response)
      await start()
      stream.send('ready', { cursor: 'c-0' })
      await vi.waitFor(() => expect(refreshAccount).toHaveBeenCalledOnce())

      refreshAccount.mockRejectedValueOnce(new Error('offline'))
      reply('/api/v1/notifications', page([notification('n-1', 'c-1')], 'c-1'))
      stream.send('notification', notification('n-1', 'c-1'))
      await vi.waitFor(() => expect(refreshAccount).toHaveBeenCalledTimes(2))
      expect(storedCursor()).toBe('c-0')

      await vi.advanceTimersByTimeAsync(2_000)

      await vi.waitFor(() => expect(refreshAccount).toHaveBeenCalledTimes(3))
      expect(requestedPaths()).toContain('/api/v1/notifications?after=c-0&limit=50')
      await vi.waitFor(() => expect(storedCursor()).toBe('c-1'))
    } finally {
      vi.useRealTimers()
    }
  })
  it('does not acknowledge a ready refresh after the connection is cancelled', async () => {
    const stream = eventStream()
    let complete!: (result: { outcome: string }) => void
    refreshAccount.mockReturnValueOnce(
      new Promise((resolve) => {
        complete = resolve
      })
    )
    reply('/api/v1/notifications/stream', stream.response)
    await start()
    stream.send('ready', { cursor: 'late' })
    await vi.waitFor(() => expect(refreshAccount).toHaveBeenCalledOnce())
    statusListener?.(signedOut)
    complete({ outcome: 'refreshed' })
    await Promise.resolve()
    expect(storedCursor()).toBeNull()
  })

  it('does not commit ready before the required refresh succeeds', async () => {
    const stream = eventStream()
    refreshAccount.mockResolvedValueOnce({ outcome: 'failed' })
    reply('/api/v1/notifications/stream', stream.response)
    await start()
    stream.send('ready', { cursor: 'unprocessed' })
    await vi.waitFor(() => expect(refreshAccount).toHaveBeenCalledOnce())
    expect(storedCursor()).toBeNull()
  })

  it('increases reconnect delays across failed ready refreshes and resets after a successful ready', async () => {
    vi.useFakeTimers()
    const jitter = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    try {
      const streams = [eventStream(), eventStream(), eventStream(), eventStream()]
      const attempts: number[] = []
      reply(
        '/api/v1/notifications/stream',
        ...streams.map((stream) => () => {
          attempts.push(Date.now())
          return stream.response
        })
      )
      refreshAccount
        .mockResolvedValueOnce({ outcome: 'failed' })
        .mockResolvedValueOnce({ outcome: 'failed' })
        .mockResolvedValueOnce({ outcome: 'refreshed' })
      await start()
      const firstFailureAt = Date.now()
      streams[0].send('ready', { cursor: 'failed-first' })
      await vi.waitFor(() => expect(refreshesAnnounced()).toBe(1))
      await vi.advanceTimersByTimeAsync(0)
      expect(storedCursor()).toBeNull()

      await vi.advanceTimersToNextTimerAsync()
      expect(attempts).toHaveLength(2)
      const firstDelay = attempts[1] - firstFailureAt
      const secondFailureAt = Date.now()
      streams[1].send('ready', { cursor: 'failed-second' })
      await vi.waitFor(() => expect(refreshesAnnounced()).toBe(2))
      await vi.advanceTimersByTimeAsync(0)
      expect(storedCursor()).toBeNull()

      await vi.advanceTimersToNextTimerAsync()
      expect(attempts).toHaveLength(3)
      const secondDelay = attempts[2] - secondFailureAt
      expect(firstDelay).toBeGreaterThan(0)
      expect(secondDelay).toBeGreaterThan(firstDelay)
      streams[2].send('ready', { cursor: 'processed' })
      await vi.waitFor(() => expect(storedCursor()).toBe('processed'))
      reply('/api/v1/notifications', page([], 'processed'))
      const afterSuccessFailureAt = Date.now()
      streams[2].send('error', { code: 'SERVICE_UNAVAILABLE' })
      await vi.advanceTimersByTimeAsync(0)

      await vi.advanceTimersToNextTimerAsync()
      expect(attempts).toHaveLength(4)
      const resetDelay = attempts[3] - afterSuccessFailureAt
      expect(resetDelay).toBeGreaterThan(0)
      expect(resetDelay).toBeLessThanOrEqual(firstDelay)
      expect(resetDelay).toBeLessThan(secondDelay)
      expect(storedCursor()).toBe('processed')
    } finally {
      statusListener?.(signedOut)
      jitter.mockRestore()
      vi.useRealTimers()
    }
  })
})

describe('Cherry Cloud notification credential rotation', () => {
  const streamPath = '/api/v1/notifications/stream'
  const pagePath = '/api/v1/notifications'
  const refreshPath = '/api/v1/product-sessions/refresh'
  const signedPath = '/v1/messages'
  const logoutPath = '/api/v1/product-sessions/current'
  const accountPath = '/api/v1/account'
  const sessionExpiresAt = '2030-02-01T03:04:05Z'
  const accountId = '00000000-0000-4000-8000-000000000020'
  const sessionId = '00000000-0000-4000-8000-000000000010'
  const deviceId = '00000000-0000-4000-8000-000000000030'
  const token = (character: string) => character.repeat(42) + 'A'
  const json = (body: unknown) => Response.json(body)
  const account = () =>
    json({
      account: { id: accountId },
      session: { id: sessionId, expires_at: sessionExpiresAt },
      device: { id: deviceId }
    })
  const credentials = (character: string, expiresIn = 600) =>
    json({
      token_set: {
        token_type: 'Bearer',
        access_token: token(character),
        expires_in: expiresIn,
        refresh_token: token('R'),
        session_id: sessionId,
        session_expires_at: sessionExpiresAt
      }
    })

  const fetch = vi.mocked(net.fetch)
  type NetworkReply = Response | ((init: RequestInit) => Response | Promise<Response>)
  const replies = new Map<string, NetworkReply[]>()
  const networkReply = (path: string, ...responses: NetworkReply[]) => replies.set(path, responses)
  const pathOf = (input: Parameters<typeof net.fetch>[0]) => {
    const url = new URL(String(input))
    return url.pathname + url.search
  }
  const callsFor = (path: string) => fetch.mock.calls.filter(([input]) => pathOf(input).split('?')[0] === path)
  const notificationPaths = () =>
    fetch.mock.calls.map(([input]) => pathOf(input)).filter((path) => path.startsWith(pagePath))
  const authorizationOf = (init: RequestInit | undefined) => new Headers(init?.headers).get('Authorization')
  const cursor = () => storedCursors()[accountId] ?? null
  const flush = () => vi.advanceTimersByTimeAsync(0)

  let cloud: CherryCloudService

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2030-01-02T03:00:00Z') })
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    vi.stubEnv('MAIN_VITE_CHERRY_CLOUD_API_ORIGIN', CLOUD_API_ORIGINS.cn)
    const device = createDeviceKeyPair()
    startupCredentials = {
      version: 1,
      devicePublicKey: device.publicKey,
      devicePrivateKey: device.privateKey,
      session: {
        apiOrigin: CLOUD_API_ORIGINS.cn,
        accountId,
        deviceId,
        sessionId,
        displayName: null,
        refreshToken: token('S'),
        sessionExpiresAt: Date.parse(sessionExpiresAt)
      }
    }
    cloud = new CherryCloudService()
    MockApplicationUtils.setService('CherryCloudService', cloud)
    replies.clear()
    fetch.mockReset().mockImplementation(async (input, init = {}) => {
      const path = pathOf(input)
      const response = replies.get(path)?.shift()
      if (response) return typeof response === 'function' ? response(init) : response
      if (path === accountPath) return account()
      if (path === '/v1/models?limit=1000&catalog=full') return json({ data: [] })
      if (path === '/v1/gateway/models') return json({ data: [] })
      if (path === '/v1/auto-model/policy') return json({ schema_version: 1, enabled: false, router_mode: 'policy' })
      if (path === '/api/v1/account/plans') {
        return json({ measured_at: '2030-01-02T03:00:00Z', entitlements: [], available_plans: [] })
      }
      throw new Error(`Unexpected Cloud request: ${path}`)
    })
  })

  afterEach(async () => {
    await notifications?._doStop()
    notifications = undefined
    await cloud._doStop()
    await cloud._doDestroy()
    await flush()
    startupCredentials = null
    fetch.mockReset()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    vi.useRealTimers()
  })

  async function connect(stream: ReturnType<typeof eventStream>, ...tokens: Response[]) {
    networkReply(refreshPath, ...tokens)
    networkReply(streamPath, stream.response)
    await cloud._doInit()
    await cloud.syncEntitledModelsIfStale()
    // The Auto policy is read beside the sync; settle it so its request does not interleave with the stream's.
    await cloud['autoPolicyRead']?.promise
    const service = await start()
    await flush()
    expect(notificationPaths()).toEqual([streamPath])
    expect(authorizationOf(callsFor(streamPath)[0][1])).toBe(`Bearer ${token('T')}`)
    return service
  }

  async function ready(stream: ReturnType<typeof eventStream>, service: CherryCloudNotificationService, at: string) {
    stream.send('ready', { cursor: at })
    await flush()
    expect(service.isActive()).toBe(true)
    expect(cursor()).toBe(at)
  }

  async function rotateWithSignedRequest() {
    const refused = jsonError(401, 'AUTH_REQUIRED')
    refused.headers.set('Cherry-Error-Code', 'AUTH_REQUIRED')
    networkReply(signedPath, refused, json({}))
    networkReply(refreshPath, credentials('U'))
    await expect(cloud.authenticatedFetch(signedPath, { method: 'POST' })).resolves.toHaveProperty('status', 200)
    await flush()
  }

  function expectStreamWarning(reason: string) {
    expect(mockMainLoggerService.warn).toHaveBeenCalledWith('Cherry Cloud notification stream interrupted', { reason })
  }

  it('catches up immediately from the committed cursor and reconnects with the rotated token', async () => {
    const first = eventStream()
    const replacement = eventStream()
    const service = await connect(first, credentials('T'))
    await ready(first, service, 'c0')
    first.send('notification', notification('repeat', 'c1', []))
    await flush()
    expect(cursor()).toBe('c1')
    expect(announced()).toHaveLength(1)

    const afterC1 = `${pagePath}?after=c1&limit=50`
    const afterC2 = `${streamPath}?after=c2`
    networkReply(afterC1, () => {
      expect(service.isActive()).toBe(true)
      expect(callsFor(streamPath)[0][1]?.signal?.aborted).toBe(true)
      return page([notification('repeat', 'c1', []), notification('missed', 'c2')], 'c2')
    })
    networkReply(afterC2, replacement.response)

    const rotatedAt = Date.now()
    await rotateWithSignedRequest()
    expect(Date.now()).toBe(rotatedAt)
    expect(notificationPaths()).toEqual([streamPath, afterC1, afterC2])
    expect(authorizationOf(callsFor(streamPath)[1][1])).toBe(`Bearer ${token('U')}`)
    expect(service.isActive()).toBe(true)
    expect(recorded()).toEqual([expect.objectContaining({ eventKey: 'cherry-cloud:missed' })])
    expect(mockMainLoggerService.warn).not.toHaveBeenCalled()

    await ready(replacement, service, 'c2')
    replacement.send('notification', notification('repeat', 'c3', []))
    await flush()
    expect(announced()).toEqual([expect.objectContaining({ eventKey: 'cherry-cloud:repeat' })])
    expect(cursor()).toBe('c3')
  })

  it('reopens an idle stream at 540 seconds and keeps the handshake that refreshed its token', async () => {
    const first = eventStream()
    const replacement = eventStream()
    const service = await connect(first, credentials('T'), credentials('U'))
    networkReply(streamPath, replacement.response)

    for (let elapsed = 0; elapsed < 525_000; elapsed += 15_000) {
      first.heartbeat()
      await vi.advanceTimersByTimeAsync(15_000)
    }
    first.heartbeat()
    await vi.advanceTimersByTimeAsync(14_999)
    expect(notificationPaths()).toEqual([streamPath])
    expect(callsFor(refreshPath)).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(1)
    expect(notificationPaths()).toEqual([streamPath, streamPath])
    expect(callsFor(refreshPath)).toHaveLength(2)
    expect(callsFor(streamPath)[0][1]?.signal?.aborted).toBe(true)
    expect(authorizationOf(callsFor(streamPath)[1][1])).toBe(`Bearer ${token('U')}`)
    await ready(replacement, service, 'c1')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(notificationPaths()).toEqual([streamPath, streamPath])
    expect(mockMainLoggerService.warn).not.toHaveBeenCalled()
  })

  it('keeps a successful ready connection when rotation still leaves the token inside the skew', async () => {
    const stream = eventStream()
    // Every request inside the skew rotates the token, including the Auto policy reads after the first sync and
    // after the ready refresh's plans answer.
    const service = await connect(
      stream,
      credentials('A', 30),
      credentials('P', 30),
      credentials('T', 30),
      credentials('U', 30),
      credentials('V', 30)
    )
    await ready(stream, service, 'c1')
    await cloud['autoPolicyRead']?.promise
    expect(callsFor(refreshPath)).toHaveLength(5)
    expect(authorizationOf(callsFor(accountPath).at(-1)?.[1])).toBe(`Bearer ${token('U')}`)

    await vi.advanceTimersByTimeAsync(5_000)
    expect(notificationPaths()).toEqual([streamPath])
    expect(callsFor(streamPath)[0][1]?.signal?.aborted).toBe(false)
    expect(mockMainLoggerService.warn).not.toHaveBeenCalled()
  })

  it.each(['success', 'failure', 'sign-out'])('handles a live notification during rotation (%s)', async (outcome) => {
    const stream = eventStream()
    const replacement = eventStream()
    const service = await connect(stream, credentials('T'))
    await ready(stream, service, 'c1')

    const pending = Promise.withResolvers<Response>()
    const refresh = vi.spyOn(cloud, 'refreshAccount')
    networkReply(accountPath, () => pending.promise)
    stream.send('notification', notification('live', 'c2'))
    await flush()
    expect(refresh).toHaveBeenCalledOnce()
    expect(callsFor(accountPath)).toHaveLength(3)
    const accountSignal = refresh.mock.calls[0][0].signal
    expect(accountSignal).toBe(callsFor(streamPath)[0][1]?.signal)

    await rotateWithSignedRequest()
    expect(accountSignal?.aborted).toBe(false)
    expect(notificationPaths()).toEqual([streamPath])
    expect(cursor()).toBe('c1')
    expect(publish).not.toHaveBeenCalled()

    if (outcome === 'sign-out') {
      networkReply(logoutPath, new Response(null, { status: 204 }))
      await expect(cloud.revokeCurrentSession()).resolves.toHaveProperty('phase', 'signed-out')
      expect(accountSignal?.aborted).toBe(true)
      pending.resolve(account())
      await flush()
      expect(notificationPaths()).toEqual([streamPath])
      expect(cursor()).toBe('c1')
      expect(publish).not.toHaveBeenCalled()
      expect(service.isActive()).toBe(false)
      return
    }

    const after = outcome === 'success' ? 'c2' : 'c1'
    const catchUp = `${pagePath}?after=${after}&limit=50`
    const replacementPath = `${streamPath}?after=${after}`
    networkReply(catchUp, () => {
      expect(cursor()).toBe(after)
      expect(announced()).toHaveLength(outcome === 'success' ? 1 : 0)
      return page([], after)
    })
    networkReply(replacementPath, replacement.response)
    pending.resolve(outcome === 'success' ? account() : jsonError(503, 'SERVICE_UNAVAILABLE'))
    await flush()

    if (outcome === 'failure') {
      expectStreamWarning('Cherry Cloud notification refresh failed')
      expect(cursor()).toBe('c1')
      expect(publish).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(999)
      expect(notificationPaths()).toEqual([streamPath])
      await vi.advanceTimersByTimeAsync(1)
    } else {
      expect(announced()).toEqual([expect.objectContaining({ eventKey: 'cherry-cloud:live' })])
      expect(mockMainLoggerService.warn).not.toHaveBeenCalled()
    }
    expect(notificationPaths()).toEqual([streamPath, catchUp, replacementPath])
    expect(accountSignal?.aborted).toBe(true)
  })

  it.each([
    ['AUTH_REQUIRED', false],
    ['AUTH_REQUIRED', true],
    ['REAUTH_REQUIRED', true],
    ['SESSION_EXPIRED', true],
    ['ACCOUNT_DISABLED', true],
    ['UNRECOGNIZED', true]
  ])('warns and backs off for %s frames (ready: %s) until an authoritative HTTP refusal', async (code, live) => {
    const first = eventStream()
    const replacement = eventStream()
    const service = await connect(first, credentials('T'))
    if (live) await ready(first, service, 'c1')
    const previous = cursor()
    const nextStream = live ? `${streamPath}?after=c1` : streamPath
    if (live) networkReply(`${pagePath}?after=c1&limit=50`, page([], 'c1'))
    networkReply(nextStream, replacement.response)

    first.send('error', { code, cursor: 'rejected' })
    await flush()
    expectStreamWarning(`Cherry Cloud notification stream error (${code})`)
    expect(cursor()).toBe(previous)
    expect(await cloud.getStatus()).toHaveProperty('phase', 'signed-in')
    expect(publish).not.toHaveBeenCalled()

    if (code === 'AUTH_REQUIRED' && live) await rotateWithSignedRequest()
    await vi.advanceTimersByTimeAsync(999)
    expect(notificationPaths()).toEqual([streamPath])
    await vi.advanceTimersByTimeAsync(1)
    expect(callsFor(streamPath)).toHaveLength(2)

    if (code === 'AUTH_REQUIRED' && live) {
      expect(authorizationOf(callsFor(streamPath)[1][1])).toBe(`Bearer ${token('U')}`)
      replacement.send('error', { code, cursor: 'rejected-again' })
      await flush()
      expect(mockMainLoggerService.warn).toHaveBeenCalledTimes(2)
      expectStreamWarning('Cherry Cloud notification stream error (AUTH_REQUIRED)')
      await vi.advanceTimersByTimeAsync(1_999)
      expect(callsFor(streamPath)).toHaveLength(2)
      expect(cursor()).toBe(previous)
      expect(await cloud.getStatus()).toHaveProperty('phase', 'signed-in')
      expect(publish).not.toHaveBeenCalled()
    }

    const refused = jsonError(401, 'AUTH_REQUIRED')
    refused.headers.set('Cherry-Error-Code', 'AUTH_REQUIRED')
    networkReply(signedPath, refused)
    networkReply(refreshPath, refused.clone())
    await expect(cloud.authenticatedFetch(signedPath, { method: 'POST' })).resolves.toHaveProperty('status', 401)
    expect(await cloud.getStatus()).toHaveProperty('phase', 'signed-out')
    expect(service.isActive()).toBe(false)
    expect(cursor()).toBe(previous)
    expect(announced()).toEqual([
      expect.objectContaining({ eventKey: expect.stringContaining('cherry-cloud:sign-out:') })
    ])
  })
})
