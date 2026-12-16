import * as z from 'zod'

import { ReasoningEndpointOverridesSchema, ReasoningOverridesPatchSchema } from '@shared/data/types/reasoningOverrides'
import { ReasoningEffortOptionSchema } from '@shared/types/aiSdk'

import { defineRoute } from '../define'
import { LogoImageIntentSchema } from './entityImage'

/**
 * Provider imperative IPC commands. `provider.set_logo` sends business intent +
 * raw bytes (a logo edit can't go through DataApi, which carries no bytes); the
 * main handler delegates to `setProviderLogo`, which creates the `file_entry`,
 * binds it via the provider's `file_ref` slot, and compensates on failure.
 */
export const providerRequestSchemas = {
  'provider.preview_reasoning': defineRoute({
    input: z.strictObject({
      providerId: z.string().min(1),
      modelId: z.string().min(1),
      endpoint: ReasoningEndpointOverridesSchema.keyof(),
      selection: ReasoningEffortOptionSchema,
      patch: ReasoningOverridesPatchSchema.nullable().optional(),
      maxTokens: z.number().int().positive().optional()
    }),
    output: z.union([
      z.strictObject({
        ok: z.literal(true),
        selectable: z.array(z.string()),
        requested: ReasoningEffortOptionSchema,
        effective: ReasoningEffortOptionSchema,
        kind: z.string(),
        fragment: z.string(),
        sources: z.record(z.string(), z.enum(['model', 'endpoint', 'inherited'])),
        budget: z.boolean(),
        off: z.boolean(),
        auto: z.boolean(),
        levels: z.boolean(),
        dormant: z.boolean()
      }),
      z.strictObject({ ok: z.literal(false), error: z.string() })
    ])
  }),
  'provider.set_logo': defineRoute({
    input: z.strictObject({ providerId: z.string().min(1), image: LogoImageIntentSchema }),
    output: z.void()
  })
}
