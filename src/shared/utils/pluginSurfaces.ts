import * as z from 'zod'

import { mapWorkerSlots, workerProtocol, workerSlots } from '@cherrystudio/agent-plugin-format/workerSlots'
import { collectGenUiIssues, type GenUiInput, genUiIconSymbol, genUiInputSchema } from '@cherrystudio/gen-ui-protocol'
import type * as SurfaceProtocol from '@cherrystudio/protocol/plugin/surfaces'

import { officialPackageDigestSchema } from './officialPluginModule'
import { pluginResources, pluginSettings } from './pluginManifest'
import { SerializableSchema } from './serializable'

const id = z.string().regex(/^[a-zA-Z][\w-]{0,95}$/)
const label = z.string().trim().min(1).max(256)
const settingsEntry = {
  descriptionKey: z.string().min(1).max(256).optional(),
  descriptionStyle: z.enum(['text', 'tooltip']).optional(),
  sectionKey: z.string().min(1).max(256).optional(),
  topic: id.optional()
}
const slider = z
  .strictObject({ kind: z.literal('slider'), min: z.number(), max: z.number(), step: z.number().positive().optional() })
  // Decimal fractions are not exact: 0.1 + 0.2 is more than 0.3.
  .refine(({ min, max, step = 1 }) => (max - min) / step >= 1 - 1e-9)
const field = pluginSettings.shape.schema.element
  .extend({
    ...settingsEntry,
    key: z.string().regex(/^(?!__proto__$|constructor$|prototype$|allowCommandReplacement$)[a-zA-Z0-9_.-]{1,128}$/),
    placeholderKey: z.string().min(1).max(256).optional(),
    inputKind: z.enum(['text', 'code', 'path', 'directory']).optional(),
    control: z.union([slider, z.strictObject({ kind: z.literal('segmented') })]).optional()
  })
  .refine(({ type, control, defaultValue, options }) => {
    if (control?.kind === 'segmented') {
      const values = options?.map(({ value }) => value) ?? []
      return (
        type === 'select' && new Set(values).size === values.length && values.some((value) => value === defaultValue)
      )
    }
    if (control?.kind !== 'slider') return true
    return (
      type === 'number' &&
      typeof defaultValue === 'number' &&
      defaultValue >= control.min &&
      defaultValue <= control.max
    )
  }, 'Unsuitable control')
/** Cherry holds the value behind these rows, so they have no key. */
const hostEntry = z.strictObject({
  ...settingsEntry,
  labelKey: label,
  control: z.strictObject({ kind: z.literal('settings-link'), page: z.enum(['local-models', 'providers']) })
})
const surfaceIcon = z.strictObject({
  symbol: genUiIconSymbol,
  tone: z.enum(['muted', 'success', 'warning', 'error', 'done'])
})
export const surfacePageTab = z.strictObject({
  label: z.string().trim().min(1).max(128),
  icon: surfaceIcon.optional()
})
export type SurfacePageTab = z.infer<typeof surfacePageTab>
/** The host's own page beside a plugin's topics. */
export const permissionsTopic = 'permissions'
const settingsTopics = z
  .array(
    z.strictObject({ id: id.refine((value) => value !== permissionsTopic), titleKey: label, icon: genUiIconSymbol })
  )
  .min(1)
  .max(16)
  .refine((entries) => new Set(entries.map((topic) => topic.id)).size === entries.length)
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
const sourceId = z.string().regex(/^[a-zA-Z][\w.-]{0,95}$/)
const versionControl = z
  .strictObject({
    version: z.literal(1),
    changeEvent: controlEvent.optional(),
    branch: control.optional(),
    clone: labeledControl
      .extend({ descriptionKey: label.optional(), progressEvent: controlEvent.optional() })
      .optional(),
    projectSettings: control.optional(),
    options: control.extend({ provisionerId: id }).optional(),
    diff: control.extend({ id: sourceId, events: z.array(controlEvent).max(8).optional() }).optional(),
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
        topics: settingsTopics.optional(),
        schema: z
          .array(z.union([field, hostEntry]))
          .max(64)
          .refine((entries) => {
            const keys = entries.flatMap((entry) => ('key' in entry ? [entry.key] : []))
            return new Set(keys).size === keys.length
          })
      })
      .refine(
        ({ topics, schema }) => schema.every(({ topic }) => !topic || topics?.some((entry) => entry.id === topic)),
        'Undeclared topic'
      )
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
    ({ versionControl: vcs, workspace, settings, setup }) =>
      !vcs || (!(vcs.clone && workspace) && (!vcs.statusTitleKey || (settings && !setup))),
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
function statusContent(compact: boolean, limit = compact ? 6 : 12) {
  return genUiInputSchema.refine((doc) => {
    const { elements } = doc
    if (elements.length > limit || !elements.some((node) => node.type === 'Text' || node.type === 'Badge')) return false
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
                Object.keys(node.props).every((key) => ['direction', 'wrap', 'align', 'justify', 'gap'].includes(key)))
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
}
export const surfaceStatus = z.strictObject({
  label,
  ready: z.boolean(),
  content: statusContent(false).optional().catch(undefined)
})

const workerSlot = z.enum(workerSlots)
const surfaceSlot = z.enum(['badge', ...workerSlots])
export const surfaceDemand = z
  .array(surfaceSlot)
  .min(1)
  .max(3)
  .refine((items) => new Set(items).size === items.length)
const formId = z.string().min(1).max(256)
const fieldName = z
  .string()
  .min(1)
  .max(256)
  .refine((key) => !['__proto__', 'constructor', 'prototype'].includes(key))
const entry = z.string().max(16384)
export const surfaceValues = z
  .record(fieldName, z.union([entry, z.array(entry).max(1024)]))
  .refine((values) => Object.keys(values).length <= 1024 && JSON.stringify(values).length <= 256 * 1024)
const command = z.strictObject({
  kind: z.literal('command'),
  ref: actionRef,
  form: formId,
  fields: z
    .array(fieldName)
    .max(1024)
    .refine((fields) => new Set(fields).size === fields.length),
  disabled: z.boolean().optional()
})
const host = z.strictObject({ kind: z.literal('host'), ref: actionRef })
const hostRequest = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('openCommitDialog'),
    sourceId,
    actionId: id,
    target: z.string().min(1).max(4096).nullable(),
    revision: z.string().min(1).max(128),
    count: z.int().positive(),
    labelKey: label,
    titleKey: label
  }),
  z.strictObject({
    type: z.literal('openDiffReview'),
    sourceId,
    scopeId: z.string().min(1).max(256),
    filePath: z
      .string()
      .min(1)
      .max(4096)
      .refine((path) => !path.includes('\0'))
      .optional()
  })
])
export const badgeSummaryActionRef = 'summary'
const binding = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('page'), ref: actionRef, slot: surfaceSlot }),
  z.strictObject({ kind: z.literal('summary'), ref: actionRef, slot: z.literal('badge') }),
  host.extend({ slot: workerSlot }),
  command.extend({ slot: workerSlot })
])
export type SurfaceBindingInfo = z.infer<typeof binding>
export const surfaceInvocation = z.strictObject({
  slot: surfaceSlot,
  revision: z.int().positive(),
  ref: actionRef,
  form: z.strictObject({ id: formId, values: surfaceValues }).optional()
})
export type SurfaceInvocation = z.infer<typeof surfaceInvocation>
const feedback = z.string().min(1).max(2048)
export const commandResult = z.discriminatedUnion('status', [
  z.strictObject({ status: z.enum(['success', 'failure', 'unknown']), message: feedback }),
  z.strictObject({ status: z.literal('partial'), revision: z.string().min(1).max(256), message: feedback })
])
export type SurfaceCommandResult = z.infer<typeof commandResult>
export const surfaceResult = z.union([
  z.strictObject({ kind: z.literal('page'), token: z.uuid(), tab: surfacePageTab.optional() }),
  z.strictObject({ kind: z.literal('summary') }),
  z.strictObject({ kind: z.literal('host'), request: hostRequest }),
  z.strictObject({ kind: z.literal('command'), result: commandResult })
])
export type SurfaceResult = z.infer<typeof surfaceResult>

export const settingsTopicValues = z.record(
  id,
  z.strictObject({ label: label.optional(), attention: label.optional() })
)

export const surfaceReading = z.strictObject({
  revision: z.int().positive(),
  viewProps: z.strictObject(mapWorkerSlots(() => displayProps.optional())).optional(),
  badge: z
    .strictObject({
      label,
      icon: surfaceIcon.optional(),
      content: statusContent(true).optional().catch(undefined),
      actionRef: actionRef.optional(),
      opensSummary: z.boolean().optional(),
      tone: z.enum(['success', 'warning', 'error', 'neutral'])
    })
    .optional(),
  header: genUiInputSchema.optional(),
  summary: genUiInputSchema.optional(),
  summaryCount: z.int().nonnegative().optional(),
  summaryInline: z
    .strictObject({
      hint: z
        .strictObject({ actionRef, content: statusContent(false, 24) })
        .optional()
        .catch(undefined)
    })
    .optional(),
  bindings: z.array(binding).max(1024),
  selectedTab: z.strictObject({ token: z.uuid(), tab: surfacePageTab.nullable() }).optional()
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

export const surfacePageAction = z.strictObject({
  ref: actionRef,
  route: id,
  target: z.record(id, z.union([z.string().max(4096), z.number()])),
  tab: surfacePageTab.optional()
})
export const surfaceHostAction = host.extend({ request: hostRequest })
export const surfaceCommand = command.extend({ permission: controlEvent.optional() })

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

// Compile-time bidirectional contract checks against @cherrystudio/protocol/plugin/surfaces.
// Any field added, removed, or changed on either side fails typecheck (including optional fields).
type JsonValue = z.infer<ReturnType<typeof z.json>>
type HostIconSymbol = z.infer<typeof genUiIconSymbol>
type DeepMutable<T> = T extends GenUiInput | ((...args: never[]) => unknown)
  ? T
  : T extends readonly (infer U)[]
    ? DeepMutable<U>[]
    : T extends object
      ? { -readonly [K in keyof T]: DeepMutable<T[K]> }
      : T
type IsExact<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type AssertTrue<T extends true> = T
type AssertAssignable<Actual, Expected> = Actual extends Expected ? true : false

type WithHostIcon<T> = Omit<T, 'icon'> & { icon?: HostIconSymbol }
type WithJsonDefault<T> = T extends { defaultValue: unknown }
  ? Omit<T, 'defaultValue'> & { defaultValue: JsonValue }
  : T
type HostSurfaceIcon = Omit<SurfaceProtocol.SurfaceIcon, 'symbol'> & { symbol: HostIconSymbol }
type HostSurfacePageTab = Omit<SurfaceProtocol.SurfacePageTab, 'icon'> & { icon?: HostSurfaceIcon }
type HostSurfaceAction = Omit<SurfaceProtocol.SurfaceAction, 'tab'> & { tab?: HostSurfacePageTab }
type HostSurfaceSnapshotData = Omit<SurfaceProtocol.SurfaceSnapshotData<GenUiInput>, 'badge'> & {
  badge?: Omit<NonNullable<SurfaceProtocol.SurfaceSnapshotData<GenUiInput>['badge']>, 'icon'> & {
    icon?: HostSurfaceIcon
  }
}
type HostSurfaceDeclarationInput = DeepMutable<
  Omit<
    SurfaceProtocol.SurfaceDeclaration,
    'versionControl' | 'launchpad' | 'panel' | 'settings' | 'badge' | 'summary' | 'workspace' | 'header'
  > & {
    versionControl?: Omit<NonNullable<SurfaceProtocol.SurfaceDeclaration['versionControl']>, 'clone'> & {
      clone?: WithHostIcon<NonNullable<NonNullable<SurfaceProtocol.SurfaceDeclaration['versionControl']>['clone']>>
    }
    launchpad?: readonly WithHostIcon<NonNullable<SurfaceProtocol.SurfaceDeclaration['launchpad']>[number]>[]
    panel?: WithHostIcon<NonNullable<SurfaceProtocol.SurfaceDeclaration['panel']>>
    settings?: Omit<NonNullable<SurfaceProtocol.SurfaceDeclaration['settings']>, 'topics' | 'schema'> & {
      topics?: readonly (Omit<SurfaceProtocol.SettingsTopic, 'icon'> & { icon: HostIconSymbol })[]
      schema: readonly WithJsonDefault<NonNullable<SurfaceProtocol.SurfaceDeclaration['settings']>['schema'][number]>[]
    }
    badge?: WithHostIcon<NonNullable<SurfaceProtocol.SurfaceDeclaration['badge']>>
    summary?: WithHostIcon<NonNullable<SurfaceProtocol.SurfaceDeclaration['summary']>>
    workspace?: WithHostIcon<NonNullable<SurfaceProtocol.SurfaceDeclaration['workspace']>>
    header?: WithHostIcon<NonNullable<SurfaceProtocol.SurfaceDeclaration['header']>>
  }
>

export type SurfaceContractChecks = [
  AssertTrue<IsExact<DeepMutable<z.input<typeof surfaceDeclaration>>, HostSurfaceDeclarationInput>>,
  AssertTrue<AssertAssignable<z.output<typeof surfaceDeclaration>, SurfaceProtocol.SurfaceDeclaration>>,
  AssertTrue<IsExact<DeepMutable<z.input<typeof surfaceIcon>>, DeepMutable<HostSurfaceIcon>>>,
  AssertTrue<AssertAssignable<z.output<typeof surfaceIcon>, SurfaceProtocol.SurfaceIcon>>,
  AssertTrue<IsExact<DeepMutable<z.input<typeof surfacePageTab>>, DeepMutable<HostSurfacePageTab>>>,
  AssertTrue<AssertAssignable<z.output<typeof surfacePageTab>, SurfaceProtocol.SurfacePageTab>>,
  AssertTrue<IsExact<DeepMutable<z.input<typeof surfaceScope>>, DeepMutable<SurfaceProtocol.SurfaceScope>>>,
  AssertTrue<IsExact<DeepMutable<z.output<typeof surfaceScope>>, DeepMutable<SurfaceProtocol.SurfaceScope>>>,
  AssertTrue<
    IsExact<DeepMutable<z.output<typeof surfaceStatus>>, DeepMutable<SurfaceProtocol.SurfaceStatusData<GenUiInput>>>
  >,
  AssertTrue<IsExact<z.output<typeof surfaceDemand>[number], SurfaceProtocol.SurfaceSlot>>,
  AssertTrue<IsExact<DeepMutable<z.output<typeof surfaceValues>>, DeepMutable<SurfaceProtocol.SurfaceValues>>>,
  AssertTrue<IsExact<DeepMutable<z.output<typeof commandResult>>, DeepMutable<SurfaceProtocol.SurfaceCommandResult>>>,
  AssertTrue<IsExact<DeepMutable<z.input<typeof surfacePageAction>>, DeepMutable<HostSurfaceAction>>>,
  AssertTrue<AssertAssignable<z.output<typeof surfacePageAction>, SurfaceProtocol.SurfaceAction>>,
  AssertTrue<IsExact<DeepMutable<z.input<typeof surfaceHostAction>>, DeepMutable<SurfaceProtocol.SurfaceHostAction>>>,
  AssertTrue<IsExact<DeepMutable<z.output<typeof surfaceHostAction>>, DeepMutable<SurfaceProtocol.SurfaceHostAction>>>,
  AssertTrue<IsExact<DeepMutable<z.input<typeof surfaceCommand>>, DeepMutable<SurfaceProtocol.SurfaceCommandMetadata>>>,
  AssertTrue<
    IsExact<DeepMutable<z.output<typeof surfaceCommand>>, DeepMutable<SurfaceProtocol.SurfaceCommandMetadata>>
  >,
  AssertTrue<
    IsExact<
      DeepMutable<Omit<z.output<typeof surfaceReading>, 'revision' | 'bindings' | 'selectedTab'>>,
      DeepMutable<HostSurfaceSnapshotData>
    >
  >,
  AssertTrue<
    AssertAssignable<
      Omit<z.output<typeof surfaceReading>, 'revision' | 'bindings' | 'selectedTab'>,
      SurfaceProtocol.SurfaceSnapshotData<GenUiInput>
    >
  >,
  AssertTrue<
    IsExact<
      DeepMutable<Omit<z.output<typeof workspaceChoice>, 'token'>>,
      DeepMutable<SurfaceProtocol.SurfaceWorkspaceChoiceData>
    >
  >,
  AssertTrue<IsExact<DeepMutable<z.output<typeof workspaceProgress>>, DeepMutable<SurfaceProtocol.WorkspaceProgress>>>
]
