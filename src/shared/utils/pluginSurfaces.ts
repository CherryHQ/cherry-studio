import * as z from 'zod'

import { mapWorkerSlots, workerProtocol, workerSlots } from '@cherrystudio/agent-plugin-format/workerSlots'
import { collectGenUiIssues, genUiIconSymbol, genUiInputSchema } from '@cherrystudio/gen-ui-protocol'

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
  icon: genUiIconSymbol.optional(),
  artwork: assetName.optional()
}
const contribution = z.strictObject({ ...location, labelKey: label, defaultVisible: z.boolean().optional() })
const control = z.strictObject({ id, order })
const labeledControl = z.strictObject({ ...location, labelKey: label })
const controlEvent = z.string().regex(/^[a-zA-Z][\w.-]{0,127}$/)
const versionControl = z
  .strictObject({
    version: z.literal(1),
    changeEvent: controlEvent.optional(),
    branch: control.optional(),
    header: labeledControl.optional(),
    summary: labeledControl.optional(),
    clone: labeledControl
      .extend({ descriptionKey: label.optional(), progressEvent: controlEvent.optional() })
      .optional(),
    projectSettings: control.optional(),
    options: control.extend({ provisionerId: id }).optional(),
    diff: control
      .extend({ id: z.string().regex(/^[a-zA-Z][\w.-]{0,95}$/), events: z.array(controlEvent).max(8).optional() })
      .optional(),
    statusTitleKey: label.optional()
  })
  .refine(
    ({ version: _version, changeEvent: _event, ...controls }) => Object.values(controls).some(Boolean),
    'No version controls'
  )
export const surfaceDeclaration = z
  .strictObject({
    i18n: pluginResources.optional(),
    settings: pluginSettings
      .extend({
        descriptionKey: label.optional(),
        schema: z
          .array(field)
          .max(64)
          .refine((fields) => new Set(fields.map((f) => f.key)).size === fields.length)
      })
      .optional(),
    versionControl: versionControl.optional(),
    setup: z.strictObject({ titleKey: label, recheckKey: label }).optional(),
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
      .strictObject({
        ...location,
        labelKey: label,
        descriptionKey: label.optional(),
        search: label,
        empty: label,
        more: label
      })
      .optional(),
    header: contribution.extend({ route: id.optional() }).optional()
  })
  .refine(
    ({ versionControl: vcs, header, summary, workspace, settings, setup }) =>
      !vcs ||
      (!(vcs.header && header) &&
        !(vcs.summary && summary) &&
        !(vcs.clone && workspace) &&
        (!vcs.statusTitleKey || (settings && !setup))),
    'Conflicting controls or missing settings'
  )
  .refine(
    ({ header, panel, summary, launchpad }) =>
      new Set(launchpad.map((entry) => entry.id)).size === launchpad.length &&
      (!header?.route || !!panel) &&
      (!panel || !!(summary || header)),
    'Duplicate launcher or missing panel contribution'
  )

export type PublishedDeclaration = z.infer<typeof surfaceDeclaration>

export const surfaceScope = z.strictObject({
  sessionId: z.string().min(1).max(256),
  workspaceId: z.string().min(1).max(256).nullable(),
  environmentId: z.string().min(1).max(256).nullable(),
  environment: z.strictObject({ provisionerId: id, label: z.string().max(4096) }).optional(),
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
              return (
                !compact ||
                (node.props.direction === 'horizontal' &&
                  !node.props.wrap &&
                  Object.keys(node.props).every((key) =>
                    ['direction', 'wrap', 'align', 'justify', 'gap'].includes(key)
                  ))
              )
            case 'Text':
              return (
                node.props.text.length <= (compact ? 48 : 512) &&
                (!compact ||
                  ((node.props.lineClamp ?? 1) === 1 &&
                    node.props.basis === undefined &&
                    node.props.grow === undefined &&
                    node.props.shrink === undefined &&
                    node.props.alignSelf === undefined))
              )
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
  viewProps: z.strictObject(mapWorkerSlots(() => displayProps.optional())).optional(),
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
  protocol: z.literal(workerProtocol),
  digest: officialPackageDigestSchema,
  ...mapWorkerSlots(() => workerEntry.optional())
})
export type SurfaceWorkers = z.infer<typeof surfaceWorkers>

export function matchesWorkerSlots(declaration: PublishedDeclaration, workers: SurfaceWorkers) {
  if (workers.header && declaration.header?.route) return false
  return workerSlots.every((slot) => !workers[slot] || workers[slot].id === declaration[slot]?.id)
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
