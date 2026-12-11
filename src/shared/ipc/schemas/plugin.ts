import * as z from 'zod'

import {
  isValidPluginSettingKey,
  MAX_PLUGIN_SETTING_KEY_LENGTH,
  type PluginDescriptorSummary,
  type PluginEventEnvelope
} from '@cherrystudio/plugin-sdk'

import { defineRoute } from '../define'

const serializedPluginErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
  outcome: z.enum(['not-dispatched', 'unknown', 'response-received']).optional(),
  data: z.unknown().optional()
})

const pluginDescriptorSummarySchema = z.object({
  id: z.string(),
  version: z.string(),
  builtin: z.boolean(),
  installState: z.enum(['installed-enabled', 'installed-disabled', 'updating', 'uninstalling', 'uninstalled']),
  runtimeState: z.enum(['dormant', 'activating', 'active', 'draining', 'faulted', 'disposed']),
  generation: z.number().int().nonnegative(),
  lastError: z.string().optional()
})

export const pluginRequestSchemas = {
  'plugin.rpc.call': defineRoute({
    input: z
      .object({
        pluginId: z.string().min(1).max(128),
        path: z.array(z.string().min(1).max(128)).min(1).max(16),
        input: z.unknown(),
        callId: z.string().min(1).max(128).optional()
      })
      .strict(),
    output: z.discriminatedUnion('ok', [
      z.object({ ok: z.literal(true), data: z.unknown() }),
      z.object({ ok: z.literal(false), error: serializedPluginErrorSchema })
    ])
  }),
  'plugin.rpc.cancel': defineRoute({
    input: z.object({ callId: z.string().min(1).max(128) }).strict(),
    output: z.object({ cancelled: z.boolean() })
  }),
  'plugin.list': defineRoute({
    input: z.void(),
    output: z.array(pluginDescriptorSummarySchema)
  }),
  'plugin.set_enabled': defineRoute({
    input: z.object({ pluginId: z.string().min(1).max(128), enabled: z.boolean() }).strict(),
    output: pluginDescriptorSummarySchema
  }),
  'plugin.clear_cache': defineRoute({
    input: z.object({ pluginId: z.string().min(1).max(128) }).strict(),
    output: z.void()
  }),
  'plugin.clear_data': defineRoute({
    input: z
      .object({
        pluginId: z.string().min(1).max(128),
        includeSecrets: z.boolean().optional()
      })
      .strict(),
    output: z.void()
  }),
  'plugin.settings.get': defineRoute({
    input: z.object({ pluginId: z.string().min(1).max(128) }).strict(),
    output: z.record(z.string(), z.unknown())
  }),
  'plugin.settings.set': defineRoute({
    input: z
      .object({
        pluginId: z.string().min(1).max(128),
        key: z
          .string()
          .min(1)
          .max(MAX_PLUGIN_SETTING_KEY_LENGTH)
          .refine((key) => isValidPluginSettingKey(key), { message: 'Plugin setting key is reserved' }),
        value: z.unknown()
      })
      .strict(),
    output: z.void()
  })
}

export type PluginStorageClearedEvent = {
  readonly pluginId: string
  readonly scope: 'cache' | 'data'
}

export type PluginEventSchemas = {
  'plugin.event': PluginEventEnvelope
  'plugin.state_changed': PluginDescriptorSummary
  'plugin.storage_cleared': PluginStorageClearedEvent
}
