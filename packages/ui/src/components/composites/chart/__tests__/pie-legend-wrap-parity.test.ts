import { describe, expect, it } from 'vitest'
// @vitest-environment node
import { parsePlainText } from 'zrender/lib/graphic/helper/parseText.js'

import { wrapLegendLines } from '../charts/build-pie-chart'

// The legend cap wraps names through wrapLegendLines; this pins it to the
// real zrender wrapText the ECharts legend uses for overflow: 'break', so the
// capped line count always matches the rendered one. Runs under zrender's
// no-canvas glyph-table fallback, the same fallback ECharts uses here.
const cases: Array<[string, string]> = [
  ['a long single word', 'W'.repeat(190)],
  ['slash-separated segments', Array(3).fill('E'.repeat(15)).join('/')],
  ['a slash-separated model id', 'MultimodalTransformation/MultimodalTransformation/MultimodalTransformation'],
  ['full-width CJK', '国'.repeat(41)],
  ['a mixed-case sentence', 'International space station collaborative research funding'],
  ['narrow glyphs', 'i'.repeat(50)],
  ['a short name', 'gpt-5.2'],
  ['trailing spaces', 'word '.repeat(60)],
  ['every word-break character', 'a,&?/;] '.repeat(30)],
  ['mixed CJK and latin', '模型Model/场景Scene-测试Test '.repeat(8)]
]

describe('wrapLegendLines matches zrender wrapText (overflow: break)', () => {
  for (const [label, name] of cases) {
    it(`wraps ${label} identically`, () => {
      const rendered = parsePlainText(
        name,
        { font: '12px sans-serif', width: 240, overflow: 'break' },
        undefined,
        undefined
      )
      expect(wrapLegendLines(name, 'normal normal 12px sans-serif')).toEqual(rendered.lines)
    })
  }
})
