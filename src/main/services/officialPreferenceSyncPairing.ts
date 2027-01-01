import { createHash, randomUUID } from 'node:crypto'

import { Decrypter, Encrypter, generateHybridIdentity, identityToRecipient } from 'age-encryption'
import * as z from 'zod'

import {
  type OfficialPairingRequest,
  officialPairingRequestSchema,
  type OfficialPairingResponse,
  officialPairingResponseSchema
} from '@shared/data/preference/officialSyncPairingSchemas'
import { type OfficialSyncEnrollment, officialSyncEnrollmentSchema } from '@shared/data/preference/officialSyncSchemas'

const pairingLifetimeMs = 10 * 60_000
const clockToleranceMs = 30_000
const pairingPayloadSchema = z.strictObject({
  requestId: z.uuid(),
  enrollment: officialSyncEnrollmentSchema
})

export type OfficialPairingIdentity = { accountId: string; deviceId: string; scopeId: string }
export type OfficialPairingDraft = { request: OfficialPairingRequest; identity: string }

function fingerprint(packet: OfficialPairingRequest | OfficialPairingResponse): string {
  return createHash('sha256').update(JSON.stringify(packet)).digest('base64url')
}

function isFreshRequest(request: OfficialPairingRequest): boolean {
  const now = Date.now()
  return request.expiresAt > now && request.expiresAt <= now + pairingLifetimeMs + clockToleranceMs
}

function requireFreshRequest(request: OfficialPairingRequest): void {
  if (!isFreshRequest(request)) throw new Error('Sync pairing request expired')
}

export async function approveOfficialSyncPairing(
  input: OfficialPairingRequest,
  recipientFingerprint: string,
  enrollment: OfficialSyncEnrollment
) {
  const request = officialPairingRequestSchema.parse(input)
  requireFreshRequest(request)
  if (
    request.accountId !== enrollment.accountId ||
    request.deviceId === enrollment.deviceId ||
    fingerprint(request) !== recipientFingerprint
  ) {
    throw new Error('Sync pairing request does not match the approved device')
  }
  const { mode, origin, spaceId, accountId } = enrollment
  const target = { mode, origin, accountId, spaceId, deviceId: request.deviceId }
  const encrypter = new Encrypter()
  encrypter.addRecipient(request.recipient)
  const ciphertext = await encrypter.encrypt(
    JSON.stringify({ requestId: request.requestId, enrollment: { ...target, spaceKey: enrollment.spaceKey } })
  )
  requireFreshRequest(request)
  const response = officialPairingResponseSchema.parse({
    version: 1,
    requestId: request.requestId,
    target,
    ciphertext: Buffer.from(ciphertext).toString('base64url')
  })
  return { response, fingerprint: fingerprint(response) }
}

export class OfficialPreferenceSyncPairing {
  private pending?: OfficialPairingDraft & { scopeId: string }
  private timer?: ReturnType<typeof setTimeout>

  async begin(
    { accountId, deviceId, scopeId }: OfficialPairingIdentity,
    signal: AbortSignal,
    persist?: (draft: OfficialPairingDraft) => Promise<void>
  ) {
    const identity = await generateHybridIdentity()
    const recipient = await identityToRecipient(identity)
    signal.throwIfAborted()
    const request = officialPairingRequestSchema.parse({
      version: 1,
      requestId: randomUUID(),
      accountId,
      deviceId,
      expiresAt: Date.now() + pairingLifetimeMs,
      recipient
    })
    const draft = { request, identity }
    if (persist) await persist(draft)
    signal.throwIfAborted()
    return this.setPending(draft, scopeId)
  }

  resume(draft: OfficialPairingDraft, { accountId, deviceId, scopeId }: OfficialPairingIdentity) {
    const { request } = draft
    if (request.accountId !== accountId || request.deviceId !== deviceId || !isFreshRequest(request)) return undefined
    return this.setPending(draft, scopeId)
  }

  private setPending(draft: OfficialPairingDraft, scopeId: string) {
    const { request, identity } = draft
    requireFreshRequest(request)
    this.clear()
    this.pending = { request, identity, scopeId }
    this.timer = setTimeout(() => this.clear(), request.expiresAt - Date.now()).unref()
    return { request, fingerprint: fingerprint(request) }
  }

  async open(input: OfficialPairingResponse, issuerFingerprint: string, current: OfficialPairingIdentity) {
    const response = officialPairingResponseSchema.parse(input)
    const pending = this.pending
    if (
      !pending ||
      pending.scopeId !== current.scopeId ||
      pending.request.requestId !== response.requestId ||
      current.accountId !== response.target.accountId ||
      current.deviceId !== response.target.deviceId ||
      fingerprint(response) !== issuerFingerprint
    ) {
      throw new Error('Sync pairing response does not match the pending request')
    }
    requireFreshRequest(pending.request)
    const { requestId, enrollment } = await readPairingEnrollment(pending.identity, response)
    const { origin, spaceId, accountId, deviceId } = response.target
    if (
      this.pending !== pending ||
      requestId !== pending.request.requestId ||
      enrollment.origin !== origin ||
      enrollment.spaceId !== spaceId ||
      enrollment.accountId !== accountId ||
      enrollment.deviceId !== deviceId
    ) {
      throw new Error('Sync pairing response does not match the confirmed destination')
    }
    requireFreshRequest(pending.request)
    return { enrollment, expiresAt: pending.request.expiresAt }
  }

  clear(): void {
    this.pending = undefined
    clearTimeout(this.timer)
    this.timer = undefined
  }
}

async function readPairingEnrollment(identity: string, response: OfficialPairingResponse) {
  try {
    const decrypter = new Decrypter()
    decrypter.addIdentity(identity)
    const plaintext = await decrypter.decrypt(Buffer.from(response.ciphertext, 'base64url'), 'text')
    return pairingPayloadSchema.parse(JSON.parse(plaintext))
  } catch {
    throw new Error('Sync pairing could not open the enrollment')
  }
}
