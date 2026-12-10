import fs from 'fs'

import { application } from '@application'
import { agentChannelService } from '@data/services/AgentChannelService'
import { createAgentChannel, deleteAgentChannel, updateAgentChannel } from '@main/ai/channels'
// oxlint-disable-next-line barrel/closed -- Matrix protocol is private to channels and setup IPC.
import { logoutOwnedMatrixSession, MatrixClient } from '@main/ai/channels/adapters/matrix/MatrixClient'
// oxlint-disable-next-line barrel/closed -- Credentials are private to channels and setup IPC.
import { matrixCredentialLock, matrixCredentialStore } from '@main/ai/channels/adapters/matrix/MatrixCredentialStore'
// oxlint-disable-next-line barrel/closed -- IPC converts the private Matrix domain error at its boundary.
import { MatrixClientError } from '@main/ai/channels/adapters/matrix/matrixErrors'
import { ErrorCode, isDataApiError } from '@shared/data/api/errors'
import { normalizeMatrixHomeserverUrl } from '@shared/data/types/channel'
import { channelErrorCodes } from '@shared/ipc/errors/channel'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { channelRequestSchemas } from '@shared/ipc/schemas/channel'
import type { IpcHandlersFor } from '@shared/ipc/types'
import { KeyedMutex } from '@shared/utils/async'

const matrixDeviceLock = new KeyedMutex()

async function exposeChannelError<T>(operation: () => T | Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (error instanceof MatrixClientError) throw new IpcError(error.code, error.message)
    if (isDataApiError(error) && error.code === ErrorCode.NOT_FOUND) {
      throw new IpcError(channelErrorCodes.CHANNEL_NOT_FOUND, error.message)
    }
    if (isDataApiError(error) && error.code === ErrorCode.VALIDATION_ERROR) {
      throw new IpcError(channelErrorCodes.CHANNEL_CONFIG_INVALID, error.message, error.details)
    }
    throw error
  }
}

function getMatrixChannel(channelId: string) {
  const channel = agentChannelService.getChannel(channelId)
  if (!channel) throw new IpcError(channelErrorCodes.CHANNEL_NOT_FOUND, `Channel with id '${channelId}' not found`)
  if (channel.type !== 'matrix') throw new MatrixClientError('CHANNEL_CONFIG_INVALID')
  return channel
}

async function loadMatrixClient(channelId: string) {
  const { id, config } = getMatrixChannel(channelId)
  const credential = await matrixCredentialStore.load(id, {
    homeserverUrl: config.homeserver_url,
    userId: config.user_id
  })
  return { client: new MatrixClient(credential.homeserverUrl, credential.accessToken), userId: credential.userId }
}

/**
 * Channel-domain request handlers. `wechat.has_credentials` is self-contained (reads the
 * bot token file, returns whether it exists) — it does not touch ChannelManager; the log /
 * log queries delegate to ChannelManager. The channel.* events are emitted by the adapters / ChannelManager.
 */
export const channelHandlers: IpcHandlersFor<typeof channelRequestSchemas> = {
  'channel.qr_login.begin': async ({ channelId, requestId }, { senderId }) =>
    application.get('ChannelManager').beginQrLogin(senderId, channelId, requestId),
  'channel.qr_login.cancel': async ({ channelId, requestId }, { senderId }) =>
    application.get('ChannelManager').cancelQrLogin(senderId, channelId, requestId),
  'channel.registration.begin': async ({ channelId, requestId }, { senderId }) =>
    application.get('ChannelManager').registration.begin(senderId, channelId, requestId),
  'channel.registration.poll': async ({ requestId }, { senderId }) =>
    application.get('ChannelManager').registration.poll(senderId, requestId),
  'channel.registration.cancel': async ({ requestId }, { senderId }) =>
    application.get('ChannelManager').registration.cancel(senderId, requestId),
  'channel.create': async (input) => exposeChannelError(() => createAgentChannel(input)),
  'channel.update': async ({ channelId, updates }) =>
    exposeChannelError(() => {
      const update = () => updateAgentChannel(channelId, updates)
      if (agentChannelService.getChannel(channelId)?.type === 'matrix') {
        return matrixCredentialLock.runExclusive(channelId, update)
      }
      return update()
    }),
  'channel.delete': async ({ channelId }) => {
    await exposeChannelError(async () => {
      if (!(await deleteAgentChannel(channelId))) {
        throw new IpcError(channelErrorCodes.CHANNEL_NOT_FOUND, `Channel with id '${channelId}' not found`)
      }
    })
  },
  'channel.wechat.has_credentials': async (channelId) => {
    const tokenPath = application.getPath('feature.agents.channels', `weixin_bot_${channelId}.json`)
    try {
      const raw = await fs.promises.readFile(tokenPath, 'utf8')
      const parsed = JSON.parse(raw)
      return channelRequestSchemas['channel.wechat.has_credentials'].output.parse({
        exists: true,
        userId: parsed.userId
      })
    } catch {
      return { exists: false }
    }
  },
  'channel.matrix.login': async ({ channelId, homeserverUrl, auth }) =>
    exposeChannelError(() =>
      matrixCredentialLock.runExclusive(channelId, async () => {
        const { id } = getMatrixChannel(channelId)
        const client = new MatrixClient(homeserverUrl)
        matrixCredentialStore.requireSafeStorage()
        await client.checkVersions()
        const credential =
          auth.mode === 'password'
            ? await client.loginWithPassword(auth.username, auth.password)
            : await client.loginWithToken(auth.accessToken)
        let previous: Awaited<ReturnType<typeof matrixCredentialStore.save>>
        const { homeserverUrl: server, userId, deviceId } = credential
        const releaseDevice = deviceId && (await matrixDeviceLock.acquire(JSON.stringify([server, userId, deviceId])))
        try {
          if (deviceId) {
            for (const other of agentChannelService.listChannels({ type: 'matrix' })) {
              if (other.id === id) continue
              const stored = await matrixCredentialStore.read(other.id).catch(() => null)
              if (
                stored?.credential.homeserverUrl === server &&
                stored.credential.userId === userId &&
                stored.credential.deviceId === deviceId
              ) {
                throw new MatrixClientError('MATRIX_SHARED_DEVICE_SESSION')
              }
            }
          }
          previous = await matrixCredentialStore.save(id, credential)
          try {
            const { config } = getMatrixChannel(id)
            const sameAccount =
              config.homeserver_url === credential.homeserverUrl && config.user_id === credential.userId
            const publicConfig = { homeserver_url: credential.homeserverUrl, user_id: credential.userId }
            updateAgentChannel(
              id,
              sameAccount ? { configPatch: publicConfig } : { isActive: false, config: publicConfig }
            )
          } catch (error) {
            if (previous) await matrixCredentialStore.restore(id, previous.sealed)
            else await matrixCredentialStore.remove(id)
            throw error
          }
        } catch (error) {
          await logoutOwnedMatrixSession(credential)
          throw error
        } finally {
          if (releaseDevice) releaseDevice()
        }
        const previousCredential = previous?.credential
        if (previousCredential && previousCredential.accessToken !== credential.accessToken) {
          const sameDevice =
            deviceId &&
            previousCredential.deviceId === deviceId &&
            previousCredential.userId === userId &&
            normalizeMatrixHomeserverUrl(previousCredential.homeserverUrl) === server
          if (!sameDevice) await logoutOwnedMatrixSession(previousCredential)
        }
        return { homeserverUrl: credential.homeserverUrl, userId: credential.userId }
      })
    ),
  'channel.matrix.list_rooms': async ({ channelId }) =>
    exposeChannelError(async () => {
      const { client, userId } = await loadMatrixClient(channelId)
      return client.listRooms(userId)
    }),
  'channel.matrix.create_room': async ({ channelId, name }) =>
    exposeChannelError(async () => {
      const { client } = await loadMatrixClient(channelId)
      return client.createRoom(name)
    }),
  'channel.get_logs': async (channelId) => application.get('ChannelManager').getChannelLogs(channelId)
}
