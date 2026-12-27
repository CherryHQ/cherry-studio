import { expect, it } from 'vitest'

import type { TerminalBlockSummary, TerminalViewLayout } from '@shared/types/terminal'

import { projectTerminalView, terminalVisibleSpans } from '../terminalBlockLayout'

const running: TerminalBlockSummary = {
  timing: null,
  outputEmpty: false,
  id: 'build',
  contentRevision: 1,
  command: 'build',
  cwd: '/tmp',
  status: 'running',
  exitCode: null,
  reliable: false,
  prompt: { x: 0, y: 0 },
  output: { x: 0, y: 1 },
  end: null
}
const reading: TerminalViewLayout = {
  revision: 1,
  geometryEpoch: 0,
  rows: 20,
  offset: 30,
  anchor: { source: 52, target: 3 },
  leadingRows: 0,
  hiddenHeader: null,
  expandedBlocks: []
}

it('keeps the anchored row at its viewport row while output is added below it', () => {
  for (const total of [90, 91, 400])
    expect(
      terminalVisibleSpans(projectTerminalView(reading, { blocks: [running], total, contentEnd: total, rows: 20 }))
    ).toEqual([{ sourceStart: 49, count: 20, targetStart: 0 }])
})

it('stops at the preview control that replaced an anchored output row', () => {
  const completed = { ...running, status: 'completed' as const, reliable: true, end: { x: 0, y: 100 } }
  const layout = projectTerminalView(reading, { blocks: [completed], total: 200, contentEnd: 200, rows: 20 })
  expect(layout.runs.find((run) => run.kind === 'fold')?.start).toBe(layout.top + 3)
})

it('uses the requested offset once the anchored row is erased', () => {
  const cleared = { blocks: [], total: 40, contentEnd: 40, rows: 20 }
  expect(projectTerminalView({ ...reading, offset: 5 }, cleared).top).toBe(15)
  expect(projectTerminalView(reading, cleared).top).toBe(0)
})
