import * as z from 'zod'

import { workerSlots, type WorkerSlot } from '@cherrystudio/agent-plugin-format/workerSlots'
import {
  collectGenUiIssues,
  type GenUiFieldNode,
  type GenUiInput,
  type genUiIconSymbol,
  readGenUi
} from '@cherrystudio/gen-ui-protocol'
import type {
  SurfaceAction,
  SurfaceCommand,
  SurfaceHostAction,
  SurfaceIcon,
  SurfacePageTab,
  SurfaceSlot,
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
type HostSurfaceSnapshot = Omit<
  SurfaceSnapshot<HostSurfaceAction | SurfaceHostAction | SurfaceCommand>,
  'badge' | 'summaryRow'
> & {
  badge?: Omit<NonNullable<SurfaceSnapshot['badge']>, 'icon'> & { icon?: HostSurfaceIcon }
  summaryRow?: Omit<NonNullable<SurfaceSnapshot['summaryRow']>, 'icon'> & { icon?: HostSurfaceIcon }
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
  | { slot: SurfaceSlot; kind: 'page'; action: SurfaceAction }
  | ({ slot: WorkerSlot } & (SurfaceHostAction | (SurfaceCommand & { inputs: GenUiFieldNode[] })))

export function bindingKey(slot: SurfaceSlot, ref: string) {
  return slot + '\0' + ref
}

/** Validate the whole snapshot before publishing any controls. Executable bindings never enter the reading. */
export function bindSurface(declaration: PublishedDeclaration, source: unknown, demand: readonly SurfaceSlot[]) {
  const snapshot = surfaceSnapshot.parse(source)
  const { header, summary, summaryCount, summaryInline, summaryRow, badge, actions } = snapshot
  if (
    (header && (!declaration.header || declaration.header.route)) ||
    ((summary || summaryRow) && !declaration.summary) ||
    (summary && summaryRow) ||
    ((summaryCount !== undefined || summaryInline) && !summary) ||
    (summaryInline && summaryCount !== undefined) ||
    (badge && !declaration.badge)
  )
    throw new Error('Undeclared contribution')

  const buttons = new Map<string, Set<SurfaceSlot>>()
  const registerButton = (ref: string, slot: SurfaceSlot) => {
    const slots = buttons.get(ref) ?? new Set<SurfaceSlot>()
    if (slots.has(slot)) throw new Error('Duplicate surface action')
    slots.add(slot)
    buttons.set(ref, slots)
  }
  if (badge?.actionRef) registerButton(badge.actionRef, 'badge')
  const documents = new Map<WorkerSlot, NonNullable<ReturnType<typeof readGenUi>>>()
  for (const slot of workerSlots) {
    const document = snapshot[slot]
    if (!document && snapshot.viewProps?.[slot]) throw new Error('Worker requires a fallback')
    if (!document) continue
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
  if (summaryRow) {
    if (summaryRow.actionRef) {
      registerButton(summaryRow.actionRef, 'summary')
      rowRefs.add(summaryRow.actionRef)
    }
    for (const item of summaryRow.menu?.items ?? []) {
      registerButton(item.actionRef, 'summary')
      rowRefs.add(item.actionRef)
    }
  }
  if (summaryInline?.hint && !buttons.get(summaryInline.hint.actionRef)?.has('summary'))
    throw new Error('Unknown summary hint action')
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
      pageActions.push(action)
      for (const slot of slots) {
        if (demand.includes(slot)) {
          bound.set(bindingKey(slot, ref), { kind: 'page', slot, action })
          bindings.push({ kind: 'page', slot, ref })
        }
      }
      continue
    }
    if (slots.has('badge')) throw new Error('A badge can only open a page')
    if (slots.size > 1) throw new Error('Duplicate surface action')
    const [slot] = slots as Set<WorkerSlot>
    if (action.kind === 'host') {
      if (action.request.sourceId !== declaration.versionControl?.diff?.id) throw new Error('Unknown diff source')
      if (action.request.type === 'openCommitDialog' && slot !== 'summary') throw new Error('Expected summary')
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
    if (rowRefs.has(ref) && slots.size === 1 && slots.has('summary')) continue
    throw new Error('Missing surface action')
  }
  return {
    bound,
    pageActions,
    viewProps: snapshot.viewProps,
    reading: {
      bindings,
      ...(demand.includes('badge') && badge && { badge }),
      ...(demand.includes('summary') && summary && { summary, summaryCount, summaryInline }),
      ...(demand.includes('summary') && summaryRow && { summaryRow }),
      ...(demand.includes('header') && header && { header })
    }
  }
}
