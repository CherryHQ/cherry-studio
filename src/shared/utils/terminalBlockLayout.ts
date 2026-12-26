import type { TerminalBlockSummary, TerminalViewLayout } from '@shared/types/terminal'

export type TerminalLayoutRun =
  | { kind: 'terminal'; start: number; count: number; sourceStart: number }
  | { kind: 'controls'; start: number; count: number; block: TerminalBlockSummary }
  | {
      kind: 'fold'
      start: number
      count: number
      sourceStart: number
      sourceCount: number
      block: TerminalBlockSummary
    }
export interface TerminalBlockLayout {
  runs: TerminalLayoutRun[]
  total: number
  top: number
  rows: number
}

/** One row projection is shared by painting, controls, selection and pointer conversion. */
export function terminalBlockLayout(
  blocks: readonly TerminalBlockSummary[],
  total: number,
  rows: number,
  offset: number,
  contentEnd: number = total,
  nativeRows: number = rows,
  leadingRows = 0,
  expandedBlocks?: ReadonlySet<string>
): TerminalBlockLayout {
  leadingRows = Math.min(Math.max(0, leadingRows), Math.max(0, rows - 1))
  const runs: TerminalLayoutRun[] = []
  const sourceTop = Math.max(0, total - nativeRows)
  let screenTop = sourceTop + leadingRows
  let source = 0,
    visual = leadingRows
  const append = (end: number) => {
    if (end > source) {
      runs.push({ kind: 'terminal', start: visual, count: end - source, sourceStart: source })
      visual += end - source
      source = end
    }
  }
  for (const block of blocks) {
    const prompt = block.prompt ?? block.output
    if (!prompt || prompt.x !== 0 || prompt.y < source || prompt.y >= total) continue
    append(prompt.y)
    const header = visual
    runs.push({ kind: 'controls', start: header, count: 2, block })
    visual += 2
    if (prompt.y < sourceTop) screenTop += 2
    const firstHidden = (block.output?.y ?? total) + Math.max(1, Math.floor(rows / 2))
    const end = Math.min(block.end?.y ?? 0, contentEnd, total)
    if (block.status === 'completed' && block.reliable && !expandedBlocks?.has(block.id) && firstHidden < end) {
      append(firstHidden)
      runs.push({
        kind: 'fold',
        start: visual,
        count: 2,
        sourceStart: firstHidden,
        sourceCount: end - firstHidden,
        block
      })
      visual += 2
      source = end
      if (sourceTop >= end) screenTop -= end - firstHidden - 2
      else if (sourceTop >= firstHidden) screenTop = header
    }
  }
  append(total)
  const height = Math.max(screenTop + rows, visual - Math.max(0, total - contentEnd))
  return {
    runs,
    total: height,
    top: Math.max(0, height - rows - Math.max(0, offset)),
    rows
  }
}

/** Host and view resolve one request against the same frame, so returned rows match the view's coordinates. */
export function projectTerminalView(
  view: TerminalViewLayout,
  source: { blocks: readonly TerminalBlockSummary[]; total: number; contentEnd?: number; rows: number }
): TerminalBlockLayout {
  const layout = terminalBlockLayout(
    source.blocks.filter((block) => block.id !== view.hiddenHeader),
    source.total,
    view.rows,
    view.offset,
    source.contentEnd,
    source.rows,
    view.leadingRows,
    new Set(view.expandedBlocks)
  )
  const { anchor } = view
  if (!anchor) return layout
  const run = layout.runs.find(
    (value) =>
      value.kind !== 'controls' &&
      anchor.source >= value.sourceStart &&
      anchor.source < value.sourceStart + (value.kind === 'fold' ? value.sourceCount : value.count)
  )
  if (!run || run.kind === 'controls') return layout
  const row = run.start + (run.kind === 'fold' ? 0 : anchor.source - run.sourceStart)
  return { ...layout, top: Math.max(0, Math.min(layout.total - layout.rows, row - anchor.target)) }
}

export function terminalVisibleSpans(layout: TerminalBlockLayout) {
  return layout.runs.flatMap((run) => {
    if (run.kind !== 'terminal') return []
    const first = Math.max(run.start, layout.top),
      last = Math.min(run.start + run.count, layout.top + layout.rows)
    return last > first
      ? [
          {
            sourceStart: run.sourceStart + first - run.start,
            count: last - first,
            targetStart: first - layout.top
          }
        ]
      : []
  })
}
