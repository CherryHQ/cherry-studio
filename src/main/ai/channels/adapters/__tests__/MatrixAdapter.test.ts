import { net } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ChannelAdapterListener } from '@main/ai/streamManager/listeners/ChannelAdapterListener'
import { t } from '@main/i18n'

// Route promise timers through the clock controlled by Vitest.
vi.mock('node:timers/promises', () => ({
  setTimeout: (ms: number, _value: undefined, { signal }: { signal: AbortSignal }) =>
    new Promise<void>((resolve, reject) => {
      signal.throwIfAborted()
      const abort = () => {
        clearTimeout(timer)
        reject(signal.reason)
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', abort)
        resolve()
      }, ms)
      signal.addEventListener('abort', abort, { once: true })
    })
}))

const load = vi.hoisted(() => vi.fn())
vi.mock('../matrix/MatrixCredentialStore', () => ({ matrixCredentialStore: { load } }))

import { createMatrixAdapter, type MatrixAdapter } from '../matrix/MatrixAdapter'

const base = 'https://matrix.example'
const roomId = '!my-room:example'
const otherRoomId = '!other-room:example'
const userId = '@cherry:example'
const sender = '@human:example'
const fetchMock = vi.mocked(net.fetch)
const instances: MatrixAdapter[] = []

function adapter(room = roomId) {
  const instance = createMatrixAdapter({
    channelId: 'matrix-channel',
    agentId: 'agent',
    channelType: 'matrix',
    channelConfig: { homeserver_url: base, user_id: userId, room_id: room || undefined }
  })
  instances.push(instance)
  return instance
}

function message(event_id: string, body: string, extra?: object) {
  return { type: 'm.room.message', event_id, sender, content: { msgtype: 'm.text', body }, ...extra }
}

const readOnly = { type: 'm.room.power_levels', state_key: '', content: { events_default: 50 } }
const encryption = { type: 'm.room.encryption', state_key: '' }
function joined(next_batch = 'initial', events: object[] = [], limited = false) {
  return Response.json({
    next_batch,
    rooms: {
      join: {
        [roomId]: { timeline: { events, prev_batch: 'history-cursor', limited } },
        [otherRoomId]: { timeline: { events: [message('$other', 'Unrelated conversation')] } }
      }
    }
  })
}

const unencrypted = () => Response.json({ errcode: 'M_NOT_FOUND' }, { status: 404 })
const encryptionPath = `/rooms/${encodeURIComponent(roomId)}/state/m.room.encryption/`

const pending: typeof net.fetch = (_url, init) =>
  new Promise((_resolve, reject) => {
    const signal = init?.signal
    if (signal?.aborted) reject(signal.reason)
    else signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
  })

const queryAt = (index: number) => new URL(String(fetchMock.mock.calls[index][0])).searchParams

beforeEach(() => {
  fetchMock.mockReset().mockImplementation(pending)
  load.mockReset().mockResolvedValue({ homeserverUrl: base, userId, accessToken: 'fixture-session' })
})

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.disconnect()
})

describe('Matrix adapter room and sync contract', () => {
  it('discards initial history, filters inbound text, dispatches commands and advances with next_batch', async () => {
    const instance = adapter()
    const onMessage = vi.fn()
    const onCommand = vi.fn()
    instance.on('message', onMessage).on('command', onCommand)
    fetchMock.mockResolvedValueOnce(joined('initial', [message('$past', 'Before activation')])).mockResolvedValueOnce(
      joined('next', [
        message('$self', 'Bot echo', { sender: userId }),
        message('$edit', 'Edited', {
          content: { msgtype: 'm.text', body: 'Edited', 'm.relates_to': { rel_type: 'm.replace' } }
        }),
        message('$notice', 'Notice', { content: { msgtype: 'm.notice', body: 'Notice' } }),
        message('$blank', '  '),
        message('$fresh', ' Say hello '),
        message('$fresh', ' Say hello '),
        message('$help', '/help'),
        message('$help', '/help')
      ])
    )
    await instance.connect()
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
    expect(load).toHaveBeenCalledWith('matrix-channel', { homeserverUrl: base, userId })
    expect(instance.notifyChatIds).toEqual([roomId])
    expect(onMessage).toHaveBeenCalledExactlyOnceWith({
      chatId: roomId,
      userId: sender,
      userName: sender,
      text: 'Say hello',
      messageId: '$fresh'
    })
    expect(onCommand).toHaveBeenCalledExactlyOnceWith({
      chatId: roomId,
      userId: sender,
      userName: sender,
      command: 'help',
      messageId: '$help'
    })
    expect(queryAt(0).get('timeout')).toBe('0')
    expect(queryAt(0).has('since')).toBe(false)
    expect(JSON.parse(queryAt(0).get('filter')!).room.rooms).toEqual([roomId])
    expect(queryAt(1).get('timeout')).toBe('30000')
    expect(queryAt(1).get('since')).toBe('initial')
    expect(queryAt(2).get('since')).toBe('next')
  })

  it('keeps a joined room usable after a historical self-invite at startup and resume', async () => {
    const instance = adapter()
    const onMessage = vi.fn()
    instance.on('message', onMessage)
    const baseline = (next_batch: string) =>
      Response.json({
        next_batch,
        rooms: {
          join: {
            [roomId]: {
              state: { events: [{ type: 'm.room.member', state_key: userId, content: { membership: 'invite' } }] },
              timeline: { events: [{ type: 'm.room.member', state_key: userId, content: { membership: 'join' } }] }
            }
          }
        }
      })
    fetchMock
      .mockResolvedValueOnce(baseline('initial'))
      .mockImplementationOnce(pending)
      .mockResolvedValueOnce(baseline('resumed'))
      .mockResolvedValueOnce(joined('next', [message('$live', 'After resume')]))

    await instance.connect()
    expect(instance.connected).toBe(true)
    expect(instance.notifyChatIds).toEqual([roomId])
    instance.handleSystemResume()
    await vi.waitFor(() =>
      expect(onMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageId: '$live' }))
    )
    expect(queryAt(2).has('since')).toBe(false)
    expect(queryAt(3).get('since')).toBe('resumed')
    expect(instance.isStreamListenerAlive()).toBe(true)
  })

  it('recovers a limited live timeline in chronological order and skips limited initial history', async () => {
    const instance = adapter()
    const onMessage = vi.fn()
    instance.on('message', onMessage)
    fetchMock
      .mockResolvedValueOnce(joined('initial', [message('$history', 'Before connection')], true))
      .mockResolvedValueOnce(joined('next', [message('$e3', 'Third')], true))
      .mockResolvedValueOnce(
        Response.json({ chunk: [message('$e2', 'Second'), message('$e1', 'First')], end: 'initial' })
      )
    await instance.connect()
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4))
    expect(onMessage.mock.calls.map(([event]) => event.messageId)).toEqual(['$e1', '$e2', '$e3'])
    expect(queryAt(1).get('since')).toBe('initial')
    const gapUrl = new URL(String(fetchMock.mock.calls[2][0]))
    expect(gapUrl.pathname).toContain(`/rooms/${encodeURIComponent(roomId)}/messages`)
    expect(Object.fromEntries(gapUrl.searchParams)).toMatchObject({
      from: 'history-cursor',
      to: 'initial',
      dir: 'b',
      limit: '100',
      filter: expect.stringContaining('m.room.message')
    })
    expect(queryAt(3).get('since')).toBe('next')
  })

  it('follows a live gap continuation token through an empty page before advancing since', async () => {
    const instance = adapter()
    const onMessage = vi.fn()
    instance.on('message', onMessage)
    fetchMock
      .mockResolvedValueOnce(joined())
      .mockResolvedValueOnce(joined('next', [message('$tail', 'Tail')], true))
      .mockResolvedValueOnce(Response.json({ chunk: [], end: 'page-2' }))
      .mockResolvedValueOnce(Response.json({ chunk: [message('$gap', 'Recovered')], end: 'initial' }))
    await instance.connect()
    await vi.waitFor(() => expect(onMessage.mock.calls.map(([event]) => event.messageId)).toEqual(['$gap', '$tail']))
    expect(queryAt(1).get('since')).toBe('initial')
    expect(queryAt(2).get('from')).toBe('history-cursor')
    expect(queryAt(2).get('to')).toBe('initial')
    expect(queryAt(3).get('from')).toBe('page-2')
    expect(queryAt(3).get('to')).toBe('initial')
    expect(queryAt(4).get('since')).toBe('next')
    expect(onMessage.mock.invocationCallOrder[1]).toBeLessThan(fetchMock.mock.invocationCallOrder[4])
  })

  it('dispatches an unseen gap event after a seen ID in the same page before advancing since', async () => {
    const instance = adapter()
    const onMessage = vi.fn()
    instance.on('message', onMessage)
    fetchMock
      .mockResolvedValueOnce(joined())
      .mockResolvedValueOnce(joined('before-gap', [message('$seen', 'Already delivered')]))
      .mockResolvedValueOnce(joined('next', [message('$tail', 'Tail')], true))
      .mockResolvedValueOnce(
        Response.json({
          chunk: [message('$seen', 'Already delivered'), message('$gap', 'Recovered')],
          end: 'before-gap'
        })
      )
    await instance.connect()
    await vi.waitFor(() =>
      expect(onMessage.mock.calls.map(([event]) => event.messageId)).toEqual(['$seen', '$gap', '$tail'])
    )
    expect(queryAt(2).get('since')).toBe('before-gap')
    expect(queryAt(3).get('from')).toBe('history-cursor')
    expect(queryAt(3).get('to')).toBe('before-gap')
    expect(queryAt(4).get('since')).toBe('next')
    expect(onMessage.mock.invocationCallOrder[2]).toBeLessThan(fetchMock.mock.invocationCallOrder[4])
  })

  it('warns at ten live-gap pages, dispatches the available events, and advances the cursor', async () => {
    const instance = adapter()
    const onMessage = vi.fn()
    const onLog = vi.fn()
    instance.on('message', onMessage).on('log', onLog)
    fetchMock.mockResolvedValueOnce(joined()).mockResolvedValueOnce(joined('next', [message('$tail', 'Tail')], true))
    for (let page = 1; page <= 10; page++) {
      fetchMock.mockResolvedValueOnce(Response.json({ chunk: [message(`$gap${page}`, 'Gap')], end: `page-${page}` }))
    }
    await instance.connect()
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(13))
    expect(new URL(String(fetchMock.mock.calls[12][0])).pathname).toMatch(/\/sync$/)
    expect(queryAt(12).get('since')).toBe('next')
    expect(onLog).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'warn', message: t('common.matrix_gap_truncated') })
    )
    expect(onMessage.mock.calls.map(([event]) => event.messageId)).toEqual([
      ...Array.from({ length: 10 }, (_, index) => `$gap${10 - index}`),
      '$tail'
    ])
  })

  it('stops a limited poll immediately when its returned timeline already reports encryption', async () => {
    const instance = adapter()
    fetchMock.mockResolvedValueOnce(joined()).mockResolvedValueOnce(joined('next', [encryption], true))
    await instance.connect()
    await vi.waitFor(() => expect(instance.isStreamListenerAlive()).toBe(false))
    expect(instance.notifyChatIds).toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('blocks the entire limited batch when gap recovery reveals encryption', async () => {
    const instance = adapter()
    const onMessage = vi.fn()
    instance.on('message', onMessage)
    fetchMock
      .mockResolvedValueOnce(joined())
      .mockResolvedValueOnce(joined('next', [message('$tail', 'Tail')], true))
      .mockResolvedValueOnce(Response.json({ chunk: [encryption, message('$gap', 'Gap')] }))
    await instance.connect()
    await vi.waitFor(() => expect(instance.isStreamListenerAlive()).toBe(false))
    expect(onMessage).not.toHaveBeenCalled()
    expect(instance.notifyChatIds).toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('retries a transient gap request failure without advancing since or dispatching the tail', async () => {
    const instance = adapter()
    const onMessage = vi.fn()
    instance.on('message', onMessage)
    fetchMock
      .mockResolvedValueOnce(joined())
      .mockResolvedValueOnce(joined('next', [message('$tail', 'Tail')], true))
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
    await instance.connect()
    await vi.waitFor(() => expect(instance.connected).toBe(false))
    expect(onMessage).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4), { timeout: 2200 })
    expect(queryAt(3).get('since')).toBe('initial')
  })

  it('rejects unbound or initially encrypted and unjoined rooms', async () => {
    const unbound = adapter('')
    expect(unbound.notifyChatIds).toEqual([])
    unbound.notifyChatIds = [otherRoomId]
    await expect(unbound.connect()).rejects.toMatchObject({ code: 'CHANNEL_CONFIG_INVALID' })
    await expect(unbound.sendMessage(otherRoomId, 'Rejected')).rejects.toMatchObject({
      code: 'MATRIX_ROOM_OPERATION_FAILED'
    })
    expect(fetchMock).not.toHaveBeenCalled()

    fetchMock.mockResolvedValueOnce(joined('initial', [encryption]))
    await expect(adapter().connect()).rejects.toMatchObject({ code: 'MATRIX_ROOM_ENCRYPTED' })

    fetchMock.mockResolvedValueOnce(
      Response.json({
        next_batch: 'initial',
        rooms: { invite: { [roomId]: {} } }
      })
    )
    await expect(adapter().connect()).rejects.toMatchObject({ code: 'MATRIX_ROOM_OPERATION_FAILED' })
  })

  it('receives text while the room power levels require more power to send', async () => {
    const instance = adapter()
    const onMessage = vi.fn()
    instance.on('message', onMessage)
    fetchMock
      .mockResolvedValueOnce(joined('initial', [readOnly]))
      .mockResolvedValueOnce(joined('next', [readOnly, message('$fresh', 'Message')]))
    await instance.connect()
    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ messageId: '$fresh' })))
    expect(instance.connected).toBe(true)
  })

  it('reports a non-retryable send 403 and can send again after the homeserver grants permission', async () => {
    const instance = adapter()
    const onStatus = vi.fn()
    instance.on('statusChange', onStatus)
    fetchMock.mockResolvedValueOnce(joined()).mockImplementationOnce(pending)
    await instance.connect()
    fetchMock
      .mockResolvedValueOnce(unencrypted())
      .mockResolvedValueOnce(Response.json({ errcode: 'M_FORBIDDEN' }, { status: 403 }))
    await expect(instance.sendMessage(roomId, 'Scheduled')).rejects.toMatchObject({
      code: 'MATRIX_ROOM_PERMISSION_DENIED',
      retry: false
    })
    expect(onStatus).toHaveBeenLastCalledWith({
      channelId: 'matrix-channel',
      connected: true,
      error: t('common.matrix_error_room_permission_denied')
    })
    expect(instance.notifyChatIds).toEqual([roomId])
    expect(instance.isStreamListenerAlive()).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(4)

    fetchMock.mockResolvedValueOnce(unencrypted()).mockResolvedValueOnce(Response.json({ event_id: '$sent' }))
    await instance.sendMessage(roomId, 'Permission granted')
    expect(onStatus).toHaveBeenLastCalledWith({ channelId: 'matrix-channel', connected: true })
  })

  it.each([
    {
      sync: () => joined('next', [message('$fresh', 'plaintext'), encryption]),
      errorKey: 'common.matrix_error_room_encrypted'
    },
    {
      sync: () =>
        Response.json({
          next_batch: 'next',
          rooms: {
            leave: { [roomId]: {} },
            join: { [roomId]: { timeline: { events: [message('$fresh', 'plaintext')] } } }
          }
        }),
      errorKey: 'common.matrix_error_room_operation_failed'
    },
    {
      sync: () =>
        joined('next', [
          message('$fresh', 'plaintext'),
          { type: 'm.room.member', state_key: userId, content: { membership: 'leave' } }
        ]),
      errorKey: 'common.matrix_error_room_operation_failed'
    }
  ])(
    'blocks inbound and outbound traffic as soon as room eligibility is lost ($errorKey)',
    async ({ sync, errorKey }) => {
      const instance = adapter()
      const onMessage = vi.fn()
      const onStatus = vi.fn()
      instance.on('message', onMessage).on('statusChange', onStatus)
      fetchMock.mockResolvedValueOnce(joined()).mockResolvedValueOnce(sync())
      await instance.connect()
      await vi.waitFor(() =>
        expect(onStatus).toHaveBeenLastCalledWith({
          channelId: 'matrix-channel',
          connected: false,
          error: t(errorKey)
        })
      )
      expect(onMessage).not.toHaveBeenCalled()
      expect(instance.notifyChatIds).toEqual([])
      expect(instance.isStreamListenerAlive()).toBe(false)
      await expect(instance.sendMessage(roomId, 'Notification')).rejects.toMatchObject({
        code: 'MATRIX_ROOM_OPERATION_FAILED'
      })
      expect(fetchMock).toHaveBeenCalledTimes(2)
    }
  )

  it('routes outbound text only to the bound room', async () => {
    const instance = adapter()
    fetchMock.mockResolvedValueOnce(joined()).mockImplementationOnce(pending)
    await instance.connect()
    await expect(instance.sendMessage(otherRoomId, 'Rejected')).rejects.toMatchObject({
      code: 'MATRIX_ROOM_OPERATION_FAILED'
    })
    await instance.sendTypingIndicator()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['ASCII', 'a'.repeat(33_000)],
    ['escaped control characters', '\u0001'.repeat(16_000)],
    ['emoji and CJK', '雪🙂'.repeat(16_000)]
  ])('meets the serialized Matrix content byte budget and preserves %s', async (_label, text) => {
    const instance = adapter()
    fetchMock.mockResolvedValueOnce(joined()).mockImplementationOnce(pending)
    await instance.connect()
    fetchMock.mockImplementation(async (_url, init) =>
      init?.method === 'PUT' ? Response.json({ event_id: '$sent' }) : unencrypted()
    )
    await instance.sendMessage(roomId, text)
    expect(String(fetchMock.mock.calls[2][0])).toContain(encryptionPath)
    const outbound = fetchMock.mock.calls.slice(2)
    const sent = outbound.filter(([, init]) => init?.method === 'PUT')
    expect(outbound.map(([, init]) => init?.method)).toEqual(sent.flatMap(() => ['GET', 'PUT']))
    expect(sent.length).toBeGreaterThan(1)
    expect(new Set(sent.map(([url]) => url)).size).toBe(sent.length)
    const fragments = sent.map(([, init]) => {
      const serialized = String(init?.body)
      expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(32_768)
      const { msgtype, body } = JSON.parse(serialized)
      expect(msgtype).toBe('m.text')
      expect(body.isWellFormed()).toBe(true)
      return body
    })
    expect(fragments.join('')).toBe(text)
  })

  it('backs off a transient sync failure without advancing the cursor and reports recovery', async () => {
    const instance = adapter()
    const onStatus = vi.fn()
    instance.on('statusChange', onStatus)
    fetchMock
      .mockResolvedValueOnce(joined())
      .mockRejectedValueOnce(new Error('net::ERR_CONNECTION_RESET'))
      .mockResolvedValueOnce(joined('recovered'))
    await instance.connect()
    await vi.waitFor(() => expect(onStatus).toHaveBeenCalledWith(expect.objectContaining({ connected: false })))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4), { timeout: 2200 })
    expect(queryAt(2).get('since')).toBe('initial')
    expect(queryAt(3).get('since')).toBe('recovered')
    expect(onStatus.mock.calls.map(([event]) => event.connected)).toEqual([true, false, true])
  })

  it.each([
    ['Retry-After', { 'Retry-After': '60' }, {}],
    ['retry_after_ms', undefined, { retry_after_ms: 60_000 }]
  ])('waits the full server %s and cancels the next wait on disconnect', async (_source, headers, body) => {
    vi.useFakeTimers()
    const instance = adapter()
    const rateLimit = () => Response.json(body, { status: 429, headers })
    try {
      fetchMock.mockResolvedValueOnce(joined()).mockResolvedValueOnce(rateLimit()).mockResolvedValueOnce(rateLimit())
      await instance.connect()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(49_999)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1)
      expect(fetchMock).toHaveBeenCalledTimes(3)
      expect(queryAt(2).get('since')).toBe('initial')
      await instance.disconnect()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(fetchMock).toHaveBeenCalledTimes(3)
    } finally {
      await instance.disconnect()
      vi.useRealTimers()
    }
  })

  it('uses the capped local backoff for 429s without a delay and keeps its first tier after server delays', async () => {
    vi.useFakeTimers()
    const instance = adapter()
    try {
      fetchMock
        .mockResolvedValueOnce(joined())
        .mockResolvedValueOnce(Response.json({ retry_after_ms: 200 }, { status: 429 }))
        .mockImplementation(async () => Response.json({}, { status: 429 }))
      await instance.connect()
      await vi.advanceTimersByTimeAsync(200)
      expect(fetchMock).toHaveBeenCalledTimes(3)
      for (const [index, wait] of [1000, 2000, 5000, 10_000, 30_000, 60_000, 60_000].entries()) {
        await vi.advanceTimersByTimeAsync(wait - 1)
        expect(fetchMock).toHaveBeenCalledTimes(3 + index)
        await vi.advanceTimersByTimeAsync(1)
        expect(fetchMock).toHaveBeenCalledTimes(4 + index)
      }
    } finally {
      await instance.disconnect()
      vi.useRealTimers()
    }
  })

  it('pauses sends during sync backoff and rechecks encryption after the listener recovers', async () => {
    const instance = adapter()
    const listener = new ChannelAdapterListener(instance, roomId)
    expect(instance.isStreamListenerAlive()).toBe(false)
    const sync = Promise.withResolvers<Response>()
    fetchMock.mockResolvedValueOnce(joined()).mockReturnValueOnce(sync.promise)
    await instance.connect()
    expect(listener.isAlive()).toBe(true)
    listener.content.snapshot(
      { id: 'reply', role: 'assistant', parts: [{ type: 'text', text: 'Reply during backoff' }] },
      'chunks'
    )

    sync.reject(new Error('net::ERR_CONNECTION_RESET'))
    await vi.waitFor(() => expect(instance.connected).toBe(false))
    expect(listener.isAlive()).toBe(true)
    expect(instance.isStreamListenerAlive()).toBe(true)

    await expect(instance.sendMessage(roomId, 'Scheduled')).rejects.toMatchObject({
      code: 'MATRIX_HOMESERVER_UNREACHABLE'
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)

    fetchMock.mockResolvedValueOnce(joined('recovered')).mockImplementationOnce(pending)
    await vi.waitFor(() => expect(instance.connected).toBe(true), { timeout: 2200 })
    fetchMock.mockResolvedValueOnce(unencrypted()).mockResolvedValueOnce(Response.json({ event_id: '$reply' }))
    await listener.onDone({ status: 'success' })
    expect(fetchMock).toHaveBeenCalledTimes(6)
    expect(String(fetchMock.mock.calls[4][0])).toContain(encryptionPath)
    expect(fetchMock).toHaveBeenLastCalledWith(
      expect.stringContaining(`/rooms/${encodeURIComponent(roomId)}/send/m.room.message/`),
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ msgtype: 'm.text', body: 'Reply during backoff' })
      })
    )
    expect(instance.connected).toBe(true)

    await instance.disconnect()
    expect(instance.isStreamListenerAlive()).toBe(false)
    expect(listener.isAlive()).toBe(false)
  })

  it('rejects a PUT when sync enters backoff during its encryption check', async () => {
    const instance = adapter()
    const sync = Promise.withResolvers<Response>()
    const state = Promise.withResolvers<Response>()
    fetchMock.mockResolvedValueOnce(joined()).mockReturnValueOnce(sync.promise)
    await instance.connect()
    fetchMock.mockReturnValueOnce(state.promise).mockResolvedValueOnce(Response.json({ event_id: '$unexpected-put' }))
    const sending = instance.sendMessage(roomId, 'Scheduled')
    try {
      sync.resolve(Response.json({}, { status: 429, headers: { 'Retry-After': '60' } }))
      await vi.waitFor(() => expect(instance.connected).toBe(false))
      state.resolve(unencrypted())
      await expect(sending).rejects.toMatchObject({ code: 'MATRIX_HOMESERVER_UNREACHABLE' })
      expect(fetchMock.mock.calls.slice(2).map(([, init]) => init?.method)).toEqual(['GET'])
    } finally {
      state.resolve(unencrypted())
      await sending.catch(() => undefined)
    }
  })

  it('rechecks encryption before a rate-limited retry and never tries a second PUT after encryption', async () => {
    const instance = adapter()
    vi.useFakeTimers()
    fetchMock.mockResolvedValueOnce(joined()).mockImplementationOnce(pending)
    await instance.connect()
    fetchMock
      .mockResolvedValueOnce(unencrypted())
      .mockResolvedValueOnce(Response.json({}, { status: 429, headers: { 'Retry-After': '1' } }))
      .mockResolvedValueOnce(Response.json({ algorithm: 'm.megolm.v1.aes-sha2' }))
    const sending = instance.sendMessage(roomId, 'Scheduled')
    try {
      await Promise.all([
        expect(sending).rejects.toMatchObject({ code: 'MATRIX_ROOM_ENCRYPTED' }),
        vi.advanceTimersByTimeAsync(1000)
      ])
      expect(fetchMock.mock.calls.slice(2).map(([, init]) => init?.method)).toEqual(['GET', 'PUT', 'GET'])
      expect(instance.isStreamListenerAlive()).toBe(false)
    } finally {
      await instance.disconnect()
      vi.useRealTimers()
    }
  })

  it.each([
    [200, {}, 'MATRIX_ROOM_ENCRYPTED', false],
    [403, { errcode: 'M_FORBIDDEN' }, 'MATRIX_ROOM_OPERATION_FAILED', false],
    [401, { errcode: 'M_UNKNOWN_TOKEN' }, 'MATRIX_AUTH_FAILED', false],
    [500, {}, 'MATRIX_HOMESERVER_UNREACHABLE', true],
    [404, { errcode: 'M_UNRECOGNIZED' }, 'MATRIX_ROOM_OPERATION_FAILED', false]
  ])('blocks plaintext when the live encryption check returns %s', async (status, body, code, staysAlive) => {
    const instance = adapter()
    fetchMock.mockResolvedValueOnce(joined()).mockImplementationOnce(pending)
    await instance.connect()
    fetchMock.mockResolvedValueOnce(Response.json(body, { status }))
    await expect(instance.sendMessage(roomId, 'Scheduled')).rejects.toMatchObject({ code })
    expect(instance.notifyChatIds).toEqual(staysAlive ? [roomId] : [])
    expect(instance.isStreamListenerAlive()).toBe(staysAlive)
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(fetchMock).toHaveBeenLastCalledWith(
      expect.stringContaining(encryptionPath),
      expect.objectContaining({ method: 'GET' })
    )
  })

  it.each([
    [401, 'M_FORBIDDEN'],
    [403, 'M_UNKNOWN_TOKEN'],
    [403, 'M_USER_DEACTIVATED']
  ])('stops polling and sending on authentication failure %s %s', async (status, errcode) => {
    const instance = adapter()
    const onStatus = vi.fn()
    instance.on('statusChange', onStatus)
    const body = new TransformStream<Uint8Array, Uint8Array>()
    const writer = body.writable.getWriter()
    const failure = status === 401 ? new Response(body.readable, { status }) : Response.json({ errcode }, { status })
    fetchMock.mockResolvedValueOnce(joined()).mockResolvedValueOnce(failure)
    await instance.connect()
    try {
      await vi.waitFor(() =>
        expect(onStatus).toHaveBeenLastCalledWith({
          channelId: 'matrix-channel',
          connected: false,
          error: t('common.matrix_error_auth_failed')
        })
      )
    } finally {
      await writer.close().catch(() => undefined)
    }
    expect(instance.notifyChatIds).toEqual([])
    expect(instance.isStreamListenerAlive()).toBe(false)
    await expect(instance.sendMessage(roomId, 'Notification')).rejects.toMatchObject({
      code: 'MATRIX_ROOM_OPERATION_FAILED'
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('pauses sends, discards the system-resume baseline, then polls from the new cursor', async () => {
    const instance = adapter()
    const onMessage = vi.fn()
    const baseline = Promise.withResolvers<Response>()
    instance.on('message', onMessage)
    fetchMock
      .mockResolvedValueOnce(joined())
      .mockImplementationOnce(pending)
      .mockReturnValueOnce(baseline.promise)
      .mockResolvedValueOnce(
        joined('live', [message('$offline', 'Overlapping history'), message('$live', 'After resume')])
      )
    await instance.connect()
    try {
      const original = fetchMock.mock.calls[1][1]?.signal
      instance.handleSystemResume()
      expect(original?.aborted).toBe(true)
      await expect(instance.sendMessage(roomId, 'While refreshing')).rejects.toMatchObject({
        code: 'MATRIX_HOMESERVER_UNREACHABLE'
      })
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
      expect(queryAt(2).get('since')).toBeNull()
      expect(instance.connected).toBe(false)

      baseline.resolve(joined('resumed', [message('$offline', 'Skip offline history')], true))
      await vi.waitFor(() => expect(onMessage).toHaveBeenCalledTimes(1))
      expect(onMessage).toHaveBeenLastCalledWith(expect.objectContaining({ messageId: '$live' }))
      expect(queryAt(3).get('since')).toBe('resumed')
      expect(fetchMock.mock.calls.every(([url]) => String(url).includes('/sync?'))).toBe(true)
      expect(instance.connected).toBe(true)

      fetchMock.mockResolvedValueOnce(unencrypted()).mockResolvedValueOnce(Response.json({ event_id: '$sent' }))
      await instance.sendMessage(roomId, 'After refresh')
    } finally {
      baseline.resolve(joined())
    }
  })

  it('resumes from a fresh baseline after honoring an existing sync backoff', async () => {
    const instance = adapter()
    vi.useFakeTimers()
    fetchMock
      .mockResolvedValueOnce(joined())
      .mockResolvedValueOnce(Response.json({}, { status: 429, headers: { 'Retry-After': '2' } }))
      .mockResolvedValueOnce(joined('resumed'))
    try {
      await instance.connect()
      await vi.advanceTimersByTimeAsync(0)
      expect(instance.connected).toBe(false)
      instance.handleSystemResume()
      await vi.advanceTimersByTimeAsync(1999)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1)
      expect(queryAt(2).get('since')).toBeNull()
      expect(queryAt(3).get('since')).toBe('resumed')
      expect(instance.connected).toBe(true)
    } finally {
      await instance.disconnect()
      vi.useRealTimers()
    }
  })

  it('ignores a late sync response after disconnect', async () => {
    const instance = adapter()
    const onMessage = vi.fn()
    const late = Promise.withResolvers<Response>()
    instance.on('message', onMessage)
    fetchMock.mockResolvedValueOnce(joined()).mockReturnValueOnce(late.promise)
    await instance.connect()
    const closing = instance.disconnect()
    const wasAborted = fetchMock.mock.calls[1][1]?.signal?.aborted
    late.resolve(joined('late', [message('$late', 'Drop after disconnect')]))
    await closing
    expect(wasAborted).toBe(true)
    expect(instance.connected).toBe(false)
    expect(onMessage).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
