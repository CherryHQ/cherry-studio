import { randomBytes } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { encodeVaultSecretKey, decodeVaultSecretKey, makeVaultRef } from '@shared/utils/vault'

import {
  decryptSecretPayload,
  encryptSecretPayload,
  formatMaskedHint,
  generateRecoveryCode,
  type VaultSecretIdentity,
  unwrapVmkWithSecret,
  wrapVmkWithSecret
} from '../vaultCrypto'
import { assertExpectedVaultRef, isSecretRevealable } from '../vaultRefs'

describe('vault encryption and references', () => {
  it('authenticates the envelope, using new data keys and binding every coordinate', () => {
    const vmk = randomBytes(32)
    const address: VaultSecretIdentity = { partition: 'mcp', secretKey: 'a/b', schemaType: 'mcp.env', version: 1 }
    const plaintext = Buffer.from('sample credential')
    const row = encryptSecretPayload(vmk, address, plaintext)
    const another = encryptSecretPayload(vmk, address, plaintext)
    expect(row.wrappedDek).toHaveLength(60)
    expect(row.cipherIv).toHaveLength(12)
    expect(row.cipherTag).toHaveLength(16)
    expect(row.wrappedDek).not.toEqual(another.wrappedDek)
    expect(row.ciphertext).not.toEqual(another.ciphertext)
    expect(decryptSecretPayload(vmk, address, row)).toEqual(plaintext)
    const changes: Partial<VaultSecretIdentity>[] = [
      { partition: 'providers' },
      { secretKey: 'b/a' },
      { schemaType: 'mcp.header' },
      { version: 2 }
    ]
    for (const change of changes) expect(() => decryptSecretPayload(vmk, { ...address, ...change }, row)).toThrow()
    expect(() =>
      decryptSecretPayload(vmk, address, { ...row, ciphertext: randomBytes(row.ciphertext.length) })
    ).toThrow()
  })

  it('wraps with the fixed scrypt parameters, rejects incorrect credentials and binds slot kind', async () => {
    const vmk = randomBytes(32)
    const passphrase = 'a test passphrase'
    const slot = await wrapVmkWithSecret(vmk, passphrase, 'passphrase')
    expect(slot.wrappedVmk).toHaveLength(60)
    expect(Buffer.from(slot.salt, 'base64')).toHaveLength(16)
    await expect(unwrapVmkWithSecret(slot.wrappedVmk, slot.salt, passphrase, 'passphrase')).resolves.toEqual(vmk)
    await expect(unwrapVmkWithSecret(slot.wrappedVmk, slot.salt, 'incorrect', 'passphrase')).rejects.toThrow()
    await expect(unwrapVmkWithSecret(slot.wrappedVmk, slot.salt, passphrase, 'recovery-code')).rejects.toThrow()
    const code = generateRecoveryCode()
    const recovery = await wrapVmkWithSecret(vmk, code, 'recovery-code')
    await expect(unwrapVmkWithSecret(recovery.wrappedVmk, recovery.salt, code, 'recovery-code')).resolves.toEqual(vmk)
  }, 15000)

  it('keeps reference segments distinct and rejects references to other fields', () => {
    const segments = ['OpenAI', 'a/b', '%_', '密钥']
    const encoded = encodeVaultSecretKey(segments)
    expect(decodeVaultSecretKey(encoded)).toEqual(segments)
    expect(encoded).not.toBe(encodeVaultSecretKey(['OpenAI', 'a', 'b', '%_', '密钥']))
    const ref = makeVaultRef('providers', encoded)
    expect(() => assertExpectedVaultRef(ref, 'providers', encoded)).not.toThrow()
    expect(() => assertExpectedVaultRef(ref, 'providers', 'openai')).toThrow()
    expect(() => assertExpectedVaultRef(ref, 'plugins', encoded)).toThrow()
    expect(isSecretRevealable('plugins', 'provider.api-key')).toBe(false)
    expect(isSecretRevealable('providers', 'provider.oauth')).toBe(false)
    expect(isSecretRevealable('providers', 'provider.api-key')).toBe(true)
    expect(formatMaskedHint('tiny')).toBe('••••••••')
    expect(formatMaskedHint('sample-secret-ending-1234')).toBe('••••••••1234')
  })
})
