import * as z from 'zod'

import { workerSlots } from '@cherrystudio/agent-plugin-format/workerSlots'
import {
  collectGenUiIssues,
  type GenUiFieldNode,
  type GenUiInput,
  type genUiIconSymbol,
  readGenUi
} from '@cherrystudio/gen-ui-protocol'
import type {
  SurfaceAction,
  SurfaceChannel,
  SurfaceCommand,
  SurfaceContributionSnapshotData,
  SurfaceHostAction,
  SurfaceIcon,
  SurfacePageTab,
  SurfaceSnapshot
} from '@cherrystudio/plugin-sdk/server'
import {
  type PublishedDeclaration,
  type SurfaceBindingInfo,
  surfaceReading,
  surfaceCommand,
  surfacePageAction,
  surfaceHostAction
} from '@shared/utils/pluginSurfaces'
import { commandFields } from '@shared/utils/surfaceForm'
import { isWorkerAllowedInPlacement } from '@shared/utils/surfacePlacements'

const surfaceSnapshot = surfaceReading.omit({ revision: true, bindings: true, selectedTab: true }).extend({
  actions: z
    .array(
      z.union([
        surfacePageAction,
        surfaceHostAction,
        surfaceCommand.extend({
          prepare: z.custom<SurfaceCommand['prepare']>((value) => typeof value === 'function')
        })
      ])
    )
    .max(1024)
})

type HostIconSymbol = z.infer<typeof genUiIconSymbol>
type HostSurfaceIcon = Omit<SurfaceIcon, 'symbol'> & { symbol: HostIconSymbol }
type HostSurfacePageTab = Omit<SurfacePageTab, 'icon'> & { icon?: HostSurfaceIcon }
type HostSurfaceAction = Omit<SurfaceAction, 'tab'> & { tab?: HostSurfacePageTab }
type HostSurfaceBadge = Omit<NonNullable<SurfaceSnapshot['badge']>, 'icon'> & { icon?: HostSurfaceIcon }
type HostSurfaceRow = Omit<NonNullable<SurfaceSnapshot['summaryRow']>, 'icon'> & { icon?: HostSurfaceIcon }
type HostSurfaceContributionSnapshot = Omit<SurfaceContributionSnapshotData<GenUiInput>, 'badge' | 'row'> & {
  badge?: HostSurfaceBadge
  row?: HostSurfaceRow
}
type HostSurfaceSnapshot = Omit<
  SurfaceSnapshot<HostSurfaceAction | SurfaceHostAction | SurfaceCommand>,
  'badge' | 'summaryRow' | 'contributions'
> & {
  badge?: HostSurfaceBadge
  summaryRow?: HostSurfaceRow
  contributions?: Readonly<Record<string, HostSurfaceContributionSnapshot>>
}
type DeepMutable<T> = T extends GenUiInput | ((...args: never[]) => unknown)
  ? T
  : T extends readonly (infer U)[]
    ? DeepMutable<U>[]
    : T extends object
      ? { -readonly [K in keyof T]: DeepMutable<T[K]> }
      : T
type IsExact<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type AssertTrue<T extends true> = T
export type SurfaceSnapshotContractChecks = [
  AssertTrue<IsExact<DeepMutable<z.output<typeof surfaceSnapshot>>, DeepMutable<HostSurfaceSnapshot>>>,
  AssertTrue<z.output<typeof surfaceSnapshot> extends SurfaceSnapshot ? true : false>
]

export type Binding =
  | { slot: SurfaceChannel; kind: 'page'; action: SurfaceAction }
  | ({ slot: SurfaceChannel } & (SurfaceHostAction | (SurfaceCommand & { inputs: GenUiFieldNode[] })))

export function bindingKey(slot: SurfaceChannel, ref: string) {
  return slot + '\0' + ref
}

/** Validate the whole snapshot before publishing any controls. Executable bindings never enter the reading. */
export function bindSurface(declaration: PublishedDeclaration, source: unknown, demand: readonly SurfaceChannel[]) {
  const snapshot = surfaceSnapshot.parse(source)
  const { header, summary, summaryCount, summaryInline, summaryRow, badge, contributions, actions } = snapshot
  if (
    (header && (!declaration.header || declaration.header.route)) ||
    ((summary || summaryRow) && !declaration.summary) ||
    (summary && summaryRow) ||
    ((summaryCount !== undefined || summaryInline) && !summary) ||
    (summaryInline && summaryCount !== undefined) ||
    (badge && !declaration.badge)
  )
    throw new Error('Undeclared contribution')

  const declaredContributions = new Map((declaration.contributions ?? []).map((entry) => [entry.id, entry]))
  const badgeChannels = new Set<string>(['badge'])
  const settingsChannels = new Set<string>()
  for (const entry of declaration.contributions ?? []) {
    if (entry.placement === 'agent.session.badge') badgeChannels.add(entry.id)
    if (entry.placement === 'settings.section') settingsChannels.add(entry.id)
  }

  const buttons = new Map<string, Set<SurfaceChannel>>()
  const registerButton = (ref: string, slot: SurfaceChannel) => {
    const slots = buttons.get(ref) ?? new Set<SurfaceChannel>()
    if (slots.has(slot)) throw new Error('Duplicate surface action')
    slots.add(slot)
    buttons.set(ref, slots)
  }
  if (badge?.actionRef) registerButton(badge.actionRef, 'badge')
  const documents = new Map<SurfaceChannel, NonNullable<ReturnType<typeof readGenUi>>>()
  const validateDocument = (slot: SurfaceChannel, document: GenUiInput) => {
    if (collectGenUiIssues(document, { localImages: false }).length) throw new Error('Invalid ' + slot)
    const parsed = readGenUi(document)
    if (!parsed) throw new Error('Empty surface')
    documents.set(slot, parsed)
    for (const node of document.elements) {
      if (node.type !== 'Button') continue
      if (!node.props.actionRef) throw new Error('A plugin surface cannot submit a chat message')
      registerButton(node.props.actionRef, slot)
    }
  }
  const rowRefs = new Set<string>()
  for (const slot of workerSlots) {
    const document = snapshot[slot]
    if (!document && snapshot.viewProps?.[slot]) throw new Error('Worker requires a fallback')
    if (!document) continue
    validateDocument(slot, document)
  }
  if (summaryRow) {
    if (summaryRow.actionRef) {
      registerButton(summaryRow.actionRef, 'summary')
      rowRefs.add(bindingKey('summary', summaryRow.actionRef))
    }
    for (const item of summaryRow.menu?.items ?? []) {
      registerButton(item.actionRef, 'summary')
      rowRefs.add(bindingKey('summary', item.actionRef))
    }
  }
  if (summaryInline?.hint && !buttons.get(summaryInline.hint.actionRef)?.has('summary'))
    throw new Error('Unknown summary hint action')

  const contributionViewProps: Record<
    string,
    NonNullable<NonNullable<z.infer<typeof surfaceReading>['contributions']>[string]['viewProps']>
  > = {}
  const boundContributions: NonNullable<z.infer<typeof surfaceReading>['contributions']> = {}
  for (const [contributionId, entry] of Object.entries(contributions ?? {})) {
    const declared = declaredContributions.get(contributionId)
    if (!declared || declared.route) throw new Error('Undeclared contribution')
    const allowWorker = isWorkerAllowedInPlacement(declared.placement)
    if (declared.kind === 'badge') {
      if (entry.content || entry.row || entry.count !== undefined) throw new Error('Undeclared contribution')
      if (entry.badge?.actionRef) registerButton(entry.badge.actionRef, contributionId)
      if (demand.includes(contributionId) && entry.badge) {
        boundContributions[contributionId] = { badge: entry.badge }
      }
      continue
    }
    if (declared.kind === 'row') {
      if (entry.content || entry.badge || entry.count !== undefined || entry.viewProps)
        throw new Error('Undeclared contribution')
      if (entry.row) {
        if (entry.row.actionRef) {
          registerButton(entry.row.actionRef, contributionId)
          rowRefs.add(bindingKey(contributionId, entry.row.actionRef))
        }
        for (const item of entry.row.menu?.items ?? []) {
          registerButton(item.actionRef, contributionId)
          rowRefs.add(bindingKey(contributionId, item.actionRef))
        }
        if (demand.includes(contributionId)) boundContributions[contributionId] = { row: entry.row }
      }
      continue
    }
    if (entry.badge || entry.row) throw new Error('Undeclared contribution')
    if (entry.count !== undefined && (!entry.content || declared.kind !== 'section'))
      throw new Error('Undeclared contribution')
    if (!entry.content && entry.viewProps && allowWorker) throw new Error('Worker requires a fallback')
    if (entry.content) {
      validateDocument(contributionId, entry.content)
      if (allowWorker && entry.viewProps) contributionViewProps[contributionId] = entry.viewProps
      if (demand.includes(contributionId)) {
        boundContributions[contributionId] = {
          content: entry.content,
          ...(entry.count !== undefined && { count: entry.count })
        }
      }
    }
  }

  const bound = new Map<string, Binding>()
  const bindings: SurfaceBindingInfo[] = []
  const pageActions: SurfaceAction[] = []
  const forms = new Map<string, string>()
  for (const action of actions) {
    const { ref } = action
    const slots = buttons.get(ref)
    if (!slots) throw new Error('Invalid surface action')
    buttons.delete(ref)
    if (!('kind' in action)) {
      if (!declaration.panel) throw new Error('Page action requires a panel')
      if ([...slots].some((slot) => settingsChannels.has(slot))) throw new Error('Settings cannot open a session page')
      pageActions.push(action)
      for (const slot of slots) {
        if (demand.includes(slot)) {
          bound.set(bindingKey(slot, ref), { kind: 'page', slot, action })
          bindings.push({ kind: 'page', slot, ref })
        }
      }
      continue
    }
    if ([...slots].some((slot) => badgeChannels.has(slot))) throw new Error('A badge can only open a page')
    if (slots.size > 1) throw new Error('Duplicate surface action')
    const [slot] = slots
    if (action.kind === 'host') {
      if (settingsChannels.has(slot)) throw new Error('Settings cannot run workspace actions')
      if (action.request.sourceId !== declaration.versionControl?.diff?.id) throw new Error('Unknown diff source')
      const overviewSlot = slot === 'summary' || declaredContributions.get(slot)?.placement === 'agent.overview'
      if (action.request.type === 'openCommitDialog' && !overviewSlot) throw new Error('Expected summary')
      if (demand.includes(slot)) {
        bound.set(bindingKey(slot, ref), { ...action, slot })
        bindings.push({ kind: 'host', slot, ref })
      }
    } else {
      const document = documents.get(slot)
      const inputs = document
        ? commandFields(document, action.fields)
        : action.fields.length === 0
          ? []
          : (() => {
              throw new Error('Unknown command field')
            })()
      for (const field of action.fields) {
        const key = JSON.stringify([slot, field])
        if (forms.has(key) && forms.get(key) !== action.form) throw new Error('Ambiguous command field')
        forms.set(key, action.form)
      }
      if (demand.includes(slot)) {
        bound.set(bindingKey(slot, ref), { ...action, slot, inputs })
        const { form, fields, disabled } = action
        bindings.push({ kind: 'command', slot, ref, form, fields, disabled })
      }
    }
  }
  for (const [ref, slots] of buttons) {
    if ([...slots].every((slot) => rowRefs.has(bindingKey(slot, ref)))) continue
    throw new Error('Missing surface action')
  }
  const hasContributions = Object.keys(boundContributions).length > 0
  return {
    bound,
    pageActions,
    viewProps: snapshot.viewProps,
    contributionViewProps,
    reading: {
      bindings,
      ...(demand.includes('badge') && badge && { badge }),
      ...(demand.includes('summary') && summary && { summary, summaryCount, summaryInline }),
      ...(demand.includes('summary') && summaryRow && { summaryRow }),
      ...(demand.includes('header') && header && { header }),
      ...(hasContributions && { contributions: boundContributions })
    }
  }
}
