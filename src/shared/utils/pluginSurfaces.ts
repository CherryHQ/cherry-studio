import * as z from 'zod'

import { collectGenUiIssues, GEN_UI_ICON_NAMES, genUiInputSchema } from '@cherrystudio/gen-ui-protocol'

import { officialPackageDigestSchema } from './officialPluginModule'
import { pluginResources, pluginSettings } from './pluginManifest'
import { SerializableSchema } from './serializable'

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
const order = z.int().optional()
const assetName = z
  .string()
  .max(240)
  .regex(/^[\w-]+\.svg$/)
const location = {
  id,
  order,
  icon: z.enum(GEN_UI_ICON_NAMES).optional(),
  artwork: assetName.optional()
}
const contribution = z.strictObject({ ...location, labelKey: label, defaultVisible: z.boolean().optional() })
const control = z.strictObject({ id, order })
const labeledControl = control.extend({ labelKey: label })
const versionControl = z
  .strictObject({
    version: z.literal(1),
    branch: control.optional(),
    header: labeledControl.optional(),
    summary: labeledControl.optional(),
    clone: labeledControl.extend({ descriptionKey: label.optional() }).optional(),
    projectSettings: control.optional(),
    options: control.extend({ provisionerId: id }).optional(),
    badge: labeledControl.extend({ provisionerId: id, defaultVisible: z.boolean().optional() }).optional(),
    diff: control.extend({ id: z.string().regex(/^[a-zA-Z][\w.-]{0,95}$/) }).optional(),
    statusTitleKey: label.optional()
  })
  .refine(({ version: _version, ...controls }) => Object.values(controls).some(Boolean), 'No version controls')
const workspaceLabels = { search: label, empty: label, more: label }
const shared = {
  i18n: pluginResources.optional(),
  settings: pluginSettings
    .extend({
      descriptionKey: label.optional(),
      schema: z
        .array(field)
        .max(64)
        .refine((fields) => new Set(fields.map((f) => f.key)).size === fields.length)
    })
    .optional()
}
const slots = z
  .strictObject({
    ...shared,
    versionControl: versionControl.optional(),
    setup: z.strictObject({ titleKey: label, recheckKey: label }).optional(),
    routes: z.array(z.strictObject({ id })).max(16).default([]),
    launchpad: z
      .array(z.strictObject({ ...location, route: id, titleKey: label }))
      .max(16)
      .default([]),
    panel: z
      .strictObject({
        ...location,
        titleKey: label,
        requiresWorkspace: z.boolean().optional(),
        overview: z.strictObject({ order, defaultVisible: z.boolean().optional() }).optional()
      })
      .optional(),
    badge: contribution.optional(),
    summary: contribution.optional(),
    workspace: z
      .strictObject({ ...location, labelKey: label, descriptionKey: label.optional(), ...workspaceLabels })
      .optional(),
    header: contribution.extend({ route: id.optional() }).optional()
  })
  .refine(
    ({ versionControl: vcs, badge, header, summary, workspace, settings, setup }) =>
      !vcs ||
      (!(vcs.header && header) &&
        !(vcs.summary && summary) &&
        !(vcs.badge && badge) &&
        !(vcs.clone && workspace) &&
        (!vcs.statusTitleKey || (settings && !setup))),
    'Conflicting controls or missing settings'
  )
  .refine(({ routes, header, panel, summary, launchpad }) => {
    const ids = new Set(routes.map((route) => route.id))
    return (
      ids.size === routes.length &&
      new Set(launchpad.map((entry) => entry.id)).size === launchpad.length &&
      launchpad.every((entry) => ids.has(entry.route)) &&
      (!header?.route || (panel && ids.has(header.route))) &&
      (!panel || (routes.length > 0 && !!(summary || header)))
    )
  }, 'Ambiguous or missing route')

// The original ABI coupled a page to every summary/header and used route ids for launchers.
const legacy = z.strictObject({ id, label, icon: z.enum(GEN_UI_ICON_NAMES).optional() })
const legacySlots = z
  .strictObject({
    ...shared,
    routes: z
      .array(legacy.extend({ launchpad: z.boolean().optional() }))
      .min(1)
      .max(16),
    badge: legacy.optional(),
    summary: legacy.optional(),
    workspace: legacy.extend(workspaceLabels).optional(),
    header: legacy.extend({ route: id.optional() }).optional()
  })
  .transform(({ routes, badge, summary, header, workspace, ...group }): z.input<typeof slots> => {
    const panel = summary ?? header
    function named<T extends { label: string }>({ label, ...rest }: T) {
      return { ...rest, labelKey: label }
    }
    return {
      ...group,
      routes: routes.map(({ id }) => ({ id })),
      launchpad: routes
        .filter((r) => r.launchpad)
        .map(({ id, label, icon }) => ({ id, route: id, titleKey: label, icon })),
      badge: badge && named(badge),
      summary: summary && named(summary),
      workspace: workspace && named(workspace),
      header: header && named(header),
      panel: panel && { id: 'page', titleKey: panel.label, icon: panel.icon }
    }
  })
export const surfaceDeclaration = z.union([slots, legacySlots.pipe(slots)])
export type PublishedDeclaration = z.infer<typeof surfaceDeclaration>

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

// React consumes key and ref before the component can read its props. A reading must never replace the root.
const displayProps = SerializableSchema.refine(
  (value) =>
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !('key' in value || 'ref' in value || 'children' in value) &&
    JSON.stringify(value).length <= 65536
).pipe(z.record(z.string(), z.json()))

// Read-only slots retain the text projection even if the optional layout is unsupported.
function statusContent(compact: boolean) {
  return genUiInputSchema
    .refine((doc) => {
      const { elements } = doc
      if (
        elements.length > (compact ? 6 : 12) ||
        !elements.some((node) => node.type === 'Text' || node.type === 'Badge')
      )
        return false
      if (
        compact &&
        elements.length > 1 &&
        (elements[0].type !== 'Stack' || elements[0].children?.length !== elements.length - 1)
      )
        return false
      return (
        elements.every((node) => {
          switch (node.type) {
            case 'Stack':
              return !compact || (node.props.direction === 'horizontal' && !node.props.wrap)
            case 'Text':
              return node.props.text.length <= (compact ? 48 : 512)
            case 'Badge':
              return node.props.label.length <= 48
            case 'Icon':
              return !compact || node.props.size !== 'lg'
            default:
              return false
          }
        }) && !collectGenUiIssues(doc, { localImages: false }).length
      )
    })
    .optional()
    .catch(undefined)
}
export const surfaceStatus = z.strictObject({ label, ready: z.boolean(), content: statusContent(false) })

export const surfaceReading = z.strictObject({
  revision: z.int().positive(),
  viewProps: z.strictObject({ summary: displayProps.optional(), header: displayProps.optional() }).optional(),
  badge: z
    .strictObject({ label, content: statusContent(true), tone: z.enum(['success', 'warning', 'error', 'neutral']) })
    .optional(),
  header: genUiInputSchema.optional(),
  summary: genUiInputSchema.optional(),
  summaryCount: z.int().nonnegative().optional(),
  refs: z.array(actionRef).max(1024)
})

const workerEntry = z.strictObject({
  id,
  source: z
    .string()
    .min(1)
    .max(512 * 1024)
})
const surfaceWorkers = z.strictObject({
  protocol: z.literal(1),
  digest: officialPackageDigestSchema,
  summary: workerEntry.optional(),
  header: workerEntry.optional()
})
export type SurfaceWorkers = z.infer<typeof surfaceWorkers>

export function matchesWorkerSlots(declaration: PublishedDeclaration, workers: SurfaceWorkers) {
  return (
    (!workers.summary || workers.summary.id === declaration.summary?.id) &&
    (!workers.header || (!declaration.header?.route && workers.header.id === declaration.header?.id))
  )
}

export const publishedSurfaces = z
  .strictObject({
    kind: z.literal('surfaces'),
    pluginId: z.string(),
    generation: z.int().positive(),
    declaration: surfaceDeclaration,
    artwork: z
      .record(
        assetName,
        z
          .string()
          .max(350000)
          .regex(/^data:image\/svg\+xml;base64,[a-zA-Z0-9+/]+={0,2}$/)
      )
      .optional(),
    workers: surfaceWorkers.optional()
  })
  .refine(
    ({ declaration, workers }) => !workers || matchesWorkerSlots(declaration, workers),
    'Wrong Worker contribution'
  )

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
export type WorkspaceLabels = NonNullable<PublishedDeclaration['workspace']>
export type PageRoute = z.infer<typeof pageRoute>
/** UTF-16 code units, including any source attribution shown for approval. */
export const pageActionPreviewLimit = 8192
export const pluginPagePartition = 'plugin-page:'

export const workspaceChoice = z.strictObject({
  token: z.uuid(),
  label,
  name: label,
  path: z.string().min(1).max(4096),
  description: z.string().max(1024).optional(),
  avatarUrl: z
    .string()
    .max(2048)
    .refine((value) => {
      const url = URL.parse(value)
      return url?.protocol === 'https:' && !url.username && !url.password
    })
    .optional()
    .catch(undefined),
  suggestAvatarAsIcon: z.boolean().optional(),
  badgeKey: label.optional()
})
const progressLine = z.string().transform((line) => line.slice(0, 4096))
export const workspaceProgress = z.strictObject({
  statusLine: progressLine.optional(),
  percent: z.number().min(0).max(100).optional(),
  logLines: z.array(progressLine).max(256).optional()
})
