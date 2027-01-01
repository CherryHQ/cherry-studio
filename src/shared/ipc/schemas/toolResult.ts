import * as z from 'zod'

import { defineRoute } from '../define'

export const shellCommandProgramSchema = z.strictObject({
  program: z.string().min(1).max(64),
  detail: z.string().min(1).max(64).optional()
})

export type ShellCommandProgram = z.infer<typeof shellCommandProgramSchema>

export const toolResultRequestSchemas = {
  'tool_result.preview_image': defineRoute({
    input: z.strictObject({ url: z.url().max(8192), imageHint: z.boolean() }),
    output: z.string().nullable()
  }),
  'tool_result.classify_shell_commands': defineRoute({
    input: z.strictObject({
      commands: z
        .array(
          z.strictObject({
            command: z.string().max(16 * 1024),
            dialect: z.enum(['bash', 'powershell']).optional()
          })
        )
        .max(128)
    }),
    output: z.array(shellCommandProgramSchema.nullable())
  })
}
