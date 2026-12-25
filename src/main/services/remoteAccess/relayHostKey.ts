import { hkdfSync } from 'node:crypto'

export function deriveRelayHostKey(identityBytes: Uint8Array, canonicalOrigin: string): string {
  const info = `cherry-studio/remote-access/relay-host-key/v1\0${canonicalOrigin}`
  return Buffer.from(hkdfSync('sha256', identityBytes, '', info, 32)).toString('hex')
}
