import { createHash, randomUUID } from 'node:crypto'

import {
  connectionMethods,
  pairingMethods,
  remoteAuthorizationSchema,
  remoteLimits,
  uploadTransferLimits,
  type UploadChunk,
  type DirectEndpoint,
  type RelayEndpoint,
  type RemoteAuthorization,
  type RemoteCapability
} from '@cherrystudio/remote-protocol'
import { agentUploadLimits } from '@cherrystudio/remote-protocol/agent'
import { configurationMethods } from '@cherrystudio/remote-protocol/configuration'
import { RemoteRpcError, RemoteRpcServer, type SecureChannel } from '@cherrystudio/remote-transport'
import { apiGatewayPairedDeviceService } from '@data/services/ApiGatewayPairedDeviceService'
import { loggerService } from '@logger'
import { getProviderExportPayload } from '@main/features/apiGateway/providerExport'

import { registerAgentMethods } from './agentHandlers'
import type { RemoteAgentHub } from './agentJournal'
import { AgentSubscriptions } from './agentSubscriptions'
import type { RemotePairing } from './RemotePairing'
import { type RemoteTokens, sameAuthorization } from './RemoteTokens'

const logger = loggerService.withContext('RemoteConnection')
const connectionSchemas = connectionMethods(remoteAuthorizationSchema)
const pairingSchemas = pairingMethods(remoteAuthorizationSchema)

export class RemoteConnection {
  readonly rpc = new RemoteRpcServer<void>((detail, error) => {
    const method = /executing "([^"]+)" JSON-RPC method/.exec(detail)?.[1]
    logger.warn('Remote RPC handler failed', {
      ...(method ? { method } : {}),
      detail,
      error
    })
  })
  private hello = false
  private authentication?: { deviceId: string; authorization: RemoteAuthorization; expiresAt: number }
  private exported?: { exportId: string; bytes: Buffer; expiresAt: number }
  private writes: Promise<void> = Promise.resolve()
  private readonly subscriptions: AgentSubscriptions
  private readonly disposeAgentMethods: () => void

  constructor(
    readonly channel: SecureChannel,
    pairing: RemotePairing,
    tokens: RemoteTokens,
    onClaim: () => void,
    private readonly hub: RemoteAgentHub,
    getEndpoints: () => Promise<{ desktopIdentity: string; endpoints: DirectEndpoint[]; relay?: RelayEndpoint | null }>,
    canUpgrade = false
  ) {
    this.subscriptions = new AgentSubscriptions(
      hub,
      (notification) => this.send(notification, true),
      () => this.hasFreshToken()
    )
    // The reply is queued on the write chain in a microtask; setImmediate runs after it, keeping events behind the response.
    this.disposeAgentMethods = registerAgentMethods(
      this.rpc,
      {
        requireAgent: () => ({ ...this.requireCapability('agent'), peerIdentity: this.channel.remoteIdentity }),
        afterReply: (fn) => setImmediate(fn)
      },
      hub,
      this.subscriptions
    )
    this.rpc.addMethod('connection.hello', connectionSchemas['connection.hello'], (offer) => {
      if (
        this.hello ||
        offer.protocolVersions.length !== channel.offeredVersions.length ||
        offer.protocolVersions.some((value, index) => value !== channel.offeredVersions[index])
      )
        throw new RemoteRpcError('INVALID_CONNECTION_STATE', 'Hello must confirm the authenticated version offer')
      this.hello = true
      return {
        protocolVersion: channel.protocolVersion,
        agentFailureVersion: 1,
        agentMessageSummariesVersion: 1,
        agentAvatarsVersion: 1,
        agentInteractionFormsVersion: 1,
        agentUploadsVersion: 1,
        agentUploadChecksum: 'sha256' as const,
        agentSessionModelSelection: true,
        agentAttachmentSelections: true,
        connectionEndpointsVersion: 1,
        ...(canUpgrade ? { connectionP2PVersion: 1 as const } : {}),
        limits: {
          ...remoteLimits,
          agentUploadFileBytes: agentUploadLimits.fileBytes,
          agentUploadMessageBytes: agentUploadLimits.messageBytes,
          agentUploadFiles: agentUploadLimits.files,
          agentUploadChunkBytes: uploadTransferLimits.chunkBytes,
          agentUploadWindow: uploadTransferLimits.window
        },
        heartbeatMs: remoteLimits.heartbeatMs
      }
    })
    const authenticate = (deviceId: string, accessToken?: string) => {
      this.requireHello()
      const authorization = apiGatewayPairedDeviceService.getRemoteAuthorization(deviceId, channel.remoteIdentity)
      if (!authorization) throw new RemoteRpcError('UNAUTHENTICATED', 'Device has no approved capabilities')
      if (accessToken) tokens.validate(accessToken, deviceId, channel.remoteIdentity, authorization)
      const result = tokens.issue(deviceId, channel.remoteIdentity, authorization)
      this.authentication = { deviceId, authorization, expiresAt: Date.parse(result.expiresAt) }
      return { ...result, deviceId }
    }
    this.rpc.addMethod(
      'connection.authenticate',
      connectionSchemas['connection.authenticate'],
      ({ deviceId, accessToken }) => {
        if (this.authentication)
          throw new RemoteRpcError('INVALID_CONNECTION_STATE', 'Connection is already authenticated')
        return authenticate(deviceId, accessToken)
      }
    )
    this.rpc.addMethod('connection.refresh', connectionSchemas['connection.refresh'], () => {
      const auth = this.requireAuthentication(true)
      const result = authenticate(auth.deviceId)
      setImmediate(() => this.subscriptions.resume())
      return result
    })
    this.rpc.addMethod('connection.endpoints', connectionSchemas['connection.endpoints'], async ({ domain }) => {
      this.requireCapability(domain)
      const snapshot = await getEndpoints()
      this.requireCapability(domain)
      return snapshot
    })
    this.rpc.addMethod('connection.ping', connectionSchemas['connection.ping'], ({ nonce }) => {
      this.requireHello()
      return { nonce, serverTime: new Date().toISOString() }
    })
    this.rpc.addMethod('pairing.claim', pairingSchemas['pairing.claim'], (input) => {
      this.requireHello()
      if (this.authentication)
        throw new RemoteRpcError('INVALID_CONNECTION_STATE', 'Connection is already authenticated')
      const result = pairing.claimInvitation(channel.remoteIdentity, input)
      onClaim()
      return result
    })
    this.rpc.addMethod('pairing.get', pairingSchemas['pairing.get'], ({ claimId }) => {
      this.requireHello()
      const result = pairing.get(claimId, channel.remoteIdentity)
      if (result.status !== 'approved') return result
      return { status: 'approved' as const, ...authenticate(result.deviceId) }
    })
    this.rpc.addMethod('configuration.export.prepare', configurationMethods['configuration.export.prepare'], () => {
      this.requireCapability('configuration')
      const bytes = Buffer.from(JSON.stringify(getProviderExportPayload()))
      if (bytes.length > remoteLimits.globalCheckpointBytes)
        throw new RemoteRpcError('RESOURCE_EXHAUSTED', 'Configuration export exceeds the size limit')
      const exportId = randomUUID()
      this.exported = { exportId, bytes, expiresAt: Date.now() + remoteLimits.checkpointMs }
      return { exportId, byteLength: String(bytes.length), sha256: createHash('sha256').update(bytes).digest('hex') }
    })
    this.rpc.addMethod(
      'configuration.export.read',
      configurationMethods['configuration.export.read'],
      ({ exportId, offset, maxBytes }) => {
        this.requireCapability('configuration')
        const exported = this.exported
        if (!exported || exported.exportId !== exportId || exported.expiresAt <= Date.now())
          throw new RemoteRpcError('NOT_FOUND', 'Configuration export expired')
        if (BigInt(offset) > BigInt(exported.bytes.length))
          throw new RemoteRpcError('NOT_FOUND', 'Offset exceeds export length')
        const bytes = exported.bytes.subarray(Number(offset), Number(offset) + maxBytes)
        return {
          exportId,
          offset,
          nextOffset: String(Number(offset) + bytes.length),
          dataBase64: bytes.toString('base64'),
          eof: Number(offset) + bytes.length === exported.bytes.length
        }
      }
    )
  }

  private readonly graceGuards = new WeakMap<object, () => unknown>()

  private readonly incomingUploads = new Set<string>()
  private incomingUploadBytes = 0

  async receiveUpload(input: UploadChunk): Promise<void> {
    if (
      this.incomingUploads.has(input.requestId) ||
      this.incomingUploads.size >= uploadTransferLimits.window ||
      this.incomingUploadBytes + input.bytes.length > uploadTransferLimits.chunkBytes * uploadTransferLimits.window
    )
      throw new Error('Upload window exceeded')
    this.incomingUploads.add(input.requestId)
    this.incomingUploadBytes += input.bytes.length
    let params
    try {
      const owner = { ...this.requireCapability('agent'), peerIdentity: this.channel.remoteIdentity }
      const state = await this.hub.uploads.write(owner, input)
      this.requireCapability('agent')
      params = {
        ok: true,
        requestId: input.requestId,
        uploadId: state.uploadId,
        writerEpoch: state.writerEpoch,
        committedOffset: state.committedOffset
      }
    } catch (error) {
      if (!(error instanceof RemoteRpcError)) logger.warn('Binary upload failed', { error })
      params = {
        ok: false,
        requestId: input.requestId,
        error: error instanceof RemoteRpcError ? error.data : { reason: 'INTERNAL', message: 'Upload write failed' }
      }
    } finally {
      this.incomingUploads.delete(input.requestId)
      this.incomingUploadBytes -= input.bytes.length
    }
    const payload = { jsonrpc: '2.0', method: 'agent.uploads.ack', params }
    await this.sendWithGraceGuard(payload, () =>
      params.ok && !this.hasFreshToken()
        ? {
            jsonrpc: '2.0',
            method: 'agent.uploads.ack',
            params: {
              ok: false,
              requestId: input.requestId,
              error: { reason: 'TOKEN_EXPIRED', message: 'Device token expired' }
            }
          }
        : payload
    )
  }

  requireCapability(domain: RemoteCapability): { deviceId: string; grantId: string } {
    const auth = this.requireAuthentication()
    const grant = auth.authorization.grants.find((value) => value.domain === domain)
    if (!grant) throw new RemoteRpcError('FORBIDDEN', 'Capability was not approved during pairing')
    return { deviceId: auth.deviceId, grantId: grant.grantId }
  }

  private requireHello(): void {
    if (!this.hello) throw new RemoteRpcError('INVALID_CONNECTION_STATE', 'Hello is required')
  }

  requireAuthentication(refresh = false) {
    this.requireHello()
    const auth = this.authentication
    if (!auth) throw new RemoteRpcError('UNAUTHENTICATED', 'Device authentication is required')
    if (auth.expiresAt + (refresh ? remoteLimits.refreshGraceMs : 0) <= Date.now())
      throw new RemoteRpcError('TOKEN_EXPIRED', 'Device token expired')
    const current = apiGatewayPairedDeviceService.getRemoteAuthorization(auth.deviceId, this.channel.remoteIdentity)
    if (!current || !sameAuthorization(current, auth.authorization))
      throw new RemoteRpcError('GRANT_REVOKED', 'Device authorization changed')
    return auth
  }

  checkAuthorization(refresh = true): void {
    if (this.authentication) this.requireAuthentication(refresh)
  }
  sweep(): void {
    this.checkAuthorization()
    this.subscriptions.sweep()
  }
  isAuthenticated(): boolean {
    return this.authentication !== undefined
  }
  hasFreshToken(): boolean {
    return Boolean(this.authentication && this.authentication.expiresAt > Date.now())
  }
  sendWithGraceGuard(value: unknown, guard: () => unknown): Promise<void> {
    if (value !== null && typeof value === 'object') this.graceGuards.set(value, guard)
    return this.send(value)
  }
  send(value: unknown, requireFreshToken = false): Promise<void> {
    const guard = value !== null && typeof value === 'object' ? this.graceGuards.get(value) : undefined
    if (guard) this.graceGuards.delete(value as object)
    const write = this.writes.then(() => {
      this.checkAuthorization(!requireFreshToken)
      const resolved = guard ? guard() : value
      if (resolved === null) return
      return this.channel.write(resolved)
    })
    // Keep the chain resolved: a rejected link would make every later send skip
    // `channel.write` and silently drop the rest of the connection's traffic.
    this.writes = write.then(
      () => undefined,
      () => undefined
    )
    void write.catch(() => {})
    return write
  }
  dispose(): void {
    this.disposeAgentMethods()
    this.subscriptions.dispose()
    this.exported = undefined
    this.authentication = undefined
  }
}
