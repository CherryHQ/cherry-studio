import { afterEach, describe, expect, it, vi } from 'vitest'

import type { OfficialSyncEnrollment } from '@shared/data/preference/officialSyncSchemas'

import { approveOfficialSyncPairing, OfficialPreferenceSyncPairing } from '../officialPreferenceSyncPairing'

const source: OfficialSyncEnrollment = {
  mode: 'official',
  origin: 'https://sync.example.test',
  accountId: '551bcaf2-0fd8-403b-accd-258ccd9161d4',
  spaceId: '623608fd-b039-474e-92c5-95034f812e8a',
  deviceId: 'fdc36f37-d43f-4670-90d8-f9f16754162b',
  spaceKey: 'ad'.repeat(32)
}
const recipient = { accountId: source.accountId, deviceId: '2f6ea417-fa10-4faf-ace3-d8dca78cb852', scopeId: '1:1' }
const signal = new AbortController().signal

describe('official device pairing', () => {
  const pairing = new OfficialPreferenceSyncPairing()

  afterEach(() => {
    pairing.clear()
    vi.restoreAllMocks()
  })

  it('requires the recipient and source fingerprints and transfers only a sealed enrollment', async () => {
    const { request, fingerprint } = await pairing.begin(recipient, signal)
    await expect(approveOfficialSyncPairing(request, 'a'.repeat(43), source)).rejects.toThrow(/approved device/)
    const approved = await approveOfficialSyncPairing(request, fingerprint, source)

    expect(approved.response.target).toEqual({
      mode: 'official',
      origin: source.origin,
      spaceId: source.spaceId,
      accountId: recipient.accountId,
      deviceId: recipient.deviceId
    })
    expect(JSON.stringify(approved)).not.toContain(source.spaceKey)
    expect(Buffer.from(approved.response.ciphertext, 'base64url').includes(source.spaceKey)).toBe(false)
    await expect(pairing.open(approved.response, 'a'.repeat(43), recipient)).rejects.toThrow(/pending request/)
    await expect(pairing.open(approved.response, approved.fingerprint, recipient)).resolves.toEqual({
      enrollment: { ...source, deviceId: recipient.deviceId },
      expiresAt: request.expiresAt
    })
  })

  it('invalidates approvals from a replaced request or different login scope', async () => {
    const { request, fingerprint } = await pairing.begin(recipient, signal)
    const approved = await approveOfficialSyncPairing(request, fingerprint, source)
    await expect(
      pairing.open(approved.response, approved.fingerprint, { ...recipient, scopeId: '1:2' })
    ).rejects.toThrow(/pending request/)
    await pairing.begin(recipient, signal)
    await expect(pairing.open(approved.response, approved.fingerprint, recipient)).rejects.toThrow(/pending request/)
  })

  it('rejects approvals after the original request expires', async () => {
    const { request, fingerprint } = await pairing.begin(recipient, signal)
    const approved = await approveOfficialSyncPairing(request, fingerprint, source)
    vi.spyOn(Date, 'now').mockReturnValue(request.expiresAt)
    await expect(approveOfficialSyncPairing(request, fingerprint, source)).rejects.toThrow(/expired/)
    await expect(pairing.open(approved.response, approved.fingerprint, recipient)).rejects.toThrow(/expired/)
  })
})
