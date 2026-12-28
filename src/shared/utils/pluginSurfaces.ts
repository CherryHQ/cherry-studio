import * as z from 'zod'

import { GEN_UI_ICON_NAMES, genUiInputSchema } from '@cherrystudio/gen-ui-protocol'

import { pluginResources, pluginSettings } from './pluginManifest'

const field = pluginSettings.shape.schema.element.extend({
  key: z.string().regex(/^(?!__proto__$|constructor$|prototype$|allowCommandReplacement$)[a-zA-Z0-9_.-]{1,128}$/),
  descriptionKey: z.string().min(1).max(256).optional(),
  placeholderKey: z.string().min(1).max(256).optional(),
  sectionKey: z.string().min(1).max(256).optional(),
  inputKind: z.enum(['text', 'code', 'path', 'directory']).optional()
})
const id = z.string().regex(/^[a-zA-Z][\w-]{0,95}$/)
const label = z.string().trim().min(1).max(256)
const actionRef = z.string().min(1).max(256)
const contribution = z.strictObject({ id, label, icon: z.enum(GEN_UI_ICON_NAMES).optional() })
export const surfaceDeclaration = z
  .strictObject({
    routes: z
      .array(contribution.extend({ launchpad: z.boolean().optional() }))
      .min(1)
      .max(16),
    i18n: pluginResources.optional(),
    settings: pluginSettings
      .extend({
        schema: z
          .array(field)
          .max(64)
          .refine((fields) => new Set(fields.map((f) => f.key)).size === fields.length)
      })
      .optional(),
    badge: contribution.optional(),
    summary: contribution.optional(),
    workspace: contribution.extend({ search: label, empty: label, more: label }).optional(),
    header: contribution.extend({ route: id.optional() }).optional()
  })
  .refine(({ routes, header }) => {
    const ids = new Set(routes.map((route) => route.id))
    return ids.size === routes.length && (!header?.route || ids.has(header.route))
  }, 'Ambiguous or missing route')

export const surfaceScope = z.strictObject({
  sessionId: z.string().min(1).max(256),
  workspaceId: z.string().min(1).max(256).nullable(),
  environmentId: z.string().min(1).max(256).nullable(),
  workspacePath: z.string().min(1).max(4096).nullable(),
  locale: z.string().min(1).max(64)
})

// Locale changes the reading, not which review is selected in this window.
export function surfaceSelectionKey(scope: z.infer<typeof surfaceScope>, windowId?: string): string {
  return JSON.stringify([windowId, scope.sessionId, scope.workspaceId, scope.workspacePath, scope.environmentId])
}

export const surfaceOwner = z.strictObject({
  pluginId: z.string().min(1).max(128),
  generation: z.int().nonnegative(),
  instance: z.uuid()
})

export const surfaceReading = z.strictObject({
  revision: z.int().positive(),
  badge: z.strictObject({ label, tone: z.enum(['success', 'warning', 'error', 'neutral']) }).optional(),
  header: genUiInputSchema.optional(),
  summary: genUiInputSchema.optional(),
  summaryCount: z.int().nonnegative().optional(),
  refs: z.array(actionRef).max(1024)
})

export const publishedSurfaces = z.strictObject({
  kind: z.literal('surfaces'),
  pluginId: z.string(),
  generation: z.int().positive(),
  declaration: surfaceDeclaration
})

export const surfaceSnapshot = surfaceReading.omit({ revision: true, refs: true }).extend({
  actions: z
    .array(
      z.strictObject({
        ref: actionRef,
        route: id,
        target: z.record(id, z.union([z.string().max(4096), z.number()]))
      })
    )
    .max(1024)
})

export const pageRoute = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('selection'), token: z.uuid(), scope: surfaceScope }),
  z.strictObject({ kind: z.literal('header'), scope: surfaceScope }),
  z.strictObject({ kind: z.literal('launchpad'), route: id, locale: surfaceScope.shape.locale })
])
export type WorkspaceLabels = NonNullable<z.infer<typeof surfaceDeclaration>['workspace']>
export type PageRoute = z.infer<typeof pageRoute>
/** UTF-16 code units, including any source attribution shown for approval. */
export const pageActionPreviewLimit = 8192
export const pluginPagePartition = 'plugin-page:'

export const workspaceChoice = z.strictObject({
  token: z.uuid(),
  label,
  name: label,
  path: z.string().min(1).max(4096),
  description: z.string().max(1024).optional()
})
const progressLine = z.string().transform((line) => line.slice(0, 4096))
export const workspaceProgress = z.strictObject({
  statusLine: progressLine.optional(),
  percent: z.number().min(0).max(100).optional(),
  logLines: z.array(progressLine).max(256).optional()
})
