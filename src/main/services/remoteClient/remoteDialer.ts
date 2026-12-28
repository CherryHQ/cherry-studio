import * as native from 'node:crypto'
import { once } from 'node:events'

import WebSocket from 'ws'

import { application } from '@application'
import { connectRelayStream } from '@cherrystudio/relay-client'
import { directEndpointUrl } from '@cherrystudio/remote-protocol'
import {
  type ChannelOptions,
  connectSecureChannel,
  createNativeNoiseCrypto,
  RemoteSocketStream
} from '@cherrystudio/remote-transport'
import { isOfficialRelayOrigin } from '@shared/utils/officialRelay'

import type { Profile } from './clientStore'

const logger: ChannelOptions['logger'] = {
  forComponent: () =>
    Object.assign(() => {}, { enabled: false, trace() {}, error() {}, newScope: () => logger.forComponent('remote') })
}

function socket(url: string, protocols?: readonly string[]) {
  const ws = new WebSocket(url, [...(protocols ?? [])], {
    followRedirects: false,
    perMessageDeflate: false,
    maxPayload: 65560
  })
  ws.on('error', () => {})
  return ws
}
export async function dial(
  target: Pick<Profile, 'desktopIdentity' | 'endpoints' | 'relay'>,
  key: string,
  signal: AbortSignal
) {
  const options = {
    logger,
    crypto: createNativeNoiseCrypto(native),
    identity: Buffer.from(key, 'base64'),
    remoteIdentity: target.desktopIdentity,
    protocolVersions: [1]
  }
  const deadline = Date.now() + (target.relay ? 5000 : 15000)
  for (const endpoint of target.endpoints) {
    signal.throwIfAborted()
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    const attempt = AbortSignal.any([signal, AbortSignal.timeout(Math.min(remaining, 3000))])
    const ws = socket(directEndpointUrl(endpoint))
    try {
      await once(ws, 'open', { signal: attempt })
      const channel = await connectSecureChannel(
        new RemoteSocketStream(ws, logger.forComponent('direct'), 'outbound'),
        { ...options, signal: attempt }
      )
      return { channel, transport: 'direct' as const }
    } catch {
      ws.terminate()
    }
  }
  if (!target.relay) throw new Error('Desktop unavailable')
  const attempt = AbortSignal.any([signal, AbortSignal.timeout(20000)])
  const accessGrant = isOfficialRelayOrigin(target.relay.origin)
    ? await application.get('RemoteAccessService').clientRelayGrant(target.relay.origin, attempt)
    : undefined
  const stream = await connectRelayStream(target.relay.targetId, {
    origin: target.relay.origin,
    timeoutMs: 15000,
    accessGrant,
    createSocket: socket,
    log: logger.forComponent('relay'),
    signal
  })
  try {
    const channel = await connectSecureChannel(stream, { ...options, signal: attempt })
    return { channel, transport: 'relay' as const }
  } catch (error) {
    stream.abort(new Error('Handshake failed'))
    throw error
  }
}
