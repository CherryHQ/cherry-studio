import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DataApiErrorFactory } from '@shared/data/api/errors'
import { channelErrorCodes } from '@shared/ipc/errors/channel'

const { appGetMock, createChannelMock, deleteChannelMock, getPathMock, readFileMock, updateChannelMock } = vi.hoisted(
  () => ({
    appGetMock: vi.fn(),
    createChannelMock: vi.fn(),
    deleteChannelMock: vi.fn(),
    getPathMock: vi.fn(),
    readFileMock: vi.fn(),
    updateChannelMock: vi.fn()
  })
)

vi.mock('@application', () => ({ application: { get: appGetMock, getPath: getPathMock } }))
vi.mock('fs', () => ({ default: { promises: { readFile: readFileMock } } }))
vi.mock('@main/ai/channels', () => ({
  createAgentChannel: createChannelMock,
  deleteAgentChannel: deleteChannelMock,
  updateAgentChannel: updateChannelMock
}))

const matrixMocks = vi.hoisted(() => ({
  getChannel: vi.fn(),
  listChannels: vi.fn(),
  fetch: vi.fn(),
  available: vi.fn()
}))
vi.mock('@data/services/AgentChannelService', () => ({
  agentChannelService: { getChannel: matrixMocks.getChannel, listChannels: matrixMocks.listChannels }
}))
vi.mock('electron', () => ({
  net: { fetch: matrixMocks.fetch },
  safeStorage: {
    isEncryptionAvailable: matrixMocks.available,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    decryptString: (data: Buffer) => Buffer.from(data).reverse().toString('utf8'),
    encryptString: (text: string) => Buffer.from(text).reverse()
  }
}))
vi.mock('@main/i18n', () => ({ t: (key: string) => key }))

import { matrixCredentialStore } from '@main/ai/channels/adapters/matrix/MatrixCredentialStore'

import { channelHandlers } from '../channel'

const channelManager = { getChannelLogs: vi.fn() }
const ctx = { senderId: 'w1' }

beforeEach(() => {
  vi.clearAllMocks()
  getPathMock.mockReturnValue('/tokens/weixin_bot_c1.json')
  appGetMock.mockImplementation((name: string) => {
    if (name === 'ChannelManager') return channelManager
    throw new Error(`Unexpected application.get(${name})`)
  })
})

describe('channelHandlers', () => {
  it('create persists desired state through the channel command', async () => {
    const channel = {
      id: 'c1',
      type: 'telegram',
      name: 'Bot',
      workspace: { type: 'system' },
      config: { bot_token: 'token' },
      isActive: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    }
    createChannelMock.mockReturnValue(channel)
    const input = {
      type: 'telegram' as const,
      name: 'Bot',
      workspace: { type: 'system' as const },
      config: { bot_token: 'token' },
      isActive: true
    }

    await expect(channelHandlers['channel.create'](input, ctx)).resolves.toBe(channel)
    expect(createChannelMock).toHaveBeenCalledWith(input)
  })

  it('update exposes service validation as a channel-domain IPC error', async () => {
    updateChannelMock.mockImplementation(() => {
      throw DataApiErrorFactory.validation({ bot_token: ['Required'] })
    })

    await expect(
      channelHandlers['channel.update']({ channelId: 'c1', updates: { isActive: true } }, ctx)
    ).rejects.toMatchObject({ code: channelErrorCodes.CHANNEL_CONFIG_INVALID })
  })

  it('delete reports a missing channel with a stable domain error', async () => {
    deleteChannelMock.mockResolvedValue(false)

    await expect(channelHandlers['channel.delete']({ channelId: 'missing' }, ctx)).rejects.toMatchObject({
      code: channelErrorCodes.CHANNEL_NOT_FOUND
    })
  })

  it('wechat.has_credentials returns exists + userId when the token file parses', async () => {
    readFileMock.mockResolvedValue(JSON.stringify({ userId: 'u1' }))
    expect(await channelHandlers['channel.wechat.has_credentials']('c1', ctx)).toEqual({ exists: true, userId: 'u1' })
    expect(getPathMock).toHaveBeenCalledWith('feature.agents.channels', 'weixin_bot_c1.json')
  })

  it('wechat.has_credentials returns { exists: false } on any read/parse failure', async () => {
    readFileMock.mockRejectedValue(new Error('nope'))
    expect(await channelHandlers['channel.wechat.has_credentials']('c1', ctx)).toEqual({ exists: false })
  })

  it('get_logs delegates to ChannelManager', async () => {
    channelManager.getChannelLogs.mockReturnValue([{ timestamp: 1, level: 'info', message: 'm', channelId: 'c1' }])
    expect(await channelHandlers['channel.get_logs']('c1', ctx)).toEqual([
      { timestamp: 1, level: 'info', message: 'm', channelId: 'c1' }
    ])
    expect(channelManager.getChannelLogs).toHaveBeenCalledWith('c1')
  })
})

describe('Matrix channel IPC', () => {
  const id = 'matrix-1'
  const homeserverUrl = 'https://matrix.example'
  const userId = '@cherry:example'
  const roomId = '!room:example'
  const oldToken = 'fixture-previous-session'
  const newToken = 'fixture-new-session'
  const config = { homeserver_url: homeserverUrl, user_id: userId, room_id: roomId }
  let dir: string
  let file: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'matrix-ipc-'))
    file = join(dir, `matrix_cred_${id}.enc`)
    getPathMock.mockReturnValue(file)
    matrixMocks.getChannel.mockReset().mockReturnValue({ id, type: 'matrix', config, isActive: true })
    matrixMocks.listChannels.mockReset().mockReturnValue([])
    matrixMocks.fetch.mockReset()
    matrixMocks.available.mockReturnValue(true)
    updateChannelMock.mockReset()
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const passwordLogin = () => {
    matrixMocks.fetch
      .mockResolvedValueOnce(Response.json({ versions: ['v1.1'] }))
      .mockResolvedValueOnce(Response.json({ flows: [{ type: 'm.login.password' }] }))
      .mockResolvedValueOnce(Response.json({ user_id: userId, access_token: newToken, device_id: 'CHERRY' }))
    return channelHandlers['channel.matrix.login'](
      {
        channelId: id,
        homeserverUrl,
        auth: { mode: 'password', username: 'cherry', password: 'fixture-password' }
      },
      ctx
    )
  }

  it('keeps the current binding for the same account and revokes only the replaced owned session', async () => {
    await matrixCredentialStore.save(id, { homeserverUrl, userId, accessToken: oldToken, ownedSession: true })
    await expect(passwordLogin()).resolves.toEqual({ homeserverUrl, userId })
    expect(updateChannelMock).toHaveBeenCalledExactlyOnceWith(id, {
      configPatch: { homeserver_url: homeserverUrl, user_id: userId }
    })
    expect(matrixMocks.fetch).toHaveBeenLastCalledWith(
      `${homeserverUrl}/_matrix/client/v3/logout`,
      expect.objectContaining({
        method: 'POST',
        headers: new Headers({ Authorization: `Bearer ${oldToken}` })
      })
    )
    expect(updateChannelMock.mock.invocationCallOrder[0]).toBeLessThan(matrixMocks.fetch.mock.invocationCallOrder[3])
    await expect(matrixCredentialStore.load(id, { homeserverUrl, userId })).resolves.toMatchObject({
      accessToken: newToken,
      deviceId: 'CHERRY',
      ownedSession: true
    })
  })

  it('rejects a pasted token without a device ID before querying keys, syncing, or saving credentials', async () => {
    matrixMocks.fetch
      .mockResolvedValueOnce(Response.json({ versions: ['v1.1'] }))
      .mockResolvedValueOnce(Response.json({ user_id: userId }))
    await expect(
      channelHandlers['channel.matrix.login'](
        { channelId: id, homeserverUrl, auth: { mode: 'token', accessToken: newToken } },
        ctx
      )
    ).rejects.toMatchObject({ code: 'MATRIX_DEVICE_ID_MISSING' })
    expect(matrixMocks.fetch).toHaveBeenCalledTimes(2)
    expect(updateChannelMock).not.toHaveBeenCalled()
    await expect(matrixCredentialStore.read(id)).resolves.toBeNull()
  })

  it('rejects published device keys before syncing, updating, or writing credentials', async () => {
    matrixMocks.fetch
      .mockResolvedValueOnce(Response.json({ versions: ['v1.1'] }))
      .mockResolvedValueOnce(Response.json({ user_id: userId, device_id: 'ACTIVE' }))
      .mockResolvedValueOnce(Response.json({ device_keys: { [userId]: { ACTIVE: { device_id: 'ACTIVE' } } } }))
    await expect(
      channelHandlers['channel.matrix.login'](
        { channelId: id, homeserverUrl, auth: { mode: 'token', accessToken: newToken } },
        ctx
      )
    ).rejects.toMatchObject({ code: 'MATRIX_SHARED_DEVICE_SESSION' })
    expect(matrixMocks.fetch).toHaveBeenCalledTimes(3)
    expect(updateChannelMock).not.toHaveBeenCalled()
    await expect(matrixCredentialStore.read(id)).resolves.toBeNull()
  })

  it('rejects reuse across Matrix channels and permits signing into the original channel again', async () => {
    const otherId = 'matrix-2'
    getPathMock.mockImplementation((_namespace, name) => join(dir, String(name)))
    matrixMocks.getChannel.mockImplementation((channelId) => ({ id: channelId, type: 'matrix', config }))
    matrixMocks.listChannels.mockReturnValue([{ id }, { id: otherId }])
    const login = (channelId: string) => {
      matrixMocks.fetch
        .mockResolvedValueOnce(Response.json({ versions: ['v1.1'] }))
        .mockResolvedValueOnce(Response.json({ user_id: userId, device_id: 'DEDICATED' }))
        .mockResolvedValueOnce(Response.json({ device_keys: { [userId]: {} } }))
      return channelHandlers['channel.matrix.login'](
        { channelId, homeserverUrl, auth: { mode: 'token', accessToken: newToken } },
        ctx
      )
    }
    await expect(login(id)).resolves.toEqual({ homeserverUrl, userId })
    await expect(login(otherId)).rejects.toMatchObject({ code: 'MATRIX_SHARED_DEVICE_SESSION' })
    await expect(matrixCredentialStore.read(otherId)).resolves.toBeNull()
    expect(updateChannelMock).toHaveBeenCalledTimes(1)
    await expect(login(id)).resolves.toEqual({ homeserverUrl, userId })
    expect(matrixMocks.listChannels).toHaveBeenCalledWith({ type: 'matrix' })
  })

  it('replaces unreadable ciphertext on explicit login without revoking a previous session', async () => {
    await writeFile(file, Buffer.from([0, 0xff, 4]))
    await expect(passwordLogin()).resolves.toEqual({ homeserverUrl, userId })
    expect(updateChannelMock).toHaveBeenCalledExactlyOnceWith(id, {
      configPatch: { homeserver_url: homeserverUrl, user_id: userId }
    })
    await expect(matrixCredentialStore.load(id, { homeserverUrl, userId })).resolves.toMatchObject({
      accessToken: newToken,
      ownedSession: true
    })
    expect(matrixMocks.fetch).not.toHaveBeenCalledWith(`${homeserverUrl}/_matrix/client/v3/logout`, expect.anything())
  })

  it('saves a replacement token for the same Matrix device without logging out the old session', async () => {
    await matrixCredentialStore.save(id, {
      homeserverUrl,
      userId,
      accessToken: oldToken,
      deviceId: 'DEDICATED',
      ownedSession: true
    })
    matrixMocks.fetch
      .mockResolvedValueOnce(Response.json({ versions: ['v1.1'] }))
      .mockResolvedValueOnce(Response.json({ user_id: userId, device_id: 'DEDICATED' }))
      .mockResolvedValueOnce(Response.json({ device_keys: {} }))
    await expect(
      channelHandlers['channel.matrix.login'](
        {
          channelId: id,
          homeserverUrl: 'https://MATRIX.example/',
          auth: { mode: 'token', accessToken: newToken }
        },
        ctx
      )
    ).resolves.toEqual({ homeserverUrl, userId })
    await expect(matrixCredentialStore.load(id, { homeserverUrl, userId })).resolves.toMatchObject({
      accessToken: newToken,
      deviceId: 'DEDICATED'
    })
    expect(matrixMocks.fetch).not.toHaveBeenCalledWith(`${homeserverUrl}/_matrix/client/v3/logout`, expect.anything())
  })

  it('switches account, clears the room binding, and logs out the old owned session', async () => {
    const nextUserId = '@another:example'
    await matrixCredentialStore.save(id, {
      homeserverUrl,
      userId,
      accessToken: oldToken,
      deviceId: 'DEDICATED',
      ownedSession: true
    })
    matrixMocks.fetch
      .mockResolvedValueOnce(Response.json({ versions: ['v1.1'] }))
      .mockResolvedValueOnce(Response.json({ user_id: nextUserId, device_id: 'DEDICATED' }))
      .mockResolvedValueOnce(Response.json({ device_keys: {} }))
    await expect(
      channelHandlers['channel.matrix.login'](
        {
          channelId: id,
          homeserverUrl,
          auth: { mode: 'token', accessToken: newToken }
        },
        ctx
      )
    ).resolves.toEqual({ homeserverUrl, userId: nextUserId })
    expect(updateChannelMock).toHaveBeenCalledExactlyOnceWith(id, {
      isActive: false,
      config: { homeserver_url: homeserverUrl, user_id: nextUserId }
    })
    expect(matrixMocks.fetch).toHaveBeenLastCalledWith(
      `${homeserverUrl}/_matrix/client/v3/logout`,
      expect.objectContaining({ method: 'POST', headers: new Headers({ Authorization: `Bearer ${oldToken}` }) })
    )
    await expect(matrixCredentialStore.load(id, { homeserverUrl, userId: nextUserId })).resolves.toMatchObject({
      accessToken: newToken
    })
  })

  it.each(['readable', 'unreadable'])(
    'restores the previous %s ciphertext and revokes the new session when the database update fails',
    async (state) => {
      if (state === 'readable') {
        await matrixCredentialStore.save(id, { homeserverUrl, userId, accessToken: oldToken, ownedSession: true })
      } else {
        await writeFile(file, Buffer.from([0, 0xff, 4]))
      }
      const before = await readFile(file)
      updateChannelMock.mockImplementationOnce(() => {
        throw DataApiErrorFactory.validation({ config: ['Rejected'] })
      })
      await expect(passwordLogin()).rejects.toMatchObject({ code: channelErrorCodes.CHANNEL_CONFIG_INVALID })
      expect(await readFile(file)).toEqual(before)
      expect(matrixMocks.fetch).toHaveBeenLastCalledWith(
        `${homeserverUrl}/_matrix/client/v3/logout`,
        expect.objectContaining({
          method: 'POST',
          headers: new Headers({ Authorization: `Bearer ${newToken}` })
        })
      )
    }
  )

  it('serializes Matrix configuration updates with credential replacement', async () => {
    const response = Promise.withResolvers<Response>()
    matrixMocks.fetch
      .mockResolvedValueOnce(Response.json({ versions: ['v1.1'] }))
      .mockReturnValueOnce(response.promise)
      .mockResolvedValueOnce(Response.json({ device_keys: {} }))
    const login = channelHandlers['channel.matrix.login'](
      {
        channelId: id,
        homeserverUrl,
        auth: { mode: 'token', accessToken: newToken }
      },
      ctx
    )
    await vi.waitFor(() => expect(matrixMocks.fetch).toHaveBeenCalledTimes(2))
    const update = channelHandlers['channel.update']({ channelId: id, updates: { isActive: true } }, ctx)
    const updatesBeforeAuthentication = updateChannelMock.mock.calls.length
    response.resolve(Response.json({ user_id: userId, device_id: 'DEDICATED' }))
    await login
    await update
    expect(updatesBeforeAuthentication).toBe(0)
    expect(updateChannelMock.mock.calls).toEqual([
      [id, { configPatch: { homeserver_url: homeserverUrl, user_id: userId } }],
      [id, { isActive: true }]
    ])
  })

  it('maps invalid URL and locked storage before issuing any remote call', async () => {
    const input = { channelId: id, homeserverUrl, auth: { mode: 'token' as const, accessToken: newToken } }
    await expect(
      channelHandlers['channel.matrix.login'](
        {
          ...input,
          homeserverUrl: 'ftp://matrix.example'
        },
        ctx
      )
    ).rejects.toMatchObject({ code: channelErrorCodes.MATRIX_INVALID_HOMESERVER_URL })
    matrixMocks.available.mockReturnValue(false)
    matrixMocks.fetch.mockResolvedValueOnce(Response.json({ versions: ['v1.1'] }))
    await expect(channelHandlers['channel.matrix.login'](input, ctx)).rejects.toMatchObject({
      code: channelErrorCodes.MATRIX_SECURE_STORAGE_UNAVAILABLE
    })
    expect(matrixMocks.fetch).not.toHaveBeenCalled()
    expect(updateChannelMock).not.toHaveBeenCalled()
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('validates channel ownership and maps room endpoint results and errors', async () => {
    matrixMocks.getChannel.mockReturnValueOnce(null).mockReturnValueOnce({ id, type: 'slack', config })
    await expect(channelHandlers['channel.matrix.list_rooms']({ channelId: id }, ctx)).rejects.toMatchObject({
      code: channelErrorCodes.CHANNEL_NOT_FOUND
    })
    await expect(
      channelHandlers['channel.matrix.create_room']({ channelId: id, name: 'Lobby' }, ctx)
    ).rejects.toMatchObject({
      code: channelErrorCodes.CHANNEL_CONFIG_INVALID
    })
    expect(matrixMocks.fetch).not.toHaveBeenCalled()
    await expect(channelHandlers['channel.matrix.list_rooms']({ channelId: id }, ctx)).rejects.toMatchObject({
      code: channelErrorCodes.MATRIX_AUTH_FAILED
    })
    await matrixCredentialStore.save(id, {
      homeserverUrl,
      userId,
      accessToken: oldToken,
      deviceId: 'DEDICATED',
      ownedSession: false
    })
    const joined = () => Response.json({ next_batch: 'cursor', rooms: { join: { [roomId]: {} } } })
    matrixMocks.fetch
      .mockResolvedValueOnce(joined())
      .mockResolvedValueOnce(Response.json({ room_id: roomId }))
      .mockResolvedValueOnce(joined())
      .mockResolvedValueOnce(Response.json({ error: oldToken }, { status: 403 }))
    await expect(channelHandlers['channel.matrix.list_rooms']({ channelId: id }, ctx)).resolves.toEqual([
      { roomId, label: roomId, encrypted: false, canSend: true }
    ])
    await expect(channelHandlers['channel.matrix.create_room']({ channelId: id, name: 'Lobby' }, ctx)).resolves.toEqual(
      { roomId, label: 'Lobby' }
    )
    await expect(
      channelHandlers['channel.matrix.create_room']({ channelId: id, name: 'Denied' }, ctx)
    ).rejects.toMatchObject({
      code: channelErrorCodes.MATRIX_ROOM_OPERATION_FAILED,
      message: 'common.matrix_error_room_operation_failed'
    })
  })
})
