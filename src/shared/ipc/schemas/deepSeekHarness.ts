import * as z from 'zod'

import { UniqueModelIdSchema } from '@shared/data/types/model'
import {
  DEEPSEEK_HARNESS_AGENT_PRESETS,
  DEEPSEEK_HARNESS_PERMISSION_MODES,
  DEFAULT_DEEPSEEK_HARNESS_SETTINGS
} from '@shared/types/codeCli'

import { defineRoute } from '../define'
import { operationResultSchema } from './common'

const configInput = z
  .object({
    mode: z.enum(['direct', 'gateway']),
    uniqueModelId: UniqueModelIdSchema,
    agentPreset: z.enum(DEEPSEEK_HARNESS_AGENT_PRESETS).default(DEFAULT_DEEPSEEK_HARNESS_SETTINGS.agentPreset),
    permissionMode: z.enum(DEEPSEEK_HARNESS_PERMISSION_MODES).default(DEFAULT_DEEPSEEK_HARNESS_SETTINGS.permissionMode)
  })
  .strict()

const pluginSchema = z.object({
  name: z.string(),
  /** Dependency spec as recorded in the profile's `package.json`. */
  spec: z.string(),
  /** DSH profile under `$DSH_HOME/profiles` that installed the plugin. */
  profile: z.string()
})

const pluginInventorySchema = z.object({
  /** Plugins in the `acp` profile that Code Mate boots. */
  installed: z.array(pluginSchema),
  /** Plugins installed in another profile but missing from `acp`. */
  available: z.array(pluginSchema)
})

const pluginSyncResultSchema = z.discriminatedUnion('success', [
  z.object({ name: z.string(), success: z.literal(true) }),
  z.object({ name: z.string(), success: z.literal(false), message: z.string() })
])

export type DeepSeekHarnessPlugin = z.infer<typeof pluginSchema>
export type DeepSeekHarnessPluginInventory = z.infer<typeof pluginInventorySchema>
export type DeepSeekHarnessPluginSyncResult = z.infer<typeof pluginSyncResultSchema>

export const deepSeekHarnessRequestSchemas = {
  'deepseek_harness.start': defineRoute({
    input: configInput,
    output: z.discriminatedUnion('success', [
      z.object({ success: z.literal(true), url: z.string().url() }),
      z.object({ success: z.literal(false), message: z.string() })
    ])
  }),
  'deepseek_harness.apply_model': defineRoute({ input: configInput, output: operationResultSchema }),
  'deepseek_harness.select_gateway_model': defineRoute({
    input: z.object({ uniqueModelId: UniqueModelIdSchema }).strict(),
    output: z.void()
  }),
  'deepseek_harness.stop': defineRoute({
    input: z.void(),
    output: operationResultSchema
  }),
  'deepseek_harness.plugin.list': defineRoute({ input: z.void(), output: pluginInventorySchema }),
  /** Installs available plugins into the `acp` profile; main resolves each spec from disk. */
  'deepseek_harness.plugin.sync': defineRoute({
    input: z.object({ names: z.array(z.string().min(1)).min(1) }).strict(),
    output: z.array(pluginSyncResultSchema)
  })
}
