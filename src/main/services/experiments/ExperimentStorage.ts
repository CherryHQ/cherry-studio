import * as z from 'zod'

const assignment = z.object({
  experiment: z.string(),
  arm: z.enum(['A', 'B', 'outside']),
  attribution: z.boolean().optional(),
  assigned_at: z.iso.datetime({ offset: true }),
  assignment_id: z.uuidv4()
})

export const sessionSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('outside') }),
  z.object({ status: z.literal('withdraw'), id: z.uuidv4() }),
  z.object({ status: z.literal('expired'), id: z.uuidv4(), until: z.number() }),
  z.object({
    status: z.literal('pending'),
    experiment: z.string(),
    started: z.number(),
    body: z.object({
      client_id: z.uuid(),
      assignment_id: z.uuidv4(),
      revision: z.number().int().nonnegative(),
      version: z.string().optional(),
      platform: z.string().optional(),
      usage_notice: z.string(),
      consented: z.literal(true)
    })
  }),
  z.object({
    status: z.literal('assigned'),
    client: z.uuid(),
    assignment,
    offset: z.number(),
    seen: z.array(z.string()),
    events: z.array(z.object({ kind: z.string(), route: z.string(), at: z.iso.datetime() }))
  })
])
