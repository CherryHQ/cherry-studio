import { describe, expect, it } from 'vitest'

import {
  computeCdpMetricDeltas,
  DEFAULT_CONFIG,
  parseProbeCliArgs,
  percentile,
  summarizeProbeResult
} from '../../.agents/skills/verification/scripts/rerender-probe.mjs'

describe('verification rerender-probe helpers', () => {
  it('parses CLI options and applies composer defaults', () => {
    const parsed = parseProbeCliArgs(['--port', '9222', '--pid', '1234', '--watch-fibers', 'Foo, Bar'])
    expect(parsed).toMatchObject({
      help: false,
      port: 9222,
      pid: '1234',
      selector: DEFAULT_CONFIG.selector,
      durationMs: DEFAULT_CONFIG.durationMs,
      watchFibers: ['Foo', 'Bar']
    })
  })

  it('rejects missing or invalid ports and negative durations', () => {
    expect(() => parseProbeCliArgs([])).toThrow(/--port/)
    expect(() => parseProbeCliArgs(['--port', 'abc'])).toThrow(/--port/)
    expect(() => parseProbeCliArgs(['--port', '9222', '--duration', '-5'])).toThrow(/--duration/)
  })

  it('computes CDP metric deltas and summarizes frame gaps and probe metrics', () => {
    const deltas = computeCdpMetricDeltas(
      [
        { name: 'TaskDuration', value: 1.2 },
        { name: 'LayoutCount', value: 10 },
        { name: 'Nodes', value: 500 }
      ],
      [
        { name: 'TaskDuration', value: 1.55 },
        { name: 'LayoutCount', value: 12 },
        { name: 'Nodes', value: 510 }
      ]
    )
    expect(deltas).toEqual({ TaskDuration: 0.35, LayoutCount: 2 })
    expect(percentile([16, 16, 17, 16, 35], 95)).toBe(35)

    const summary = summarizeProbeResult({
      raw: {
        targetFound: true,
        domMutations: { total: 4, childList: 0, attributes: 0, characterData: 4, outsideIgnoredLeaf: 0, samples: [] },
        geometry: {
          heightChanges: 0,
          topChanges: 0,
          widthChanges: 0,
          maxHeightDeltaPx: 0,
          maxTopDeltaPx: 0,
          initialRect: { top: 700, height: 84, width: 760 },
          finalRect: { top: 700, height: 84, width: 760 }
        },
        compactFlips: 0,
        bannerFlashes: 0,
        focusStability: { tracked: true, initiallyFocused: true, nodeReplaced: false, focusLostCount: 0 },
        layoutShifts: { count: 0, totalScore: 0 },
        longTasks: { count: 0, maxDurationMs: 0 },
        frameGapsMs: [16.5, 16.7, 16.6, 28.4],
        reactCommits: { available: true, rootCommits: 12, fiberCommitsByName: { ChatComposerSlot: 0 } }
      },
      cdpDeltas: deltas,
      config: DEFAULT_CONFIG,
      elapsedMs: 5002.4
    })

    expect(summary.frames).toEqual({
      count: 4,
      droppedOver24ms: 1,
      maxFrameGapMs: 28.4,
      p95FrameGapMs: 28.4
    })
    expect(summary.domMutations.outsideIgnoredLeaf).toBe(0)
    expect(summary.reactCommits.fiberCommitsByName.ChatComposerSlot).toBe(0)
  })
})
