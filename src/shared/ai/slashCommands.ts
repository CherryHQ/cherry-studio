import * as z from 'zod'

export const SlashCommandSchema = z.strictObject({
  command: z.string(),
  description: z.string().optional(),
  skill: z.literal(true).optional(),
  subcommands: z.array(z.string()).readonly().optional(),
  goalStatus: z.literal(true).optional()
})

export type SlashCommand = z.infer<typeof SlashCommandSchema>
