import * as z from 'zod'

import {
  officialPairingFingerprintSchema,
  officialPairingRequestSchema,
  officialPairingResponseSchema
} from '@shared/data/preference/officialSyncPairingSchemas'
import { officialSyncEnrollmentSchema, officialSyncTargetSchema } from '@shared/data/preference/officialSyncSchemas'
import type { SidebarShortcutItem } from '@shared/data/preference/preferenceTypes'
import { providerOrderSchema, providerOrderSyncKey } from '@shared/data/preference/providerOrderSync'
import {
  selfHostedSyncEnrollmentSchema,
  selfHostedSyncTargetSchema,
  syncUploadHoldSchema
} from '@shared/data/preference/selfHostedSyncSchemas'
import { sidebarOrderSchema, sidebarSyncKey } from '@shared/data/preference/sidebarShortcutSync'
import { PromptIdSchema, PromptOrderSyncKeySchema, PromptVisibilitySchema } from '@shared/data/types/prompt'
import { languageEnglishNameMap } from '@shared/utils/languages'

import { defineRoute } from '../define'

const scalarConflictKey = z.enum([
  'ui.theme_mode',
  'ui.navbar.position',
  'ui.tabs.connected',
  'topic.tab.show',
  'chat.code.show_line_numbers',
  'chat.input.show_estimated_tokens',
  'chat.message.show_divider',
  'chat.message.show_outline',
  'chat.web_search.compression.cutoff_limit',
  'chat.web_search.compression.method',
  'chat.web_search.max_results'
])
export const preferenceSyncConflictKey = z.enum([
  ...scalarConflictKey.options,
  'app.language',
  sidebarSyncKey.value,
  providerOrderSyncKey.value
])
const conflictVersion = z.string().regex(/^[a-f0-9]{64}$/)
const conflictValue = z.union([z.boolean(), z.number(), z.string()])
const conflictLanguage = z
  .enum(Object.keys(languageEnglishNameMap) as Array<keyof typeof languageEnglishNameMap>)
  .nullable()
export const preferenceSyncConflictSchema = z.discriminatedUnion('key', [
  z.strictObject({ key: scalarConflictKey, version: conflictVersion, local: conflictValue, remote: conflictValue }),
  z.strictObject({
    key: z.literal('app.language'),
    version: conflictVersion,
    local: conflictLanguage,
    remote: conflictLanguage
  }),
  z.strictObject({
    key: sidebarSyncKey,
    version: conflictVersion,
    local: sidebarOrderSchema,
    remote: sidebarOrderSchema
  }),
  z.strictObject({
    key: providerOrderSyncKey,
    version: conflictVersion,
    local: providerOrderSchema,
    remote: providerOrderSchema
  })
])
const resolvePreferenceSyncConflictSchema = z.strictObject({
  key: preferenceSyncConflictKey,
  version: conflictVersion,
  choice: z.enum(['local', 'remote'])
})
export type PreferenceSyncConflict = z.infer<typeof preferenceSyncConflictSchema>
export type ResolvePreferenceSyncConflict = z.infer<typeof resolvePreferenceSyncConflictSchema>

const promptConflictVersion = z.strictObject({
  title: z.string(),
  content: z.string(),
  visibility: PromptVisibilitySchema
})
const promptSyncConflict = z.strictObject({
  id: PromptIdSchema,
  version: conflictVersion,
  local: promptConflictVersion,
  remote: promptConflictVersion,
  canPublishLocal: z.boolean(),
  collision: z.literal(true).optional(),
  clearsBindings: z.boolean()
})
const resolvePromptSyncConflict = z.strictObject({
  id: PromptIdSchema,
  version: conflictVersion,
  choice: z.enum(['local', 'remote', 'both'])
})
export type PromptSyncConflict = z.infer<typeof promptSyncConflict>
export type ResolvePromptSyncConflict = z.infer<typeof resolvePromptSyncConflict>
const keepBothSyncDefinitions = z.strictObject({
  kind: z.enum(['assistant', 'agent']),
  id: z.uuid(),
  token: conflictVersion
})
export type KeepBothSyncDefinitions = z.infer<typeof keepBothSyncDefinitions>

const promptOrderConflictSummary = z.strictObject({
  key: PromptOrderSyncKeySchema,
  targetName: z.string().optional()
})
const promptOrderEntry = z.strictObject({ id: PromptIdSchema, title: z.string() })
const promptOrderSyncConflict = promptOrderConflictSummary.extend({
  version: conflictVersion,
  local: z.array(promptOrderEntry),
  remote: z.array(promptOrderEntry)
})
const resolvePromptOrderSyncConflict = z.strictObject({
  key: PromptOrderSyncKeySchema,
  version: conflictVersion,
  choice: z.enum(['local', 'remote'])
})
export type PromptOrderSyncConflict = z.infer<typeof promptOrderSyncConflict>
export type ResolvePromptOrderSyncConflict = z.infer<typeof resolvePromptOrderSyncConflict>

const statusSchema = z.strictObject({
  state: z.enum(['local', 'active', 'paused', 'unavailable']),
  target: z.union([selfHostedSyncTargetSchema, officialSyncTargetSchema]).optional(),
  officialAccountConflict: z.literal(true).optional(),
  backupRestoreHold: z.literal(true).optional(),
  canApproveOfficialRecoveryPairing: z.literal(true).optional(),
  canShowPreRestoreCopy: z.literal(true).optional(),
  canExportOfficialRecovery: z.literal(true).optional(),
  uploadHold: syncUploadHoldSchema.optional(),
  pendingConfirmationCount: z.number().int().positive().optional(),
  pendingApplicationCount: z.number().int().positive().optional(),
  retainedConflictCount: z.number().int().positive().optional(),
  preferenceConflicts: z.array(preferenceSyncConflictSchema).optional(),
  promptConflicts: z.array(z.strictObject({ id: PromptIdSchema, title: z.string() })).optional(),
  promptOrderConflicts: z.array(promptOrderConflictSummary).optional(),
  localPreferenceCount: z.number().int().positive().optional(),
  localProviderModelCount: z.number().int().positive().optional(),
  localDefinitionCount: z.number().int().positive().optional(),
  localPromptCount: z.number().int().positive().optional(),
  localTranslationLanguageCount: z.number().int().positive().optional()
})

export type PreferenceSyncStatus = z.infer<typeof statusSchema>
const syncRecoveryPreviewSchema = z.strictObject({
  unchanged: z.number().int().nonnegative(),
  alreadyPublished: z.number().int().nonnegative(),
  needsReview: z.number().int().nonnegative(),
  conflicts: z.array(z.strictObject({ id: z.uuid(), key: z.string() })).optional(),
  confirmationId: z.uuid().optional()
})
export type SyncRecoveryPreview = z.infer<typeof syncRecoveryPreviewSchema>

const syncProfileSelection = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('create'), name: z.string().trim().min(1).max(64), confirmed: z.literal(true) }),
  z.strictObject({ mode: z.literal('switch'), id: z.uuid(), confirmed: z.literal(true) })
])

export type SyncProfileSelection = z.infer<typeof syncProfileSelection>

export const preferenceSyncRequestSchemas = {
  'preference_sync.sidebar_shortcuts.compare_and_set': defineRoute({
    input: z.strictObject({
      expected: z.unknown(),
      next: z.custom<SidebarShortcutItem[]>(Array.isArray),
      normalization: z.literal(true).optional()
    }),
    output: z.discriminatedUnion('applied', [
      z.strictObject({ applied: z.literal(true) }),
      z.strictObject({ applied: z.literal(false), current: z.unknown() })
    ])
  }),
  'preference_sync.status.get': defineRoute({ input: z.void(), output: statusSchema }),
  'preference_sync.backup_restore.show_copy': defineRoute({ input: z.void(), output: z.void() }),
  'preference_sync.backup_restore.export_recovery': defineRoute({ input: z.void(), output: statusSchema }),
  'preference_sync.profiles.list': defineRoute({
    input: z.void(),
    output: z.strictObject({
      available: z.boolean(),
      profiles: z.array(z.strictObject({ id: z.uuid(), name: z.string().nullable(), current: z.boolean() }))
    })
  }),
  'preference_sync.profiles.switch': defineRoute({ input: syncProfileSelection, output: z.void() }),
  'preference_sync.preference_conflict.resolve': defineRoute({
    input: resolvePreferenceSyncConflictSchema,
    output: statusSchema
  }),
  'preference_sync.prompt_conflict.get': defineRoute({
    input: z.strictObject({ id: PromptIdSchema }),
    output: promptSyncConflict.nullable()
  }),
  'preference_sync.prompt_conflict.resolve': defineRoute({
    input: resolvePromptSyncConflict,
    output: statusSchema
  }),
  'preference_sync.definition_conflict.keep_both': defineRoute({
    input: keepBothSyncDefinitions,
    output: z.strictObject({ localId: z.uuid() })
  }),
  'preference_sync.prompt_order_conflict.get': defineRoute({
    input: z.strictObject({ key: PromptOrderSyncKeySchema }),
    output: promptOrderSyncConflict.nullable()
  }),
  'preference_sync.prompt_order_conflict.resolve': defineRoute({
    input: resolvePromptOrderSyncConflict,
    output: statusSchema
  }),
  'preference_sync.official.connect': defineRoute({
    input: z.strictObject({ enrollment: officialSyncEnrollmentSchema, confirmed: z.literal(true) }),
    output: statusSchema
  }),
  'preference_sync.official.space.initialize': defineRoute({
    input: z.strictObject({ confirmed: z.literal(true) }),
    output: statusSchema
  }),
  'preference_sync.official.pairing.begin': defineRoute({
    input: z.void(),
    output: z.strictObject({ request: officialPairingRequestSchema, fingerprint: officialPairingFingerprintSchema })
  }),
  'preference_sync.official.pairing.approve': defineRoute({
    input: z.strictObject({
      request: officialPairingRequestSchema,
      fingerprint: officialPairingFingerprintSchema,
      confirmed: z.literal(true)
    }),
    output: z.strictObject({ response: officialPairingResponseSchema, fingerprint: officialPairingFingerprintSchema })
  }),
  'preference_sync.official.pairing.finish': defineRoute({
    input: z.strictObject({
      response: officialPairingResponseSchema,
      fingerprint: officialPairingFingerprintSchema,
      confirmed: z.literal(true)
    }),
    output: statusSchema
  }),
  'preference_sync.official.set_enabled': defineRoute({
    input: z.strictObject({ enabled: z.boolean() }),
    output: statusSchema
  }),
  'preference_sync.official.recovery.export': defineRoute({ input: z.void(), output: statusSchema }),
  'preference_sync.recovery.preview': defineRoute({
    input: z.void(),
    output: syncRecoveryPreviewSchema.nullable()
  }),
  'preference_sync.recovery.conflict': defineRoute({
    input: z.strictObject({ confirmationId: z.uuid(), conflictId: z.uuid() }),
    output: z.strictObject({ saved: z.string(), remote: z.string() })
  }),
  'preference_sync.recovery.queue': defineRoute({
    input: z.strictObject({
      confirmationId: z.uuid(),
      confirmed: z.literal(true),
      conflictIds: z.array(z.uuid()).optional()
    }),
    output: z.strictObject({ queued: z.number().int().nonnegative(), skipped: z.number().int().nonnegative() })
  }),
  'preference_sync.official.import_configuration': defineRoute({
    input: z.strictObject({ target: officialSyncTargetSchema, confirmed: z.literal(true) }),
    output: statusSchema
  }),
  'preference_sync.self_hosted.connect': defineRoute({
    input: z.strictObject({ enrollment: selfHostedSyncEnrollmentSchema, confirmed: z.literal(true) }),
    output: statusSchema
  }),
  'preference_sync.self_hosted.import_configuration': defineRoute({
    input: z.strictObject({ target: selfHostedSyncTargetSchema, confirmed: z.literal(true) }),
    output: statusSchema
  }),
  'preference_sync.self_hosted.pause': defineRoute({ input: z.void(), output: statusSchema }),
  'preference_sync.self_hosted.resume': defineRoute({ input: z.void(), output: statusSchema })
}
