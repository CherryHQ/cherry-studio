import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'

import { apiGatewayPairedDeviceHandlers } from '@data/api/handlers/apiGatewayPairedDevices'
import { apiGatewayPairedDeviceTable } from '@data/db/schemas/apiGatewayPairedDevice'
import { apiGatewayPairedDeviceService } from '@data/services/ApiGatewayPairedDeviceService'
import { remoteCommandService } from '@data/services/RemoteCommandService'
import { ErrorCode } from '@shared/data/api/errors'

describe('ApiGatewayPairedDeviceService', () => {
  const dbh = setupTestDatabase()

  it.each(['service', 'database'])('removes only the deleted device receipts via %s deletion', (via) => {
    const devices = ['phone', 'tablet'].map((peerIdentity) =>
      apiGatewayPairedDeviceService.approveRemote({
        name: peerIdentity,
        platform: 'ios',
        peerIdentity,
        capabilities: ['agent']
      })
    )
    const keys = devices.flatMap(({ device, authorization }) =>
      ['previous-grant', authorization.grants[0].grantId].map((grantId) => ({
        deviceId: device.id,
        grantId,
        commandId: 'command-1'
      }))
    )
    for (const key of keys) {
      remoteCommandService.admit(key, { method: 'agent.messages.send', identityDigest: 'digest' })
      remoteCommandService.settle(key, { status: 'applied', result: { executionId: 'execution-1' } })
    }
    const retained = keys.slice(2).map((key) => remoteCommandService.get(key))

    if (via === 'service') apiGatewayPairedDeviceService.delete(devices[0].device.id)
    else
      dbh.db.delete(apiGatewayPairedDeviceTable).where(eq(apiGatewayPairedDeviceTable.id, devices[0].device.id)).run()

    expect(keys.slice(0, 2).map((key) => remoteCommandService.get(key))).toEqual([undefined, undefined])
    expect(keys.slice(2).map((key) => remoteCommandService.get(key))).toEqual(retained)
    expect(dbh.sqlite.pragma('foreign_key_check')).toEqual([])
  })

  it('retires Noise grants without deleting receipts or legacy pairings and requires fresh approval', () => {
    const legacy = dbh.db
      .insert(apiGatewayPairedDeviceTable)
      .values({ name: 'Legacy', platform: 'ios' })
      .returning()
      .get()
    const input = { name: 'Phone', platform: 'ios', peerIdentity: 'phone' }
    const { device, authorization } = apiGatewayPairedDeviceService.approveRemote({
      ...input,
      capabilities: ['agent', 'configuration']
    })
    const key = { deviceId: device.id, grantId: authorization.grants[0].grantId, commandId: 'command' }
    remoteCommandService.admit(key, { method: 'agent.messages.send', identityDigest: 'digest' })
    const receipt = remoteCommandService.get(key)
    apiGatewayPairedDeviceService.revokeAllRemoteGrants()
    expect(apiGatewayPairedDeviceService.list()).toEqual([expect.objectContaining({ id: legacy.id })])
    expect(apiGatewayPairedDeviceService.getRemoteAuthorization(device.id, 'phone')).toBeUndefined()
    expect(remoteCommandService.get(key)).toEqual(receipt)
    const fresh = apiGatewayPairedDeviceService.approveRemote({ ...input, capabilities: ['agent', 'configuration'] })
    expect(fresh.device.id).toBe(device.id)
    for (const grant of fresh.authorization.grants) expect(authorization.grants).not.toContainEqual(grant)
  })

  it('forwards retired-device filters through DataApi without deleting a reapproved peer', async () => {
    const list = apiGatewayPairedDeviceHandlers['/api-gateway/paired-devices'].GET
    const remove = apiGatewayPairedDeviceHandlers['/api-gateway/paired-devices/:id'].DELETE
    const input = { name: 'Phone', platform: 'ios', peerIdentity: 'phone', capabilities: ['agent' as const] }
    const { device, authorization } = apiGatewayPairedDeviceService.approveRemote(input)
    const key = { deviceId: device.id, grantId: authorization.grants[0].grantId, commandId: 'command' }
    remoteCommandService.admit(key, { method: 'agent.messages.send', identityDigest: 'digest' })
    apiGatewayPairedDeviceService.revokeAllRemoteGrants()
    await expect(list({})).resolves.toEqual([])
    await expect(list({ query: { includeRetired: true } })).resolves.toEqual([
      expect.objectContaining({ id: device.id, remoteAccess: { capabilities: [] } })
    ])
    const fresh = apiGatewayPairedDeviceService.approveRemote(input)
    const cleanup = { params: { id: device.id }, query: { retiredOnly: true } }
    await expect(remove(cleanup)).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND })
    expect(apiGatewayPairedDeviceService.getRemoteAuthorization(device.id, 'phone')).toEqual(fresh.authorization)
    apiGatewayPairedDeviceService.revokeAllRemoteGrants()
    expect(remoteCommandService.get(key)).toBeDefined()
    await remove(cleanup)
    expect(remoteCommandService.get(key)).toBeUndefined()
  })

  it('rejects a receipt whose paired device does not exist', () => {
    const key = { deviceId: 'missing-device', grantId: 'grant', commandId: 'command' }
    expect(() => remoteCommandService.admit(key, { method: 'agent.messages.send', identityDigest: 'digest' })).toThrow()
    expect(remoteCommandService.get(key)).toBeUndefined()
  })

  it('grants only the capabilities confirmed during pairing and binds them to the proven key', () => {
    const { device, authorization } = apiGatewayPairedDeviceService.approveRemote({
      name: 'Phone',
      platform: 'ios',
      peerIdentity: 'key-one',
      capabilities: ['agent']
    })
    expect(authorization.grants).toEqual([{ domain: 'agent', grantId: expect.any(String) }])
    expect(device.remoteAccess?.capabilities).toEqual(['agent'])
    expect(apiGatewayPairedDeviceService.getRemoteAuthorization(device.id, 'key-one')).toEqual(authorization)
    expect(apiGatewayPairedDeviceService.getRemoteAuthorization(device.id, 'key-two')).toBeUndefined()
  })

  it('revokes capabilities independently and rotates authority on a new pairing', () => {
    const input = {
      name: 'Phone',
      platform: 'ios',
      peerIdentity: 'key-one',
      capabilities: ['agent', 'configuration'] as const
    }
    const first = apiGatewayPairedDeviceService.approveRemote({ ...input, capabilities: [...input.capabilities] })
    apiGatewayPairedDeviceService.revokeRemoteCapability(first.device.id, 'agent')
    expect(apiGatewayPairedDeviceService.getRemoteAuthorization(first.device.id, 'key-one')?.grants).toEqual(
      first.authorization.grants.filter((grant) => grant.domain === 'configuration')
    )
    const second = apiGatewayPairedDeviceService.approveRemote({ ...input, capabilities: [...input.capabilities] })
    expect(second.device.id).toBe(first.device.id)
    expect(
      second.authorization.grants.every(
        (grant) => !first.authorization.grants.some((old) => old.grantId === grant.grantId)
      )
    ).toBe(true)
    apiGatewayPairedDeviceService.delete(first.device.id)
    expect(apiGatewayPairedDeviceService.getRemoteAuthorization(first.device.id, 'key-one')).toBeUndefined()
  })

  it.each([
    { name: '   ', platform: 'ios' },
    { name: 'a'.repeat(65), platform: 'ios' },
    { name: 'iPhone', platform: '   ' },
    { name: 'iPhone', platform: 'a'.repeat(33) }
  ])('rejects invalid device metadata before persisting: %j', (metadata) => {
    expect(() =>
      apiGatewayPairedDeviceService.approveRemote({ ...metadata, peerIdentity: 'key', capabilities: ['agent'] })
    ).toThrowError(expect.objectContaining({ code: ErrorCode.VALIDATION_ERROR }))
    expect(dbh.db.select().from(apiGatewayPairedDeviceTable).all()).toEqual([])
  })

  it.each([
    { name: 'Pixel', platform: 'android' },
    { name: 'a'.repeat(64), platform: 'b'.repeat(32) }
  ])('normalizes valid metadata before persisting: %j', (metadata) => {
    const { device } = apiGatewayPairedDeviceService.approveRemote({
      name: `  ${metadata.name}  `,
      platform: `  ${metadata.platform}  `,
      peerIdentity: 'key',
      capabilities: ['configuration']
    })

    expect(device).toMatchObject(metadata)
    expect(apiGatewayPairedDeviceService.list()).toEqual([device])
    expect(dbh.db.select().from(apiGatewayPairedDeviceTable).get()).toMatchObject(metadata)
  })
  const pairPhone = () =>
    apiGatewayPairedDeviceService.approveRemote({
      name: 'iPhone',
      platform: 'ios',
      peerIdentity: 'phone-key',
      capabilities: ['agent']
    }).device

  it('persists a trimmed custom name and preserves it when the phone pairs again', () => {
    const device = pairPhone()
    expect(apiGatewayPairedDeviceService.rename(device.id, { customName: '  Kitchen iPhone  ' })).toMatchObject({
      name: 'iPhone',
      customName: 'Kitchen iPhone'
    })
    expect(apiGatewayPairedDeviceService.list()).toEqual([expect.objectContaining({ customName: 'Kitchen iPhone' })])
    expect(dbh.db.select().from(apiGatewayPairedDeviceTable).get()?.customName).toBe('Kitchen iPhone')
    const paired = apiGatewayPairedDeviceService.approveRemote({
      name: 'New reported name',
      platform: 'ios',
      peerIdentity: 'phone-key',
      capabilities: ['configuration']
    }).device
    expect(paired).toMatchObject({ id: device.id, name: 'New reported name', customName: 'Kitchen iPhone' })
    expect(dbh.db.select().from(apiGatewayPairedDeviceTable).get()).toMatchObject({
      name: 'New reported name',
      customName: 'Kitchen iPhone'
    })
  })

  it('clears a custom name without changing the reported name', () => {
    const device = pairPhone()
    apiGatewayPairedDeviceService.rename(device.id, { customName: 'Kitchen' })
    expect(apiGatewayPairedDeviceService.rename(device.id, { customName: null })).not.toHaveProperty('customName')
    expect(apiGatewayPairedDeviceService.list()).toEqual([expect.objectContaining({ name: 'iPhone' })])
    expect(dbh.db.select().from(apiGatewayPairedDeviceTable).get()?.customName).toBeNull()
  })

  it.each([
    { customName: '' },
    { customName: '   ' },
    { customName: 'a'.repeat(65) },
    { customName: 'x', name: 'y' },
    { customName: 'x', platform: 'android' }
  ])('rejects invalid rename input without changing the row: %j', (input) => {
    const device = pairPhone()
    apiGatewayPairedDeviceService.rename(device.id, { customName: 'Keep me' })
    const before = dbh.db.select().from(apiGatewayPairedDeviceTable).all()
    expect(() => apiGatewayPairedDeviceService.rename(device.id, input)).toThrowError(
      expect.objectContaining({ code: ErrorCode.VALIDATION_ERROR })
    )
    expect(dbh.db.select().from(apiGatewayPairedDeviceTable).all()).toEqual(before)
  })

  it('rejects renaming a missing device without writing a row', () => {
    pairPhone()
    const before = dbh.db.select().from(apiGatewayPairedDeviceTable).all()
    expect(() => apiGatewayPairedDeviceService.rename('missing-device', { customName: 'Kitchen' })).toThrowError(
      expect.objectContaining({ code: ErrorCode.NOT_FOUND })
    )
    expect(dbh.db.select().from(apiGatewayPairedDeviceTable).all()).toEqual(before)
  })
})
