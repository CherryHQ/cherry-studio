import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

import { net } from 'electron'
import * as z from 'zod'

import { MatrixRoomIdSchema, normalizeMatrixHomeserverUrl } from '@shared/data/types/channel'
import { clampSurrogateBoundary } from '@shared/utils/text'

import { findMessageSplitIndex } from '../../utils'
import type { MatrixSealedCredential } from './MatrixCredentialStore'
import { MatrixClientError, matrixNetworkError, matrixResponseError } from './matrixErrors'

const versionsSchema = z.object({ versions: z.array(z.string()) })
const loginFlowsSchema = z.object({ flows: z.array(z.object({ type: z.string() })) })
const whoAmISchema = z.object({ user_id: z.string().trim().min(1), device_id: z.string().min(1).optional() })
const deviceKeysSchema = z.object({
  device_keys: z.record(z.string(), z.record(z.string(), z.record(z.string(), z.unknown()))).optional()
})
const loginSchema = whoAmISchema.extend({ access_token: z.string().min(1), device_id: z.string().min(1) })
const createRoomSchema = z.object({ room_id: MatrixRoomIdSchema })
const sentEventSchema = z.object({ event_id: z.string().min(1) })
const errorResponseSchema = z.object({ errcode: z.unknown().optional(), retry_after_ms: z.unknown().optional() })
const eventSchema = z.object({
  type: z.string(),
  state_key: z.string().optional(),
  event_id: z.string().optional(),
  sender: z.string().optional(),
  content: z.record(z.string(), z.unknown()).optional()
})
const roomSchema = z.object({
  state: z.object({ events: z.array(eventSchema).optional() }).optional(),
  timeline: z
    .object({
      events: z.array(eventSchema).optional(),
      limited: z.boolean().optional(),
      prev_batch: z.string().min(1).optional()
    })
    .optional()
})
const roomMessagesSchema = z.object({ chunk: z.array(eventSchema), end: z.string().min(1).optional() })
const syncSchema = z.object({
  next_batch: z.string().min(1),
  rooms: z
    .object({
      join: z.record(z.string(), roomSchema).optional(),
      leave: z.record(z.string(), z.unknown()).optional()
    })
    .optional()
})
export type MatrixRoom = z.infer<typeof roomSchema>

export function roomEvents(room: MatrixRoom | undefined) {
  return [...(room?.state?.events ?? []), ...(room?.timeline?.events ?? [])]
}

export function isRoomEncrypted(room: MatrixRoom | undefined): boolean {
  return roomEvents(room).some((event) => event.type === 'm.room.encryption' && event.state_key === '')
}

function isRoomV12Creator(room: MatrixRoom | undefined, userId: string): boolean {
  const create = roomEvents(room).find((event) => event.type === 'm.room.create' && event.state_key === '')
  const version = create?.content?.room_version
  if ((parsePowerLevel(version) ?? 0) < 12) return false
  const additionalCreators = create?.content?.additional_creators
  return create?.sender === userId || (Array.isArray(additionalCreators) && additionalCreators.includes(userId))
}

function parsePowerLevel(value: unknown): number | undefined {
  const level = typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : value
  return typeof level === 'number' && Number.isInteger(level) ? level : undefined
}

const powerLevelsSchema = z.object({
  events: z.record(z.string(), z.unknown()).optional().catch(undefined),
  events_default: z.unknown().optional(),
  users: z.record(z.string(), z.unknown()).optional().catch(undefined),
  users_default: z.unknown().optional()
})

function canSendRoomMessages(room: MatrixRoom, userId: string): boolean {
  const event = roomEvents(room).findLast((event) => event.type === 'm.room.power_levels' && event.state_key === '')
  if (!event || isRoomV12Creator(room, userId)) return true
  const content = powerLevelsSchema.safeParse(event.content).data
  const required = parsePowerLevel(content?.events?.['m.room.message']) ?? parsePowerLevel(content?.events_default) ?? 0
  const actual = parsePowerLevel(content?.users?.[userId]) ?? parsePowerLevel(content?.users_default) ?? 0
  return actual >= required
}

const ignoredEvents = { types: [] }
const baseFilter = { presence: ignoredEvents, account_data: ignoredEvents }
const baseRoomFilter = { ephemeral: ignoredEvents, account_data: ignoredEvents }
const roomListFilter = {
  ...baseFilter,
  room: {
    ...baseRoomFilter,
    state: {
      types: ['m.room.create', 'm.room.name', 'm.room.canonical_alias', 'm.room.encryption', 'm.room.power_levels']
    },
    timeline: { limit: 0 }
  }
}
const runtimeStateTypes = ['m.room.create', 'm.room.encryption', 'm.room.member', 'm.room.power_levels']
const runtimeTimelineTypes = ['m.room.message', 'm.room.encryption', 'm.room.member', 'm.room.power_levels']

function textContent(body: string) {
  return { msgtype: 'm.text', body }
}

function textContentBytes(body: string): number {
  return Buffer.byteLength(JSON.stringify(textContent(body)), 'utf8')
}

export function splitMatrixText(text: string, maxContentBytes = 32_768): string[] {
  const maxBodyBytes = maxContentBytes - textContentBytes('')
  if (maxBodyBytes < 0) throw new RangeError('Matrix content budget cannot fit an empty message')
  if (!text.length) return ['']

  const chunks: string[] = []
  let offset = 0
  while (offset < text.length) {
    let low = offset + 1
    let high = Math.min(text.length, offset + maxBodyBytes)
    let end = clampSurrogateBoundary(text, high)
    if (textContentBytes(text.slice(offset, end)) > maxContentBytes) {
      end = offset
      while (low <= high) {
        const mid = Math.floor((low + high) / 2)
        const boundary = clampSurrogateBoundary(text, mid)
        if (textContentBytes(text.slice(offset, boundary)) <= maxContentBytes) {
          end = boundary
          low = mid + 1
        } else {
          high = mid - 1
        }
      }
    }
    if (end === offset) throw new RangeError('Matrix content budget cannot fit the next character')
    if (end < text.length) end = offset + findMessageSplitIndex(text.slice(offset, end))
    chunks.push(text.slice(offset, end))
    offset = end
  }
  return chunks
}

type RequestOptions = {
  path: string
  method?: 'POST' | 'PUT'
  body?: object
  password?: string
  token?: string
  timeout?: number
  signal?: AbortSignal
  fallback?: MatrixClientError['code']
  forbiddenCode?: MatrixClientError['code']
  acceptError?: (status: number, errcode: unknown) => boolean
}

export class MatrixClient {
  readonly homeserverUrl: string

  constructor(
    homeserverUrl: string,
    private readonly accessToken?: string
  ) {
    const normalized = normalizeMatrixHomeserverUrl(homeserverUrl)
    if (!normalized) throw new MatrixClientError('MATRIX_INVALID_HOMESERVER_URL')
    this.homeserverUrl = normalized
  }

  private async request<T>(schema: z.ZodType<T>, options: RequestOptions): Promise<T> {
    const { path, method, body, password, token = this.accessToken, timeout = 15_000, signal } = options
    const fallback = options.fallback ?? 'MATRIX_ROOM_OPERATION_FAILED'
    const deadline = AbortSignal.timeout(timeout)
    const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline
    let response: Response
    try {
      const headers = new Headers()
      if (token) headers.set('Authorization', `Bearer ${token}`)
      if (body) headers.set('Content-Type', 'application/json')
      response = await net.fetch(`${this.homeserverUrl}/_matrix/client/${path}`, {
        method: method ?? 'GET',
        headers,
        body: body && JSON.stringify(body),
        redirect: 'error',
        credentials: 'omit',
        signal: requestSignal
      })
    } catch (error) {
      signal?.throwIfAborted()
      throw matrixNetworkError(error, [password, token])
    }
    if (response.status === 401) {
      void response.body?.cancel().catch(() => undefined)
      throw new MatrixClientError('MATRIX_AUTH_FAILED')
    }
    let data: unknown
    try {
      data = await response.json()
    } catch (error) {
      signal?.throwIfAborted()
      if (response.ok && !(error instanceof SyntaxError)) throw matrixNetworkError(error, [password, token])
    }
    signal?.throwIfAborted()
    if (!response.ok) {
      const remote = errorResponseSchema.safeParse(data).data
      const error = matrixResponseError(
        response.status,
        remote?.errcode,
        response.status === 403 && remote?.errcode === 'M_FORBIDDEN' ? (options.forbiddenCode ?? fallback) : fallback,
        response.headers.get('Retry-After'),
        remote?.retry_after_ms
      )
      if (error.code === 'MATRIX_AUTH_FAILED' || !options.acceptError?.(response.status, remote?.errcode)) {
        throw error
      }
      data = {}
    }
    const result = schema.safeParse(data)
    if (!result.success) throw new MatrixClientError(fallback)
    return result.data
  }

  async checkVersions(): Promise<void> {
    const { versions } = await this.request(versionsSchema, {
      path: 'versions',
      fallback: 'MATRIX_UNSUPPORTED_HOMESERVER'
    })
    const supported = versions.some((version) => {
      const parts = /^v(\d+)\.(\d+)/.exec(version)
      return parts && (Number(parts[1]) > 1 || (Number(parts[1]) === 1 && Number(parts[2]) >= 1))
    })
    if (!supported) throw new MatrixClientError('MATRIX_UNSUPPORTED_HOMESERVER')
  }

  async loginWithPassword(username: string, password: string): Promise<MatrixSealedCredential> {
    const { flows } = await this.request(loginFlowsSchema, {
      path: 'v3/login',
      fallback: 'MATRIX_PASSWORD_LOGIN_UNSUPPORTED'
    })
    if (!flows.some((flow) => flow.type === 'm.login.password')) {
      throw new MatrixClientError('MATRIX_PASSWORD_LOGIN_UNSUPPORTED')
    }
    const result = await this.request(loginSchema, {
      path: 'v3/login',
      method: 'POST',
      body: {
        type: 'm.login.password',
        identifier: { type: 'm.id.user', user: username },
        password,
        initial_device_display_name: 'Cherry Studio'
      },
      password,
      fallback: 'MATRIX_AUTH_FAILED'
    })
    return {
      accessToken: result.access_token,
      homeserverUrl: this.homeserverUrl,
      userId: result.user_id,
      deviceId: result.device_id,
      ownedSession: true
    }
  }

  async loginWithToken(accessToken: string): Promise<MatrixSealedCredential> {
    const { user_id: userId, device_id: deviceId } = await this.request(whoAmISchema, {
      path: 'v3/account/whoami',
      token: accessToken,
      fallback: 'MATRIX_AUTH_FAILED'
    })
    if (!deviceId) throw new MatrixClientError('MATRIX_DEVICE_ID_MISSING')
    const { device_keys } = await this.request(deviceKeysSchema, {
      path: 'v3/keys/query',
      method: 'POST',
      token: accessToken,
      body: { device_keys: { [userId]: [deviceId] } },
      fallback: 'MATRIX_HOMESERVER_UNREACHABLE',
      acceptError: (status, errcode) => status === 404 || status === 501 || errcode === 'M_UNRECOGNIZED'
    })
    if (Object.keys(device_keys?.[userId]?.[deviceId] ?? {}).length) {
      throw new MatrixClientError('MATRIX_SHARED_DEVICE_SESSION')
    }
    return { accessToken, homeserverUrl: this.homeserverUrl, userId, deviceId, ownedSession: false }
  }

  private sync(filter: object, since?: string, signal?: AbortSignal) {
    const query = new URLSearchParams({ timeout: since === undefined ? '0' : '30000', filter: JSON.stringify(filter) })
    if (since !== undefined) query.set('since', since)
    return this.request(syncSchema, {
      path: `v3/sync?${query}`,
      timeout: since === undefined ? 15_000 : 45_000,
      signal
    })
  }

  syncRoom(roomId: string, since?: string, signal?: AbortSignal) {
    return this.sync(
      {
        ...baseFilter,
        room: {
          ...baseRoomFilter,
          rooms: [roomId],
          state: { types: runtimeStateTypes },
          timeline: { types: runtimeTimelineTypes, limit: 20 }
        }
      },
      since,
      signal
    )
  }

  getRoomMessages(roomId: string, from: string, to: string, signal?: AbortSignal) {
    const query = new URLSearchParams({
      from,
      to,
      dir: 'b',
      limit: '100',
      filter: JSON.stringify({ types: runtimeTimelineTypes })
    })
    return this.request(roomMessagesSchema, {
      path: `v3/rooms/${encodeURIComponent(roomId)}/messages?${query}`,
      signal
    })
  }

  async listRooms(userId: string) {
    const sync = await this.sync(roomListFilter)
    return Object.entries(sync.rooms?.join ?? {}).map(([roomId, room]) => {
      const events = roomEvents(room).reverse()
      const name = events.find((event) => event.type === 'm.room.name' && event.state_key === '')?.content?.name
      const alias = events.find((event) => event.type === 'm.room.canonical_alias' && event.state_key === '')?.content
        ?.alias
      const label = (typeof name === 'string' && name) || (typeof alias === 'string' && alias) || roomId
      return { roomId, label, encrypted: isRoomEncrypted(room), canSend: canSendRoomMessages(room, userId) }
    })
  }

  async createRoom(name: string): Promise<{ roomId: string; label: string }> {
    const { room_id: roomId } = await this.request(createRoomSchema, {
      path: 'v3/createRoom',
      method: 'POST',
      body: { name, visibility: 'private', preset: 'private_chat' }
    }).catch((error: unknown) => {
      if (error instanceof MatrixClientError && error.code === 'MATRIX_HOMESERVER_UNREACHABLE' && error.retry) {
        throw new MatrixClientError('MATRIX_ROOM_OPERATION_FAILED')
      }
      throw error
    })
    const sync = await this.syncRoom(roomId).catch((error: unknown) => {
      if (error instanceof MatrixClientError && error.code === 'MATRIX_AUTH_FAILED') throw error
      throw new MatrixClientError('MATRIX_ROOM_OPERATION_FAILED')
    })
    const room = sync.rooms?.join?.[roomId]
    if (!room) throw new MatrixClientError('MATRIX_ROOM_OPERATION_FAILED')
    if (isRoomEncrypted(room)) throw new MatrixClientError('MATRIX_ROOM_ENCRYPTED')
    return { roomId, label: name }
  }

  async sendText(
    roomId: string,
    text: string,
    signal: AbortSignal,
    eligibility?: { assertConnected: () => void; checkEncryption: () => Promise<void> }
  ): Promise<void> {
    const txnId = randomUUID()
    const path = `v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${encodeURIComponent(txnId)}`
    const body = textContent(text)
    const verifyRoom = async () => {
      eligibility?.assertConnected()
      await eligibility?.checkEncryption()
    }
    const send = async () => {
      signal.throwIfAborted()
      eligibility?.assertConnected()
      await this.request(sentEventSchema, {
        path,
        method: 'PUT',
        body,
        signal,
        forbiddenCode: 'MATRIX_ROOM_PERMISSION_DENIED'
      })
    }
    if (eligibility) await verifyRoom()
    try {
      await send()
    } catch (error) {
      if (!(error instanceof MatrixClientError) || !error.retry) throw error
      await delay(error.retryAfterMs ?? 1000, undefined, { signal })
      if (eligibility) await verifyRoom()
      await send()
    }
  }

  async assertRoomUnencrypted(roomId: string, signal: AbortSignal): Promise<void> {
    let isMissing = false
    await this.request(z.unknown(), {
      path: `v3/rooms/${encodeURIComponent(roomId)}/state/m.room.encryption/`,
      signal,
      acceptError: (status, errcode) => (isMissing = status === 404 && errcode === 'M_NOT_FOUND')
    })
    if (!isMissing) throw new MatrixClientError('MATRIX_ROOM_ENCRYPTED')
  }

  async logout(): Promise<void> {
    await this.request(z.unknown(), { path: 'v3/logout', method: 'POST', timeout: 5000 })
  }
}

export async function logoutOwnedMatrixSession(credential: MatrixSealedCredential): Promise<void> {
  if (credential.ownedSession) {
    try {
      await new MatrixClient(credential.homeserverUrl, credential.accessToken).logout()
    } catch {
      // Local deletion or replacement must succeed even if the homeserver is offline.
    }
  }
}
