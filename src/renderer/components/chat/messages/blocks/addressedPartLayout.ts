import { concat, foldLayout, single, type Range } from '@renderer/utils/message/projectionRange'
import type { CherryMessagePart } from '@shared/data/types/message'

import type { ToolRenderItem } from '../tools/toolResponse'
import { joinRuns, type Runs } from './livePartRanges'
import type { PlaceholderStatus } from './PlaceholderBlock'
import {
  digestToolItem,
  hasToolIntent,
  isExploreFoldableTool,
  mergeToolGroupDigest,
  type ToolGroupDigest
} from './toolGroupDigest'

export interface AddressedEntry {
  key: string
  part: CherryMessagePart
}
export interface ToolFold {
  key: string
  title?: string
  first: ToolRenderItem
  last: ToolRenderItem
  items: Range<ToolRenderItem>
}
export type ProcessDisplayUnit =
  | { kind: 'entry'; key: string; entry: AddressedEntry }
  | {
      kind: 'explore-fold'
      key: string
      digest: ToolGroupDigest
      first: ToolRenderItem
      last: ToolRenderItem
      items: Range<ToolRenderItem>
    }
export interface HistoryRun {
  key: string
  kind: 'process' | 'content' | 'images' | 'video' | 'barrier'
  entries: Range<AddressedEntry>
  end: AddressedEntry
  toolCount?: number
  startsWithTool?: boolean
  firstTool?: ToolRenderItem
  lastTool?: ToolRenderItem
  waiting?: ToolRenderItem
  running?: ToolRenderItem
  hasIntent?: boolean
  digest?: ToolGroupDigest
  folds?: Runs<ToolFold>
  displayUnits?: Runs<ProcessDisplayUnit>
}
export type HistorySection =
  | {
      key: string
      kind: 'process'
      runs: Runs<HistoryRun>
      hasUnsettledPart: boolean
      digest?: ToolGroupDigest
      lastThinkingEntry?: AddressedEntry
    }
  | { key: string; kind: 'inline'; entry: AddressedEntry }

export interface PartLayout {
  history?: Runs<HistorySection>
  tailHistory?: Runs<HistorySection>
  tail?: Range<AddressedEntry>
  lastProcess?: string
  openTail?: string
  trailingAnswer?: boolean
  lastBody?: string
  side?: Range<AddressedEntry>
  pending?: Range<string>
  visible?: boolean
  status?: PlaceholderStatus
}

export function joinToolFolds(left: ToolFold, right: ToolFold): ToolFold | undefined {
  if (!left.title || left.title !== right.title) return
  return { ...left, last: right.last, items: concat(left.items, right.items)! }
}

function joinDisplayUnits(left: ProcessDisplayUnit, right: ProcessDisplayUnit): ProcessDisplayUnit | undefined {
  if (left.kind !== 'explore-fold' || right.kind !== 'explore-fold') return
  return {
    kind: 'explore-fold',
    key: left.key,
    digest: mergeToolGroupDigest(left.digest, right.digest),
    first: left.first,
    last: right.last,
    items: concat(left.items, right.items)!
  }
}

function mergeOptionalDigest(
  left: ToolGroupDigest | undefined,
  right: ToolGroupDigest | undefined
): ToolGroupDigest | undefined {
  if (!left) return right
  if (!right) return left
  return mergeToolGroupDigest(left, right)
}

function joinHistory(left: HistoryRun, right: HistoryRun): HistoryRun | undefined {
  if (left.kind !== right.kind || left.kind === 'content' || left.kind === 'barrier') return
  if (
    left.kind === 'video' &&
    left.end.part.type === 'data-video' &&
    right.end.part.type === 'data-video' &&
    left.end.part.data.filePath !== right.end.part.data.filePath
  )
    return
  return {
    ...left,
    entries: concat(left.entries, right.entries)!,
    end: right.end,
    toolCount: (left.toolCount ?? 0) + (right.toolCount ?? 0),
    firstTool: left.firstTool ?? right.firstTool,
    lastTool: right.lastTool ?? left.lastTool,
    waiting: right.waiting ?? left.waiting,
    running: right.running ?? left.running,
    hasIntent: left.hasIntent || right.hasIntent,
    digest: mergeOptionalDigest(left.digest, right.digest),
    folds: joinRuns(
      left.folds,
      right.folds,
      right.startsWithTool && left.end.key === left.lastTool?.id ? joinToolFolds : () => undefined
    ),
    displayUnits: joinRuns(left.displayUnits, right.displayUnits, joinDisplayUnits)
  }
}

const joinSections = (a?: Runs<HistorySection>, b?: Runs<HistorySection>) =>
  joinRuns(a, b, (left, right) =>
    left.kind === 'process' && right.kind === 'process'
      ? {
          ...left,
          runs: joinRuns(left.runs, right.runs, joinHistory)!,
          hasUnsettledPart: left.hasUnsettledPart || right.hasUnsettledPart,
          digest: mergeOptionalDigest(left.digest, right.digest),
          lastThinkingEntry: right.lastThinkingEntry
        }
      : undefined
  )

export const EMPTY_LAYOUT: PartLayout = {}

export function isUnsettledProcessPart(part: CherryMessagePart, tool?: ToolRenderItem): boolean {
  if (part.type === 'reasoning') return part.state === 'streaming'
  const phase = tool?.view.execution.phase
  return phase === 'streaming-input' || phase === 'running' || phase === 'awaiting-approval'
}

export function joinPartLayout(left: PartLayout, right: PartLayout): PartLayout {
  if (left === EMPTY_LAYOUT) return right
  if (right === EMPTY_LAYOUT) return left
  const sealed = !!right.lastProcess
  return {
    history: sealed ? joinSections(joinSections(left.history, left.tailHistory), right.history) : left.history,
    tailHistory: sealed ? right.tailHistory : joinSections(left.tailHistory, right.tailHistory),
    tail: sealed ? right.tail : concat(left.tail, right.tail),
    lastProcess: right.lastProcess ?? left.lastProcess,
    openTail: right.lastBody !== undefined ? right.openTail : left.openTail,
    lastBody: right.lastBody ?? left.lastBody,
    trailingAnswer: right.trailingAnswer ?? left.trailingAnswer,
    side: concat(left.side, right.side),
    pending: concat(left.pending, right.pending),
    status: right.status ?? left.status,
    visible: left.visible || right.visible
  }
}

export function layoutPart(
  entry: AddressedEntry,
  kind: HistoryRun['kind'],
  keepInline: boolean,
  tool?: ToolRenderItem,
  intentTitle?: string,
  sealAsProcess = false
): PartLayout {
  const { key, part } = entry
  const entries = single(key, entry)
  const hasUnsettledPart = isUnsettledProcessPart(part, tool)
  const digest = tool ? digestToolItem(tool) : undefined
  const fold = tool && { key, title: intentTitle, first: tool, last: tool, items: single(key, tool) }
  const displayUnit: ProcessDisplayUnit =
    tool && isExploreFoldableTool(tool, hasToolIntent)
      ? { kind: 'explore-fold', key, digest: digest!, first: tool, last: tool, items: single(key, tool) }
      : { kind: 'entry', key, entry }
  const run: HistoryRun = {
    key,
    kind,
    entries,
    end: entry,
    toolCount: tool ? 1 : 0,
    startsWithTool: !!tool,
    firstTool: tool,
    lastTool: tool,
    waiting: tool && 'state' in part && part.state === 'approval-requested' ? tool : undefined,
    running: hasUnsettledPart ? tool : undefined,
    hasIntent: !!intentTitle,
    digest,
    folds: fold ? { first: fold } : undefined,
    displayUnits: { first: displayUnit }
  }
  const process = kind === 'process' || sealAsProcess
  const section: HistorySection = keepInline
    ? { key, kind: 'inline', entry }
    : {
        key,
        kind: 'process',
        runs: { first: run },
        hasUnsettledPart,
        digest,
        lastThinkingEntry: part.type === 'reasoning' ? entry : undefined
      }
  return {
    history: process ? { first: section } : undefined,
    tailHistory: process ? undefined : { first: section },
    tail: process || kind === 'barrier' ? undefined : entries,
    lastProcess: process ? key : undefined,
    lastBody: key,
    openTail: part.type === 'data-code' || (part.type === 'text' && part.state === 'streaming') ? key : undefined
  }
}

interface FillerContext {
  layout: PartLayout
  beforeProcess?: PartLayout
  first?: 'process' | 'content'
  last?: 'process' | 'content'
}

/** A settled ellipsis waits for the next meaningful part. Both possible layouts share the settled prefix. */
export function projectAddressedLayout(admit: (id: string) => FillerContext) {
  const fold = foldLayout<FillerContext>(
    ({ partId }) => admit(partId),
    (a, b) => {
      const left = b.first === 'process' ? (a.beforeProcess ?? a.layout) : a.layout
      const layout = joinPartLayout(left, b.layout)
      const alternative = b.beforeProcess || (!b.first && a.beforeProcess)
      return {
        layout,
        beforeProcess: alternative
          ? joinPartLayout(b.first ? left : (a.beforeProcess ?? left), b.beforeProcess ?? b.layout)
          : undefined,
        first: a.first ?? b.first,
        last: b.last ?? a.last
      }
    },
    { layout: EMPTY_LAYOUT }
  )
  return (node: Parameters<typeof fold>[0]): PartLayout => {
    const result = fold(node)
    return result.last === 'process' ? (result.beforeProcess ?? result.layout) : result.layout
  }
}
