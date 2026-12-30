import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'

import type { VaultPartition } from '@shared/ipc/schemas/vault'

export { formatMaskedHint } from './vaultMask'

const algorithm = 'aes-256-gcm'
const keyLength = 32
const ivLength = 12
const tagLength = 16
export interface VaultSecretIdentity {
  partition: VaultPartition
  secretKey: string
  schemaType: string
  version: number
}

interface VaultEnvelope {
  wrappedDek: Buffer
  cipherAlg: string
  ciphertext: Buffer
  cipherIv: Buffer
  cipherTag: Buffer
}

function seal(key: Buffer, context: Buffer, plaintext: Buffer) {
  const cipherIv = randomBytes(ivLength)
  const cipher = createCipheriv(algorithm, key, cipherIv, { authTagLength: tagLength })
  cipher.setAAD(context)
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return { ciphertext, cipherIv, cipherTag: cipher.getAuthTag() }
}

function open(
  key: Buffer,
  context: Buffer,
  { ciphertext, cipherIv, cipherTag }: Omit<VaultEnvelope, 'wrappedDek' | 'cipherAlg'>
) {
  if (cipherIv.length !== ivLength || cipherTag.length !== tagLength) throw new Error('Invalid vault envelope')
  const decipher = createDecipheriv(algorithm, key, cipherIv, { authTagLength: tagLength })
  decipher.setAAD(context)
  decipher.setAuthTag(cipherTag)
  const plaintext = decipher.update(ciphertext)
  try {
    return Buffer.concat([plaintext, decipher.final()])
  } finally {
    plaintext.fill(0)
  }
}

function wrap(key: Buffer, context: Buffer, value: Buffer) {
  const { cipherIv, cipherTag, ciphertext } = seal(key, context, value)
  return Buffer.concat([cipherIv, cipherTag, ciphertext])
}

function unwrap(key: Buffer, context: Buffer, envelope: Buffer) {
  if (envelope.length !== ivLength + tagLength + keyLength) throw new Error('Invalid wrapped vault key')
  return open(key, context, {
    cipherIv: envelope.subarray(0, ivLength),
    cipherTag: envelope.subarray(ivLength, ivLength + tagLength),
    ciphertext: envelope.subarray(ivLength + tagLength)
  })
}

function secretContext({ partition, secretKey, schemaType, version }: VaultSecretIdentity) {
  return Buffer.from(JSON.stringify({ v: 1, partition, secretKey, schemaType, version }))
}

export function encryptSecretPayload(vmk: Buffer, identity: VaultSecretIdentity, plaintext: Buffer): VaultEnvelope {
  const context = secretContext(identity)
  const dek = randomBytes(keyLength)
  try {
    return { ...seal(dek, context, plaintext), cipherAlg: algorithm, wrappedDek: wrap(vmk, context, dek) }
  } finally {
    dek.fill(0)
  }
}

export function decryptSecretPayload(vmk: Buffer, identity: VaultSecretIdentity, row: VaultEnvelope): Buffer {
  if (row.cipherAlg !== algorithm) throw new Error('Unsupported vault cipher')
  const context = secretContext(identity)
  const dek = unwrap(vmk, context, row.wrappedDek)
  try {
    return open(dek, context, row)
  } finally {
    dek.fill(0)
  }
}

export function computeVmkFingerprint(vmk: Buffer): string {
  return createHmac('sha256', vmk).update('cherry-vault-vmk:v1').digest('hex')
}
