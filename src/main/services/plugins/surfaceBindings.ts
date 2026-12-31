import * as z from 'zod'

import { workerSlots, type WorkerSlot } from '@cherrystudio/agent-plugin-format/workerSlots'
import { collectGenUiIssues, type GenUiFieldNode, type GenUiInput, readGenUi } from '@cherrystudio/gen-ui-protocol'
import type {
  SurfaceAction,
  SurfaceCommand,
  SurfaceHostAction,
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

const surfaceSnapshot = surfaceReading.omit({ revision: true, bindings: true }).extend({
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

type DeepMutable<T> = T extends GenUiInput | ((...args: never[]) => unknown)
  ? T
  : T extends readonly (infer U)[]
    ? DeepMutable<U>[]
    : T extends object
      ? { -readonly [K in keyof T]: DeepMutable<T[K]> }
      : T
type IsExact<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type AssertTrue<T extends true> = T
export type SurfaceSnapshotContractCheck = AssertTrue<
  IsExact<DeepMutable<z.output<typeof surfaceSnapshot>>, DeepMutable<SurfaceSnapshot>>
>

export type Binding = { slot: WorkerSlot } & (
  | { kind: 'page'; action: SurfaceAction }
  | SurfaceHostAction
  | (SurfaceCommand & { inputs: GenUiFieldNode[] })
)

/** Validate the whole snapshot before publishing any controls. Executable bindings never enter the reading. */
export function bindSurface(declaration: PublishedDeclaration, source: unknown, demand: readonly SurfaceSlot[]) {
  const snapshot = surfaceSnapshot.parse(source)
  const { header, summary, summaryCount, summaryInline, badge, actions } = snapshot
  if (
    (header && (!declaration.header || declaration.header.route)) ||
    (summary && !declaration.summary) ||
    ((summaryCount !== undefined || summaryInline) && !summary) ||
    (summaryInline && summaryCount !== undefined) ||
    (badge && !declaration.badge)
  )
    throw new Error('Undeclared contribution')

  const buttons = new Map<string, WorkerSlot>()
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
      if (buttons.has(node.props.actionRef)) throw new Error('Duplicate surface action')
      buttons.set(node.props.actionRef, slot)
    }
  }
  if (summaryInline?.hint && buttons.get(summaryInline.hint.actionRef) !== 'summary')
    throw new Error('Unknown summary hint action')
  const bound = new Map<string, Binding>()
  const bindings: SurfaceBindingInfo[] = []
  const forms = new Map<string, string>()
  for (const action of actions) {
    const { ref } = action
    const slot = buttons.get(ref)
    if (!slot) throw new Error('Invalid surface action')
    buttons.delete(ref)
    if (!('kind' in action)) {
      if (!declaration.panel) throw new Error('Page action requires a panel')
      if (demand.includes(slot)) {
        bound.set(ref, { kind: 'page', slot, action })
        bindings.push({ kind: 'page', slot, ref })
      }
    } else if (action.kind === 'host') {
      if (action.request.sourceId !== declaration.versionControl?.diff?.id) throw new Error('Unknown diff source')
      if (action.request.type === 'openCommitDialog' && slot !== 'summary') throw new Error('Expected summary')
      if (demand.includes(slot)) {
        bound.set(ref, { ...action, slot })
        bindings.push({ kind: 'host', slot, ref })
      }
    } else {
      const document = documents.get(slot)!
      const inputs = commandFields(document, action.fields)
      for (const field of action.fields) {
        const key = JSON.stringify([slot, field])
        if (forms.has(key) && forms.get(key) !== action.form) throw new Error('Ambiguous command field')
        forms.set(key, action.form)
      }
      if (demand.includes(slot)) {
        bound.set(ref, { ...action, slot, inputs })
        const { form, fields, disabled } = action
        bindings.push({ kind: 'command', slot, ref, form, fields, disabled })
      }
    }
  }
  if (buttons.size) throw new Error('Missing surface action')
  return {
    bound,
    viewProps: snapshot.viewProps,
    reading: {
      bindings,
      ...(demand.includes('badge') && badge && { badge }),
      ...(demand.includes('summary') && summary && { summary, summaryCount, summaryInline }),
      ...(demand.includes('header') && header && { header })
    }
  }
}
