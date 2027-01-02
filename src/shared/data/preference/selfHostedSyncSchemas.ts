import * as z from 'zod'

const identifier = z.string().regex(/^[a-zA-Z0-9._/-]{1,128}$/)
const syncOrigin = z
  .url()
  .max(512)
  .transform((value, ctx) => {
    const url = new URL(value)
    const loopback = url.hostname === '127.0.0.1' || url.hostname === '[::1]'
    if (
      (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash
    ) {
      ctx.issues.push({ code: 'custom', input: value, message: 'Expected an HTTPS origin or a loopback HTTP origin' })
      return z.NEVER
    }
    return url.origin
  })

export const selfHostedSyncTargetSchema = z.strictObject({
  origin: syncOrigin,
  instanceId: z.string().regex(/^[a-f0-9]{32}$/),
  spaceId: identifier,
  deviceId: identifier
})

export const selfHostedSyncEnrollmentSchema = selfHostedSyncTargetSchema.extend({
  token: z.string().regex(/^[a-zA-Z0-9_-]{43}$/),
  spaceKey: z.string().regex(/^[a-fA-F0-9]{64}$/)
})

export const syncUploadHoldSchema = z.strictObject({
  reason: z.enum(['rate_limited', 'writes_paused']),
  retryAt: z.number().int().positive()
})

export type SelfHostedSyncEnrollment = z.infer<typeof selfHostedSyncEnrollmentSchema>
export type SelfHostedSyncTarget = z.infer<typeof selfHostedSyncTargetSchema>
export type SyncUploadHold = z.infer<typeof syncUploadHoldSchema>
