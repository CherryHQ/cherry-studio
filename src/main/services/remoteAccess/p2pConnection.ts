import type { ChannelOptions } from '@cherrystudio/remote-transport'
import {
  openP2pDataChannel,
  type P2pDataStream,
  type P2pPeer,
  P2pNegotiation,
  P2pSignalError
} from '@cherrystudio/remote-transport/p2p'

export async function answerP2p(
  sdp: string,
  stun: string,
  logger: ChannelOptions['logger'],
  signal: AbortSignal,
  accept: (stream: P2pDataStream) => void,
  fail: (error: unknown) => void
) {
  const { RTCPeerConnection } = await import('node-datachannel/polyfill')
  signal.throwIfAborted()
  const native = new RTCPeerConnection({ iceServers: [{ urls: stun }] })
  const peer = native as unknown as P2pPeer
  const negotiation = new P2pNegotiation(peer)
  const close = () => peer.close()
  signal.addEventListener('abort', close, { once: true })
  peer.ondatachannel = ({ channel }) => {
    peer.ondatachannel = ({ channel: extra }) => extra.close()
    if (signal.aborted) {
      channel.close()
      return
    }
    void openP2pDataChannel(channel, peer, logger.forComponent('remote-p2p'), 'inbound', signal)
      .then(accept)
      .catch(fail)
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
    return { answer, negotiation }
  } catch (error) {
    signal.removeEventListener('abort', close)
    close()
    throw error
  }
}
