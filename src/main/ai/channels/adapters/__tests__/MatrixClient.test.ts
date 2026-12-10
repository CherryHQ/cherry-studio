import { net } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { t } from '@main/i18n'

import { logoutOwnedMatrixSession, MatrixClient } from '../matrix/MatrixClient'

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

const fetchMock = vi.mocked(net.fetch)
const base = 'https://matrix.example/prefix'
const prefix = `${base}/_matrix/client/`
const token = 'fixture-access-value'
const userId = '@cherry:example'
const roomId = '!lobby:example'
const secret = 'fixture-password-value'

beforeEach(() => fetchMock.mockReset())

describe('Matrix Client-Server API', () => {
  it('normalizes deployment prefixes and only allows HTTP on loopback', async () => {
    for (const invalid of [
      'matrix.example',
      'ftp://matrix.example',
      'http://192.0.2.10:8008',
      'https://name:pass@matrix.example',
      'https://matrix.example/?x=y',
      'https://matrix.example/#fragment'
    ]) {
      expect(() => new MatrixClient(invalid)).toThrow(
        expect.objectContaining({ code: 'MATRIX_INVALID_HOMESERVER_URL' })
      )
    }
    expect(fetchMock).not.toHaveBeenCalled()
    for (const loopback of ['localhost', '127.0.0.1', '[::1]']) {
      expect(new MatrixClient(`http://${loopback}:8008/`).homeserverUrl).toBe(`http://${loopback}:8008`)
    }
    fetchMock.mockResolvedValueOnce(Response.json({ versions: ['v1.16'] }))
    await new MatrixClient(`  ${base}///  `).checkVersions()
    expect(fetchMock).toHaveBeenCalledWith(
      `${prefix}versions`,
      expect.objectContaining({
        redirect: 'error',
        credentials: 'omit',
        method: 'GET',
        headers: new Headers()
      })
    )
  })

  it('rejects legacy-only and non-Matrix versions responses', async () => {
    const client = new MatrixClient(base)
    fetchMock
      .mockResolvedValueOnce(Response.json({ versions: ['r0.6.1', 'v1.0'] }))
      .mockResolvedValueOnce(new Response('<html>'))
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(client.checkVersions()).rejects.toMatchObject({ code: 'MATRIX_UNSUPPORTED_HOMESERVER' })
    }
  })

  it('checks password flows before transmitting a password and returns the authoritative identity', async () => {
    const client = new MatrixClient(base)
    fetchMock.mockResolvedValueOnce(Response.json({ flows: [{ type: 'm.login.sso' }] }))
    await expect(client.loginWithPassword('cherry', secret)).rejects.toMatchObject({
      code: 'MATRIX_PASSWORD_LOGIN_UNSUPPORTED'
    })
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(`${prefix}v3/login`, expect.objectContaining({ method: 'GET' }))

    fetchMock
      .mockResolvedValueOnce(Response.json({ flows: [{ type: 'm.login.password' }] }))
      .mockResolvedValueOnce(Response.json({ user_id: userId, access_token: token, device_id: 'CHERRY' }))
    await expect(client.loginWithPassword('cherry', secret)).resolves.toEqual({
      userId,
      accessToken: token,
      homeserverUrl: base,
      deviceId: 'CHERRY',
      ownedSession: true
    })
    const [url, init] = fetchMock.mock.calls[2]
    expect(url).toBe(`${prefix}v3/login`)
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({
      type: 'm.login.password',
      identifier: { type: 'm.id.user', user: 'cherry' },
      password: secret,
      initial_device_display_name: 'Cherry Studio'
    })
  })

  it('validates pasted tokens by whoami and only revokes sessions it owns', async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ user_id: userId, device_id: 'DEDICATED' }))
      .mockResolvedValueOnce(Response.json({ device_keys: {} }))
      .mockResolvedValueOnce(Response.json({}))
    const credential = await new MatrixClient(base).loginWithToken(token)
    expect(credential).toEqual({
      userId,
      accessToken: token,
      homeserverUrl: base,
      deviceId: 'DEDICATED',
      ownedSession: false
    })
    await logoutOwnedMatrixSession(credential)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await logoutOwnedMatrixSession({ ...credential, ownedSession: true })
    expect(
      fetchMock.mock.calls.map(([url, init]) => [url, init?.method, new Headers(init?.headers).get('Authorization')])
    ).toEqual([
      [`${prefix}v3/account/whoami`, 'GET', `Bearer ${token}`],
      [`${prefix}v3/keys/query`, 'POST', `Bearer ${token}`],
      [`${prefix}v3/logout`, 'POST', `Bearer ${token}`]
    ])
  })

  it('rejects a pasted token for a device with published keys before syncing', async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ user_id: userId, device_id: 'ACTIVE' }))
      .mockResolvedValueOnce(Response.json({ device_keys: { [userId]: { ACTIVE: { device_id: 'ACTIVE' } } } }))
    await expect(new MatrixClient(base).loginWithToken(token)).rejects.toMatchObject({
      code: 'MATRIX_SHARED_DEVICE_SESSION'
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock).toHaveBeenLastCalledWith(
      `${prefix}v3/keys/query`,
      expect.objectContaining({
        method: 'POST',
        headers: new Headers({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }),
        body: JSON.stringify({ device_keys: { [userId]: ['ACTIVE'] } })
      })
    )
  })

  it.each([
    [404, 'M_UNRECOGNIZED'],
    [501, undefined],
    [400, 'M_UNRECOGNIZED']
  ])('accepts a dedicated token when key queries are unsupported (%s %s)', async (status, errcode) => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ user_id: userId, device_id: 'DEDICATED' }))
      .mockResolvedValueOnce(Response.json({ errcode }, { status }))
    await expect(new MatrixClient(base).loginWithToken(token)).resolves.toMatchObject({
      accessToken: token,
      userId,
      deviceId: 'DEDICATED',
      ownedSession: false
    })
  })

  it.each([
    [401, 'M_FORBIDDEN', 'MATRIX_AUTH_FAILED'],
    [403, 'M_USER_DEACTIVATED', 'MATRIX_AUTH_FAILED'],
    [503, undefined, 'MATRIX_HOMESERVER_UNREACHABLE']
  ])('rejects a token when key queries fail (%s %s)', async (status, errcode, code) => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ user_id: userId, device_id: 'DEDICATED' }))
      .mockResolvedValueOnce(Response.json({ errcode }, { status }))
    await expect(new MatrixClient(base).loginWithToken(token)).rejects.toMatchObject({ code })
  })

  it('classifies authentication, room permission and TLS failures without exposing secrets', async () => {
    const client = new MatrixClient(base, token)
    fetchMock.mockResolvedValueOnce(Response.json({ errcode: 'M_FORBIDDEN', error: secret }, { status: 403 }))
    await expect(client.createRoom('Denied')).rejects.toMatchObject({
      code: 'MATRIX_ROOM_OPERATION_FAILED',
      message: t('common.matrix_error_room_operation_failed')
    })
    fetchMock.mockResolvedValueOnce(Response.json({ errcode: 'M_UNKNOWN_TOKEN', error: token }, { status: 403 }))
    await expect(client.loginWithToken(token)).rejects.toMatchObject({
      code: 'MATRIX_AUTH_FAILED',
      message: t('common.matrix_error_auth_failed')
    })
    fetchMock.mockRejectedValueOnce(new Error(`ERR_CERT_AUTHORITY_INVALID Authorization: Bearer ${token}`))
    await expect(client.loginWithToken(token)).rejects.toMatchObject({
      code: 'MATRIX_HOMESERVER_UNREACHABLE',
      message: t('common.matrix_error_certificate')
    })
    fetchMock
      .mockResolvedValueOnce(Response.json({ flows: [{ type: 'm.login.password' }] }))
      .mockResolvedValueOnce(Response.json({ errcode: 'M_FORBIDDEN', error: secret }, { status: 403 }))
    await expect(new MatrixClient(base).loginWithPassword('cherry', secret)).rejects.toMatchObject({
      code: 'MATRIX_AUTH_FAILED',
      message: t('common.matrix_error_auth_failed')
    })
  })

  it('lists joined rooms with name, alias, or ID and reports encryption from state or timeline', async () => {
    const client = new MatrixClient(base, token)
    const encryption = { type: 'm.room.encryption', state_key: '' }
    fetchMock.mockResolvedValueOnce(
      Response.json({
        next_batch: 'page',
        rooms: {
          join: {
            [roomId]: {
              state: { events: [{ type: 'm.room.name', state_key: '', content: { name: 'Lobby' } }, encryption] }
            },
            '!alias:example': {
              state: {
                events: [{ type: 'm.room.canonical_alias', state_key: '', content: { alias: '#alias:example' } }]
              },
              timeline: { events: [encryption] }
            },
            '!third:example': {}
          },
          invite: { '!invite:example': {} }
        }
      })
    )
    await expect(client.listRooms(userId)).resolves.toEqual([
      { roomId, label: 'Lobby', encrypted: true, canSend: true },
      { roomId: '!alias:example', label: '#alias:example', encrypted: true, canSend: true },
      { roomId: '!third:example', label: '!third:example', encrypted: false, canSend: true }
    ])
    const url = new URL(String(fetchMock.mock.calls[0][0]))
    expect(url.pathname).toBe('/prefix/_matrix/client/v3/sync')
    expect(url.searchParams.get('timeout')).toBe('0')
    expect(url.searchParams.has('since')).toBe(false)
    expect(JSON.parse(url.searchParams.get('filter')!)).toMatchObject({
      presence: { types: [] },
      room: { state: { types: expect.arrayContaining(['m.room.name', 'm.room.encryption']) }, timeline: { limit: 0 } }
    })
  })

  it('lists read-only rooms and honors explicit power levels and room-v12 creators', async () => {
    const power = (content: object) => ({ type: 'm.room.power_levels', state_key: '', content })
    const create = (sender: string, content: object) => ({ type: 'm.room.create', state_key: '', sender, content })
    fetchMock.mockResolvedValueOnce(
      Response.json({
        next_batch: 'rooms',
        rooms: {
          join: {
            '!read-only:example': { state: { events: [power({ events_default: 50 })] } },
            '!explicit:example': {
              state: { events: [power({ events: { 'm.room.message': '50' }, users: { [userId]: '50' } })] }
            },
            '!creator:example': {
              state: { events: [create(userId, { room_version: '12' }), power({ events_default: 50 })] }
            },
            '!additional:example': {
              state: {
                events: [
                  create('@other:example', { room_version: '12', additional_creators: [userId] }),
                  power({ events_default: 50 })
                ]
              }
            }
          }
        }
      })
    )
    await expect(new MatrixClient(base, token).listRooms(userId)).resolves.toEqual([
      expect.objectContaining({ roomId: '!read-only:example', canSend: false }),
      expect.objectContaining({ roomId: '!explicit:example', canSend: true }),
      expect.objectContaining({ roomId: '!creator:example', canSend: true }),
      expect.objectContaining({ roomId: '!additional:example', canSend: true })
    ])
  })

  it('allows creating a joined and unencrypted room even when sending requires more power', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ room_id: roomId })).mockResolvedValueOnce(
      Response.json({
        next_batch: 'page',
        rooms: {
          join: {
            [roomId]: {
              state: { events: [{ type: 'm.room.power_levels', state_key: '', content: { events_default: 50 } }] }
            }
          }
        }
      })
    )
    await expect(new MatrixClient(base, token).createRoom('Lobby')).resolves.toEqual({ roomId, label: 'Lobby' })
  })

  it('creates a private room and checks membership and encryption before returning it', async () => {
    const client = new MatrixClient(base, token)
    fetchMock
      .mockResolvedValueOnce(Response.json({ room_id: roomId }))
      .mockResolvedValueOnce(Response.json({ next_batch: 'page', rooms: { join: { [roomId]: {} } } }))
    await expect(client.createRoom('Lobby')).resolves.toEqual({ roomId, label: 'Lobby' })
    expect(fetchMock.mock.calls[0][0]).toBe(`${prefix}v3/createRoom`)
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
      name: 'Lobby',
      visibility: 'private',
      preset: 'private_chat'
    })
    const verification = new URL(String(fetchMock.mock.calls[1][0]))
    expect(JSON.parse(verification.searchParams.get('filter')!).room.rooms).toEqual([roomId])

    fetchMock.mockResolvedValueOnce(Response.json({ room_id: roomId })).mockResolvedValueOnce(
      Response.json({
        next_batch: 'page',
        rooms: { join: { [roomId]: { timeline: { events: [{ type: 'm.room.encryption', state_key: '' }] } } } }
      })
    )
    await expect(client.createRoom('Encrypted')).rejects.toMatchObject({ code: 'MATRIX_ROOM_ENCRYPTED' })

    fetchMock
      .mockResolvedValueOnce(Response.json({ room_id: roomId }))
      .mockResolvedValueOnce(Response.json({ next_batch: 'page', rooms: { join: {} } }))
    await expect(client.createRoom('Missing')).rejects.toMatchObject({ code: 'MATRIX_ROOM_OPERATION_FAILED' })

    fetchMock.mockClear().mockRejectedValueOnce(new DOMException('deadline exceeded', 'TimeoutError'))
    await expect(client.createRoom('Ambiguous')).rejects.toMatchObject({ code: 'MATRIX_ROOM_OPERATION_FAILED' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['HTTP seconds', '60', 1000],
    ['HTTP date', 'Tue, 01 Dec 2026 00:01:00 GMT', 1000],
    ['body fallback', '1.5', 60_000]
  ])('retries the same send only after the full 60-second %s delay', async (_source, header, retry_after_ms) => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-01T00:00:00Z'))
    const stop = new AbortController()
    fetchMock
      .mockResolvedValueOnce(Response.json({ retry_after_ms }, { status: 429, headers: { 'Retry-After': header } }))
      .mockResolvedValueOnce(Response.json({ event_id: '$ok' }))
    const sending = new MatrixClient(base, token).sendText(roomId, 'retry me', stop.signal)
    try {
      await vi.advanceTimersByTimeAsync(10_000)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(49_999)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      await sending
      expect(fetchMock.mock.calls[1][0]).toBe(fetchMock.mock.calls[0][0])
      expect(fetchMock.mock.calls[1][1]?.body).toBe(fetchMock.mock.calls[0][1]?.body)
    } finally {
      stop.abort()
      await sending.catch(() => undefined)
      vi.useRealTimers()
    }
  })

  it('cancels the delayed send retry when the session ends', async () => {
    vi.useFakeTimers()
    const stop = new AbortController()
    fetchMock.mockResolvedValueOnce(Response.json({ retry_after_ms: 60_000 }, { status: 429 }))
    const sending = new MatrixClient(base, token).sendText(roomId, 'cancel me', stop.signal)
    try {
      await vi.advanceTimersByTimeAsync(1000)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      stop.abort()
      await expect(sending).rejects.toMatchObject({ name: 'AbortError' })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally {
      stop.abort()
      await sending.catch(() => undefined)
      vi.useRealTimers()
    }
  })

  it('prioritizes Retry-After and retries one logical send with the same transaction and text', async () => {
    const client = new MatrixClient(base, token)
    fetchMock
      .mockResolvedValueOnce(
        Response.json(
          { retry_after_ms: 10_000 },
          {
            status: 429,
            headers: { 'Retry-After': '0' }
          }
        )
      )
      .mockResolvedValueOnce(Response.json({ event_id: '$ok' }))
    await client.sendText(roomId, 'hello', new AbortController().signal)
    const [first, second] = fetchMock.mock.calls
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(first[0]).toContain(`${prefix}v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/`)
    expect(first[1]?.method).toBe('PUT')
    expect(first[1]?.body).toBe(JSON.stringify({ msgtype: 'm.text', body: 'hello' }))
    expect(second[0]).toBe(first[0])
    expect(second[1]?.body).toBe(first[1]?.body)

    fetchMock
      .mockClear()
      .mockRejectedValueOnce(new Error('net::ERR_CONNECTION_RESET'))
      .mockResolvedValueOnce(Response.json({ event_id: '$second' }))
    await client.sendText(roomId, 'new text', new AbortController().signal)
    expect(fetchMock.mock.calls[0][0]).not.toBe(first[0])
    expect(fetchMock.mock.calls[1][0]).toBe(fetchMock.mock.calls[0][0])
  }, 3000)
})
