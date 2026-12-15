import * as z from 'zod'

import {
  isValidPluginSettingKey,
  MAX_PLUGIN_SETTING_KEY_LENGTH,
  type PluginDescriptorSummary,
  type PluginEventEnvelope
} from '@cherrystudio/plugin-sdk'
import { EntityTypeSchema } from '@shared/data/types/entityType'
import { pluginApprovedHostSchema, pluginGrantPermissionSchema } from '@shared/utils/pluginGrants'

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

export const pluginDisplayMetadataSchema = z.object({
  displayName: z.string(),
  shortDescription: z.string().optional(),
  longDescription: z.string().optional(),
  developerName: z.string().optional(),
  category: z.string().optional(),
  capabilities: z.array(z.string()).optional(),
  websiteUrl: z.string().optional(),
  privacyPolicyUrl: z.string().optional(),
  termsOfServiceUrl: z.string().optional(),
  starterPrompts: z.array(z.string()).optional(),
  brandColor: z.string().optional(),
  logoDataUrl: z.string().optional(),
  homepage: z.string().optional(),
  repository: z.string().optional(),
  license: z.string().optional(),
  keywords: z.array(z.string()).optional()
})

export const pluginSkillSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  relativeDir: z.string(),
  installedSkillId: z.string().optional()
})

export const pluginMcpServerSummarySchema = z.object({
  key: z.string(),
  name: z.string(),
  type: z.enum(['stdio', 'sse', 'streamableHttp']),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  baseUrl: z.string().optional(),
  sourceFile: z.string(),
  installedServerId: z.string().optional()
})

export const pluginDiagnosticSchema = z.object({
  level: z.enum(['warning', 'error']),
  code: z.string(),
  message: z.string(),
  path: z.string().optional()
})

export const pluginInstallGrantsPreviewSchema = z.object({
  requestedPermissions: z.array(pluginGrantPermissionSchema),
  requestedNetworkHosts: z.array(pluginApprovedHostSchema),
  addedPermissions: z.array(pluginGrantPermissionSchema),
  addedNetworkHosts: z.array(pluginApprovedHostSchema)
})

export const pluginCatalogGrantsSchema = z.object({
  grantedPermissions: z.array(pluginGrantPermissionSchema),
  pendingPermissions: z.array(pluginGrantPermissionSchema),
  grantedNetworkHosts: z.array(pluginApprovedHostSchema),
  pendingNetworkHosts: z.array(pluginApprovedHostSchema),
  grantedVersion: z.string().nullable()
})

export type PluginInstallGrantsPreview = z.infer<typeof pluginInstallGrantsPreviewSchema>
export type PluginCatalogGrants = z.infer<typeof pluginCatalogGrantsSchema>

export const pluginCatalogItemSchema = pluginDescriptorSummarySchema.extend({
  source: z.enum(['builtin', 'remote', 'local', 'archive']),
  sourceUrl: z.string().nullable().optional(),
  manifestSource: z.string().optional(),
  display: pluginDisplayMetadataSchema,
  skills: z.array(pluginSkillSummarySchema),
  mcpServers: z.array(pluginMcpServerSummarySchema),
  grants: pluginCatalogGrantsSchema.optional(),
  diagnostics: z.array(pluginDiagnosticSchema).optional(),
  installedAt: z.number().optional(),
  updatedAt: z.number().optional()
})

export const pluginInstallSourceInputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('url'), target: z.string().min(1).max(2048) }).strict(),
  z.object({ kind: z.literal('local_dir'), target: z.string().min(1).max(4096) }).strict(),
  z.object({ kind: z.literal('zip'), target: z.string().min(1).max(4096) }).strict()
])

export const pluginInstallPreviewSchema = z.object({
  previewId: z.string(),
  pluginId: z.string(),
  name: z.string(),
  version: z.string(),
  digest: z.string(),
  source: z.enum(['remote', 'local', 'archive']),
  sourceUrl: z.string().nullable(),
  manifestSource: z.string(),
  isUpgrade: z.boolean(),
  existingVersion: z.string().nullable(),
  display: pluginDisplayMetadataSchema,
  skills: z.array(pluginSkillSummarySchema),
  mcpServers: z.array(pluginMcpServerSummarySchema),
  serverGrants: pluginInstallGrantsPreviewSchema.optional(),
  diagnostics: z.array(pluginDiagnosticSchema)
})

export type PluginCatalogItem = z.infer<typeof pluginCatalogItemSchema>
export type PluginInstallPreview = z.infer<typeof pluginInstallPreviewSchema>
export type PluginInstallSourceRequest = z.infer<typeof pluginInstallSourceInputSchema>

export const pluginCustomCaCertificateSchema = z.object({
  subject: z.string(),
  issuer: z.string(),
  validTo: z.string(),
  fingerprint256: z.string(),
  isCa: z.boolean()
})

export const pluginCustomCaInspectionSchema = z.object({
  filePath: z.string(),
  certificates: z.array(pluginCustomCaCertificateSchema)
})

export type PluginCustomCaCertificate = z.infer<typeof pluginCustomCaCertificateSchema>
export type PluginCustomCaInspection = z.infer<typeof pluginCustomCaInspectionSchema>

export const pluginRequestSchemas = {
  'plugin.rpc.call': defineRoute({
    input: z
      .object({
        pluginId: z.string().min(1).max(128),
        path: z.array(z.string().min(1).max(128)).min(1).max(16),
        input: z.unknown(),
        callId: z.string().min(1).max(128).optional(),
        entityScopes: z.partialRecord(EntityTypeSchema, z.array(z.string().min(1).max(256)).max(100)).optional()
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
  'plugin.catalog': defineRoute({
    input: z.void(),
    output: z.array(pluginCatalogItemSchema)
  }),
  'plugin.set_enabled': defineRoute({
    input: z.object({ pluginId: z.string().min(1).max(128), enabled: z.boolean() }).strict(),
    output: pluginDescriptorSummarySchema
  }),
  'plugin.retry': defineRoute({
    input: z.object({ pluginId: z.string().min(1).max(128) }).strict(),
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
  'plugin.install.preview': defineRoute({
    input: pluginInstallSourceInputSchema,
    output: pluginInstallPreviewSchema
  }),
  'plugin.install.preview_archive': defineRoute({
    input: z.object({ buffer: z.instanceof(ArrayBuffer), fileName: z.string().min(1).max(255) }).strict(),
    output: pluginInstallPreviewSchema
  }),
  'plugin.install.confirm': defineRoute({
    input: z
      .object({
        previewId: z.string().min(1).max(128),
        approvePermissionExpansion: z.boolean().optional(),
        approvedPermissions: z.array(pluginGrantPermissionSchema).optional(),
        approvedNetworkHosts: z.array(pluginApprovedHostSchema).optional()
      })
      .strict(),
    output: pluginCatalogItemSchema
  }),
  'plugin.grants.set': defineRoute({
    input: z
      .object({
        pluginId: z.string().min(1).max(128),
        permissions: z.array(pluginGrantPermissionSchema),
        networkHosts: z.array(pluginApprovedHostSchema).optional()
      })
      .strict(),
    output: pluginCatalogGrantsSchema
  }),
  'plugin.grants.revoke': defineRoute({
    input: z
      .object({
        pluginId: z.string().min(1).max(128),
        permissions: z.array(pluginGrantPermissionSchema).optional(),
        networkHosts: z.array(pluginApprovedHostSchema).optional()
      })
      .strict(),
    output: pluginCatalogGrantsSchema
  }),
  'plugin.install.cancel': defineRoute({
    input: z.object({ previewId: z.string().min(1).max(128) }).strict(),
    output: z.void()
  }),
  'plugin.uninstall': defineRoute({
    input: z.object({ pluginId: z.string().min(1).max(128) }).strict(),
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
  }),
  'plugin.tls.inspect_ca_file': defineRoute({
    input: z.object({ filePath: z.string().min(1).max(4096) }).strict(),
    output: pluginCustomCaInspectionSchema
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
