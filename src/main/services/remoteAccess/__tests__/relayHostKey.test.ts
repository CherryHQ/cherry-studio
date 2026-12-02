import { describe, expect, it } from 'vitest'

import { parseClientControl } from '@cherrystudio/relay-protocol'
import { relayOriginSchema } from '@cherrystudio/remote-protocol'
import { createDeviceIdentity } from '@cherrystudio/remote-transport'

import { deriveRelayHostKey } from '../relayHostKey'

const origin = 'https://relay.example.com'

describe('deriveRelayHostKey', () => {
  it('reuses the credential for reloaded identity bytes and equivalent origins', async () => {
    const identity = await createDeviceIdentity()
    const hostKey = deriveRelayHostKey(identity, origin)
    const reloaded = Uint8Array.from(identity)
    const canonicalOrigin = relayOriginSchema.parse('https://relay.example.com:443/')

    expect(deriveRelayHostKey(reloaded, canonicalOrigin)).toBe(hostKey)
    expect(parseClientControl(JSON.stringify({ v: 1, type: 'listen', hostKey }))).toMatchObject({ hostKey })
  })

  it('separates registration credentials by desktop identity and origin', async () => {
    const identity = await createDeviceIdentity()
    const otherIdentity = await createDeviceIdentity()
    const hostKey = deriveRelayHostKey(identity, origin)

    expect(deriveRelayHostKey(otherIdentity, origin)).not.toBe(hostKey)
    expect(deriveRelayHostKey(identity, 'https://relay.example.com:8443')).not.toBe(hostKey)
  })
})
