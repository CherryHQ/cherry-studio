import * as z from 'zod'

export const officialSyncTargetSchema = z.strictObject({
  mode: z.literal('official'),
  origin: z
    .url({ protocol: /^https$/, normalize: true })
    .max(512)
    .transform((value, ctx) => {
      const url = new URL(value)
      if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
        ctx.issues.push({ code: 'custom', input: value, message: 'Expected an HTTPS origin' })
        return z.NEVER
      }
      return url.origin
    }),
  accountId: z.uuid().toLowerCase(),
  spaceId: z.uuid().toLowerCase(),
  deviceId: z.uuid().toLowerCase()
})

export const officialSyncEnrollmentSchema = officialSyncTargetSchema.extend({
  spaceKey: z
    .string()
    .regex(/^[a-fA-F0-9]{64}$/)
    .toLowerCase()
})

export type OfficialSyncTarget = z.infer<typeof officialSyncTargetSchema>
export type OfficialSyncEnrollment = z.infer<typeof officialSyncEnrollmentSchema>
