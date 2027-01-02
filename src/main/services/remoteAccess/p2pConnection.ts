import type { ChannelOptions } from '@cherrystudio/remote-transport'
import {
  openP2pDataChannel,
  type P2pChannel,
  type P2pDataStream,
  type P2pPeer,
  P2pNegotiation,
  P2pSignalError
} from '@cherrystudio/remote-transport/p2p'

function closeExtraChannel({ channel }: { channel: P2pChannel }): void {
  channel.close()
}

// Keep peer abort and signaling detach outside answerP2p so their closures cannot retain accept/fail.
function bindPeerAbort(peer: P2pPeer, signal: AbortSignal): () => void {
  const close = () => {
    peer.onicecandidate = null
    peer.ondatachannel = null
    peer.close()
  }
  signal.addEventListener('abort', close, { once: true })
  return close
}

function createSignalingDetacher(peer: P2pPeer): () => void {
  return () => {
    peer.onicecandidate = null
  }
}

export async function answerP2p(
  sdp: string,
  stun: string,
  logger: ChannelOptions['logger'],
  signal: AbortSignal,
  accept: (stream: P2pDataStream) => void,
  fail: (error: unknown) => void
) {
  const { RTCPeerConnection } = await import('@webrtc-node/webrtc')
  signal.throwIfAborted()
  const native = new RTCPeerConnection({ iceServers: [{ urls: stun }] })
  const peer = native as unknown as P2pPeer
  const negotiation = new P2pNegotiation(peer)
  const close = bindPeerAbort(peer, signal)
  const detachSignaling = createSignalingDetacher(peer)
  let onAccept: ((stream: P2pDataStream) => void) | undefined = accept
  let onFail: ((error: unknown) => void) | undefined = fail
  peer.ondatachannel = ({ channel }) => {
    peer.ondatachannel = closeExtraChannel
    const acceptChannel = onAccept
    const failChannel = onFail
    onAccept = onFail = undefined
    if (signal.aborted) {
      channel.close()
      return
    }
    void openP2pDataChannel(channel, peer, logger.forComponent('remote-p2p'), 'inbound', signal)
      .then((stream) => acceptChannel?.(stream))
      .catch((error) => failChannel?.(error))
  }
  try {
    try {
      await peer.setRemoteDescription({ type: 'offer', sdp })
    } catch {
      signal.throwIfAborted()
      throw new P2pSignalError('Invalid P2P offer')
    }
    const answer = await negotiation.describe(await peer.createAnswer())
    signal.throwIfAborted()
    return { answer, negotiation, detachSignaling }
  } catch (error) {
    signal.removeEventListener('abort', close)
    close()
    throw error
  }
}
