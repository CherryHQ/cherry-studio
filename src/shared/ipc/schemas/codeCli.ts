import * as z from 'zod'

import { CLI_CONFIG_TARGET_IDS, FILE_CONFIGURED_CLI_TOOL_IDS } from '@shared/cliConfig'
import { CodeCli } from '@shared/types/codeCli'

import { defineRoute } from '../define'
import { operationResultSchema } from './common'

/** CLI launch and raw configuration RPCs; OpenClaw's provider/model synchronization stays in its own service. */
const terminalConfigSchema = z.object({
  id: z.string(),
  name: z.string()
})

const runBaseSchema = z.object({
  cliTool: z.enum(CodeCli),
  // Plain string on purpose: the service owns the friendly "Directory does not
  // exist" message; a zod floor would reroute empty input to a router error.
  directory: z.string(),
  terminal: z.string().optional()
})

const codeCliRunInputSchema = z.discriminatedUnion('mode', [
  // Launch with a Cherry-injected provider/model.
  runBaseSchema.extend({
    mode: z.literal('normal'),
    providerId: z.string().min(1),
    model: z.string().min(1),
    // Gateway launch: the CLI runs against the local API gateway, which addresses
    // models as `providerId:modelId`. Antigravity consumes this flag to pass
    // the gateway address on the command line; other tools carry gateway addressing in
    // their own config and ignore it.
    gateway: z.boolean().optional()
  }),
  // Claude-only `/login` flow (ClaudeCodeSettings).
  runBaseSchema.extend({
    mode: z.literal('login-flow'),
    cliTool: z.literal(CodeCli.CLAUDE_CODE)
  }),
  // Launch with no injected provider: the tool's own stored login (login-capable
  // CLIs) and providerless CLIs (qoder/copilot) both send this shape.
  runBaseSchema.extend({
    mode: z.literal('own-login')
  })
])

export type CodeCliRunInput = z.infer<typeof codeCliRunInputSchema>

// ── Request schemas ──
const localAgentConfigOwner = z.object({ agentId: z.string().min(1), providerId: z.string().min(1) }).optional()

export const codeCliRequestSchemas = {
  'code_cli.run': defineRoute({
    input: codeCliRunInputSchema,
    output: operationResultSchema
  }),
  'code_cli.read_config': defineRoute({
    // Targets, not paths — the same enum allow-list as write_config. Duplicate
    // targets are deduplicated here (first occurrence wins): one entry per file.
    input: z.object({
      localAgent: localAgentConfigOwner,
      targets: z.array(z.enum(CLI_CONFIG_TARGET_IDS)).transform((targets) => [...new Set(targets)])
    }),
    // content === null ⇔ the file does not exist (ENOENT); other read errors reject.
    output: z.object({
      files: z.array(
        z.object({
          target: z.enum(CLI_CONFIG_TARGET_IDS),
          path: z.string(),
          content: z.string().nullable()
        })
      )
    })
  }),
  'code_cli.write_config': defineRoute({
    // Targets, not paths: the enum is the write allow-list, and main resolves
    // each target to its spec path itself — a compromised renderer cannot point
    // this route at an arbitrary file.
    input: z.object({
      localAgent: localAgentConfigOwner,
      cliTool: z.enum(FILE_CONFIGURED_CLI_TOOL_IDS),
      expectedFiles: z
        .array(
          z.object({
            target: z.enum(CLI_CONFIG_TARGET_IDS),
            path: z.string().optional(),
            content: z.string().nullable()
          })
        )
        .optional(),
      files: z
        .array(
          z.union([
            z.object({
              target: z.enum(CLI_CONFIG_TARGET_IDS),
              content: z.string().max(1024 * 1024)
            }),
            z.object({
              target: z.literal('codex-auth'),
              delete: z.literal(true)
            })
          ])
        )
        .min(1)
    }),
    output: operationResultSchema
  }),
  'code_cli.get_available_terminals': defineRoute({
    input: z.void(),
    output: z.array(terminalConfigSchema)
  })
}
