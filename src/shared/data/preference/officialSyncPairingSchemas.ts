import * as z from 'zod'

import { officialSyncTargetSchema } from './officialSyncSchemas'

export const officialPairingFingerprintSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/)

export const officialPairingRequestSchema = z.strictObject({
  version: z.literal(1),
  requestId: z.uuid(),
  accountId: officialSyncTargetSchema.shape.accountId,
  deviceId: officialSyncTargetSchema.shape.deviceId,
  expiresAt: z.number().int().positive(),
  recipient: z
    .string()
    .max(2500)
    .regex(/^age1pq1[a-z0-9]+$/)
})

export const officialPairingResponseSchema = z.strictObject({
  version: z.literal(1),
  requestId: z.uuid(),
  target: officialSyncTargetSchema,
  ciphertext: z
    .string()
    .max(8192)
    .regex(/^[A-Za-z0-9_-]+$/)
})

export type OfficialPairingRequest = z.infer<typeof officialPairingRequestSchema>
export type OfficialPairingResponse = z.infer<typeof officialPairingResponseSchema>
