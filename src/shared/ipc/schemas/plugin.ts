import * as z from 'zod'

import type { PluginEventMeta } from '@cherrystudio/protocol/plugin/event'
import type { PageWindowAction } from '@cherrystudio/protocol/plugin/surfaces'
import {
  ComponentChangeSchema,
  McpComponentAccessSchema,
  type McpServer,
  McpServerTypeSchema
} from '@shared/data/types/mcpServer'
import type { PluginMarketplaceItem } from '@shared/types/pluginMarketplace'
import { officialPackageDigestSchema } from '@shared/utils/officialPluginModule'
import {
  pageActionPreviewLimit,
  pageRoute,
  surfaceDemand,
  surfaceInvocation,
  surfaceOwner,
  surfaceResult,
  surfaceReading,
  surfaceScope,
  surfaceStatus,
  workspaceChoice,
  type workspaceProgress
} from '@shared/utils/pluginSurfaces'

import { defineRoute } from '../define'

// Storage keys include the settings namespace in the 512-character limit.
const MAX_PLUGIN_SETTING_KEY_LENGTH = 512 - 'settings.'.length
const reservedKeys = new Set(['__proto__', 'constructor', 'prototype'])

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
  cacheEpoch: z.number().int().nonnegative().optional(),
  revision: z.number().int().nonnegative().optional(),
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

export const pluginManifestPreviewSchema = z.object({
  name: z.string().min(1).max(128),
  version: z.string().optional(),
  display: pluginDisplayMetadataSchema.pick({
    displayName: true,
    shortDescription: true,
    developerName: true,
    license: true,
    keywords: true,
    websiteUrl: true,
    repository: true,
    privacyPolicyUrl: true,
    termsOfServiceUrl: true
  }),
  engines: z.object({ cherry: z.string().optional(), sdk: z.string().optional() }).optional(),
  hostAccess: z.array(z.string()).optional()
})
export type PluginManifestPreview = z.infer<typeof pluginManifestPreviewSchema>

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
  env: z.record(z.string(), z.string()).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  sourceFile: z.string(),
  installedServerId: z.string().optional()
})

export const pluginDiagnosticSchema = z.object({
  level: z.enum(['warning', 'error']),
  code: z.string(),
  message: z.string(),
  path: z.string().optional()
})

const updateTiming = z.enum(['disabled', 'restart', 'live', 'busy'])
export const pluginCatalogItemSchema = pluginDescriptorSummarySchema.extend({
  source: z.enum(['builtin', 'remote', 'local', 'archive']),
  official: z
    .strictObject({
      digest: officialPackageDigestSchema,
      hostAccess: z.array(z.string()),
      denied: z.array(z.string()),
      pending: z.strictObject({ version: z.string(), timing: updateTiming.or(z.literal('expired')) }).optional()
    })
    .optional(),
  sourceUrl: z.string().nullable().optional(),
  manifestSource: z.string().optional(),
  display: pluginDisplayMetadataSchema,
  skills: z.array(pluginSkillSummarySchema),
  mcpServers: z.array(
    pluginMcpServerSummarySchema.extend({
      type: McpServerTypeSchema,
      tools: z.array(z.string()).optional()
    })
  ),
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
  diagnostics: z.array(pluginDiagnosticSchema)
})

export type PluginCatalogItem = z.infer<typeof pluginCatalogItemSchema>
const officialTarget = z.strictObject({
  pluginId: z
    .string()
    .max(64)
    .regex(/^cherry\.[a-z0-9][a-z0-9.-]*$/),
  version: z.string().min(1).max(256)
})
const officialBase = z.strictObject({ version: officialTarget.shape.version, digest: officialPackageDigestSchema })
const officialBrowse = z.strictObject({ language: z.enum(['en', 'zh']) })
export type OfficialPluginBrowse = z.infer<typeof officialBrowse>
const MAX_PLUGIN_CHANGELOG_BYTES = 64 * 1024
const MAX_PLUGIN_CHANGELOG_ENTRIES = 100
export const pluginChangelogEntrySchema = z.strictObject({
  version: officialTarget.shape.version,
  notes: z.string().min(1).max(MAX_PLUGIN_CHANGELOG_BYTES)
})
export type PluginChangelogEntry = z.infer<typeof pluginChangelogEntrySchema>
const officialRelease = officialTarget.extend({
  tarballLength: z.int().positive(),
  base: officialBase.optional(),
  managed: z.literal(true).optional(),
  incompatible: z
    .strictObject({
      cherry: z.string().min(1).max(128),
      sdk: z.string().min(1).max(128)
    })
    .optional(),
  logoDataUrl: pluginDisplayMetadataSchema.shape.logoDataUrl,
  manifest: pluginManifestPreviewSchema.optional(),
  changelog: z.array(pluginChangelogEntrySchema).min(1).max(MAX_PLUGIN_CHANGELOG_ENTRIES).optional(),
  introduction: z
    .strictObject({
      title: z.string().min(1).max(80),
      summary: z.string().min(1).max(280),
      readme: z.url()
    })
    .optional()
})
export type OfficialUpdateBase = z.infer<typeof officialBase>
const officialConsent = z.strictObject({ previewId: z.uuid(), capabilityDigest: z.string().regex(/^[a-f0-9]{64}$/) })
const officialPreview = officialConsent.extend({
  ...officialTarget.shape,
  displayName: pluginDisplayMetadataSchema.shape.displayName.optional(),
  hostAccess: z.array(z.string()),
  denied: z.array(z.string()).optional(),
  update: z
    .strictObject({
      base: officialBase,
      added: z.array(z.string()),
      removed: z.array(z.string()),
      timing: updateTiming
    })
    .optional()
})
export type OfficialPluginRelease = z.infer<typeof officialRelease>
export type OfficialPluginPreview = z.infer<typeof officialPreview>

export type PluginInstallPreview = z.infer<typeof pluginInstallPreviewSchema>
export type PluginInstallSourceRequest = z.infer<typeof pluginInstallSourceInputSchema>

export const localPluginPlacementSchema = z.object({
  sourceName: z.string(),
  directoryPath: z.string()
})

export const localPluginCandidateSchema = z.object({
  id: z.string(),
  name: z.string(),
  version: z.string(),
  description: z.string().optional(),
  directoryPath: z.string(),
  skillCount: z.number().int().nonnegative(),
  mcpServerCount: z.number().int().nonnegative(),
  status: z.enum(['available', 'installed']),
  placements: z.array(localPluginPlacementSchema)
})

export type LocalPluginPlacement = z.infer<typeof localPluginPlacementSchema>
export type LocalPluginCandidate = z.infer<typeof localPluginCandidateSchema>

const settingsGenerationSchema = z.int().nonnegative()

const hostCallerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('host') }),
  z.strictObject({
    kind: z.literal('plugin'),
    pluginId: z.string().min(1).max(128),
    generation: z.int().positive()
  })
])

export type PluginHostCaller = z.infer<typeof hostCallerSchema>

const pluginClearResultSchema = z
  .object({
    bootId: z.string().min(1),
    cacheEpoch: z.number().int().nonnegative()
  })
  .strict()

const pageWindowActionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('link'), url: z.url({ protocol: /^https$/ }).max(4096) }),
  z.strictObject({ kind: z.literal('workspace') }),
  z.strictObject({ kind: z.enum(['open-session', 'delete-session']), sessionId: z.string().min(1).max(512) }),
  z.strictObject({
    kind: z.literal('conversation'),
    sessionId: z.string().min(1).max(512),
    title: z.string().max(256),
    context: z.strictObject({ id: z.string().max(1024), content: z.string().max(pageActionPreviewLimit) }).optional()
  })
])

type HostPageWindowAction =
  | Exclude<PageWindowAction, { kind: 'conversation' }>
  | (Omit<Extract<PageWindowAction, { kind: 'conversation' }>, 'context'> & {
      context?: Extract<PageWindowAction, { kind: 'conversation' }>['context']
    })
type IsExact<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type AssertTrue<T extends true> = T
type Normalize<T> = T extends object ? { [K in keyof T]: Normalize<T[K]> } : T
export type PageWindowActionContractCheck = AssertTrue<
  IsExact<Normalize<z.output<typeof pageWindowActionSchema>>, Normalize<HostPageWindowAction>>
>

const publicationOwner = surfaceOwner.omit({ instance: true })
const workspaceOperation = publicationOwner.extend({ operationId: z.string().min(1).max(256) })

export const pluginRequestSchemas = {
  'plugin.host.call': defineRoute({
    input: z
      .object({
        caller: hostCallerSchema,
        path: z.array(z.string().min(1).max(128)).min(1).max(16),
        input: z.unknown(),
        callId: z.string().min(1).max(128)
      })
      .strict(),
    output: z.discriminatedUnion('ok', [
      z.object({ ok: z.literal(true), data: z.unknown() }),
      z.object({ ok: z.literal(false), error: serializedPluginErrorSchema })
    ])
  }),
  'plugin.host.cancel': defineRoute({
    input: z.object({ callId: z.string().min(1).max(128) }).strict(),
    output: z.object({ cancelled: z.boolean() })
  }),
  'plugin.rpc.call': defineRoute({
    input: z
      .object({
        generation: z.int().positive().optional(),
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
  'plugin.surface.status': defineRoute({
    input: publicationOwner.extend({ locale: surfaceScope.shape.locale }),
    output: surfaceStatus
  }),
  'plugin.surface.read': defineRoute({
    input: surfaceOwner.extend({
      scope: surfaceScope,
      demand: surfaceDemand
    }),
    output: surfaceReading
  }),
  'plugin.surface.invoke': defineRoute({
    input: surfaceOwner.extend(surfaceInvocation.shape),
    output: surfaceResult
  }),
  'plugin.workspace.list': defineRoute({
    input: publicationOwner.extend({ cursor: z.string().max(2048).optional() }),
    output: z.strictObject({ items: z.array(workspaceChoice).max(100), next: z.string().max(2048).optional() })
  }),
  'plugin.workspace.resolve': defineRoute({
    input: workspaceOperation.extend({ token: z.uuid(), phase: z.enum(['preflight', 'prepare']) }),
    output: z.discriminatedUnion('status', [
      z.strictObject({ status: z.literal('ready'), path: z.string().min(1).max(4096) }),
      z.strictObject({ status: z.literal('background') })
    ])
  }),
  'plugin.workspace.cancel': defineRoute({ input: workspaceOperation, output: z.void() }),
  'plugin.page.open': defineRoute({
    input: publicationOwner.extend({ route: pageRoute, dark: z.boolean(), force: z.boolean().optional() }),
    output: z.strictObject({ id: z.uuid(), src: z.string(), partition: z.string() })
  }),
  'plugin.page.decide': defineRoute({
    input: z.strictObject({ id: z.uuid(), token: z.uuid(), accept: z.boolean() }),
    output: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('quote'),
        sessionId: z.string().min(1),
        selectedText: z.string().min(1).max(pageActionPreviewLimit)
      }),
      z.strictObject({
        kind: z.literal('window'),
        action: pageWindowActionSchema
      }),
      z.strictObject({ kind: z.literal('done') })
    ])
  }),
  'plugin.page.complete': defineRoute({
    input: z.strictObject({
      id: z.uuid(),
      token: z.uuid(),
      status: z.enum(['done', 'cancelled', 'error']),
      workspaceId: z.string().min(1).max(512).optional()
    }),
    output: z.void()
  }),
  'plugin.page.close': defineRoute({ input: z.strictObject({ id: z.uuid() }), output: z.void() }),
  'plugin.surface.release': defineRoute({
    input: surfaceOwner,
    output: z.void()
  }),
  'plugin.ui_manifest': defineRoute({
    input: z.strictObject({ pluginId: z.string().min(1).max(128) }),
    output: z.unknown()
  }),
  'plugin.list': defineRoute({
    input: z.void(),
    output: z.array(pluginDescriptorSummarySchema)
  }),
  'plugin.catalog': defineRoute({
    input: z.void(),
    output: z.array(pluginCatalogItemSchema)
  }),
  'plugin.discover_local': defineRoute({
    input: z.void(),
    output: z.array(localPluginCandidateSchema)
  }),
  'plugin.get': defineRoute({
    input: z.object({ pluginId: z.string().min(1).max(128) }).strict(),
    output: pluginCatalogItemSchema.nullable()
  }),
  'plugin.access.get': defineRoute({
    input: z.object({ pluginId: z.string().min(1).max(128) }).strict(),
    output: McpComponentAccessSchema
  }),
  'plugin.access.patch': defineRoute({
    input: z.object({ pluginId: z.string().min(1).max(128), change: ComponentChangeSchema }).strict(),
    output: McpComponentAccessSchema
  }),
  'plugin.set_enabled': defineRoute({
    input: z.object({ pluginId: z.string().min(1).max(128), enabled: z.boolean() }).strict(),
    output: pluginDescriptorSummarySchema
  }),
  'plugin.clear_cache': defineRoute({
    input: z.object({ pluginId: z.string().min(1).max(128) }).strict(),
    output: pluginClearResultSchema
  }),
  'plugin.clear_data': defineRoute({
    input: z
      .object({
        pluginId: z.string().min(1).max(128),
        includeSecrets: z.boolean().optional()
      })
      .strict(),
    output: pluginClearResultSchema
  }),
  /** Plugin market entries. `refresh` requests the hosted catalog first and rejects when that fails. */
  'plugin.marketplace.list': defineRoute({
    input: z.strictObject({ refresh: z.boolean() }),
    output: z.custom<PluginMarketplaceItem[]>()
  }),
  /** Installs a `remote` or `builtin` entry by ID. `values` are keyed by `pluginParamId`. */
  'plugin.marketplace.install': defineRoute({
    input: z.strictObject({
      id: z.string().min(1).max(128),
      name: z.string().min(1).max(128).optional(),
      values: z.record(z.string().max(256), z.string().max(8192))
    }),
    output: z.custom<McpServer>()
  }),
  'plugin.official.list': defineRoute({ input: officialBrowse.optional(), output: z.array(officialRelease) }),
  'plugin.official.preview': defineRoute({ input: officialTarget, output: officialPreview }),
  'plugin.official.preview_update': defineRoute({
    input: officialTarget.extend({ base: officialBase }),
    output: officialPreview
  }),
  'plugin.official.set_access': defineRoute({
    input: officialBase.extend({
      pluginId: officialTarget.shape.pluginId,
      key: z.string().min(1).max(128),
      allowed: z.boolean()
    }),
    output: z.void()
  }),
  'plugin.official.retry_update': defineRoute({
    input: officialTarget.extend({ base: officialBase }),
    output: pluginDescriptorSummarySchema
  }),
  'plugin.official.confirm_update': defineRoute({
    input: officialConsent.extend({ acceptAdditionalAccess: z.boolean() }),
    output: pluginDescriptorSummarySchema
  }),
  'plugin.official.confirm': defineRoute({ input: officialConsent, output: pluginDescriptorSummarySchema }),
  'plugin.official.cancel': defineRoute({ input: officialConsent.pick({ previewId: true }), output: z.void() }),
  'plugin.install.preview': defineRoute({
    input: pluginInstallSourceInputSchema,
    output: pluginInstallPreviewSchema
  }),
  'plugin.install.preview_archive': defineRoute({
    input: z.object({ buffer: z.instanceof(ArrayBuffer), fileName: z.string().min(1).max(255) }).strict(),
    output: pluginInstallPreviewSchema
  }),
  'plugin.install.confirm': defineRoute({
    input: z.object({ previewId: z.string().min(1).max(128), requireSkills: z.boolean().optional() }).strict(),
    output: pluginCatalogItemSchema
  }),
  'plugin.install.cancel': defineRoute({
    input: z.object({ previewId: z.string().min(1).max(128) }).strict(),
    output: z.void()
  }),
  'plugin.uninstall': defineRoute({
    input: z.object({ pluginId: z.string().min(1).max(128), cleanupOnly: z.literal(true).optional() }).strict(),
    output: pluginClearResultSchema
  }),
  'plugin.settings.get': defineRoute({
    input: z.object({ pluginId: z.string().min(1).max(128) }).strict(),
    output: z.object({ generation: settingsGenerationSchema, values: z.record(z.string(), z.unknown()) })
  }),
  'plugin.settings.set': defineRoute({
    input: z
      .object({
        pluginId: z.string().min(1).max(128),
        key: z
          .string()
          .min(1)
          .max(MAX_PLUGIN_SETTING_KEY_LENGTH)
          .refine((key) => !reservedKeys.has(key), { message: 'Plugin setting key is reserved' }),
        value: z.unknown(),
        generation: settingsGenerationSchema
      })
      .strict(),
    output: z.void()
  })
}

export type PluginStorageClearedEvent =
  | {
      readonly pluginId: string
      readonly scope: 'data'
      readonly generation: number
      readonly cacheEpoch?: number
      readonly bootId?: string
    }
  | {
      readonly pluginId: string
      readonly scope: 'cache'
      readonly cacheEpoch: number
      readonly bootId?: string
    }

export type PluginEventSchemas = {
  'plugin.host.progress': {
    readonly callId: string
    readonly progress: unknown
  }
  'plugin.event': {
    readonly pluginId: string
    readonly event: string
    readonly visibility?: 'private' | 'public'
    readonly payload: unknown
    readonly scope?: Readonly<Record<string, string>>
  } & PluginEventMeta
  'plugin.access_changed': { readonly pluginId?: string }
  'plugin.workspace.progress': z.infer<typeof workspaceOperation> & { progress: z.infer<typeof workspaceProgress> }
  'plugin.page.pending': { id: string; action: { token: string; kind: 'quote' | 'command'; preview: string } | null }
  'plugin.page.closed': { id: string }
  'plugin.surface.invalidate': { pluginId: string; generation: number; instance: string }
  'plugin.surface.reset': { pluginId: string; generation: number }
  'plugin.state_changed': Readonly<z.infer<typeof pluginDescriptorSummarySchema>>
  'plugin.replacement_changed': { pluginId: string; enabled: boolean }
  'plugin.storage_cleared': PluginStorageClearedEvent
}
