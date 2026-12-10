import { describe, expect, it } from 'vitest'
// @vitest-environment node
import { platformApi } from 'zrender/lib/core/platform.js'
import { parsePlainText } from 'zrender/lib/graphic/helper/parseText.js'

import { formatLegendName, wrapLegendLines } from '../charts/build-pie-chart'

// The legend inherits ECharts' global default textStyle (echarts
// globalDefault.js): 'Microsoft YaHei' on Windows, 'sans-serif' elsewhere,
// at 12px. The formatter measures through zrender's own measureCharWidth
// with the same resolved font and the same per-font cache ECharts' wrapText
// uses, so the simulation and the renderer share one entry point and one set
// of metrics on every OS. This pins the contract under wider Windows-style
// metric tables: with measureText stubbed to YaHei-like or extra-wide
// widths, the wrap simulation must still match zrender's real wrapText
// line-for-line and the formatter must still cap every name at two lines.
// Each metric gets its own font string because zrender caches char widths
// per font; the first uses the exact font string the Windows legend gets.
const LATIN_WIDE: Record<string, number> = {
  W: 11.9,
  M: 11.2,
  w: 9.7,
  m: 10.6,
  E: 8.1,
  e: 7.2,
  i: 3.1,
  l: 3.1,
  '/': 3.9,
  ' ': 3.9,
  ',': 3.9,
  '&': 9.5,
  '?': 6.4,
  ';': 3.9,
  ']': 3.9
}
const yaheiWidth = (ch: string): number => (ch.charCodeAt(0) <= 127 ? (LATIN_WIDE[ch] ?? 7.3) : 12)
const extraWideWidth = (ch: string): number => (ch.charCodeAt(0) <= 127 ? 14 : 12)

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

const LEGEND_MAX_LINES = 2

describe.each([
  ['normal normal 12px Microsoft YaHei', yaheiWidth],
  ['normal normal 12px extra-wide-metrics', extraWideWidth]
])('under %s', (font, charWidth) => {
  it('keeps the wrap simulation identical to zrender wrapText and caps at two lines', () => {
    platformApi.measureText = (text: string) => {
      let width = 0
      for (const ch of text) width += charWidth(ch)
      return { width }
    }
    for (const [, name] of cases) {
      const rendered = parsePlainText(name, { font, width: 240, overflow: 'break' }, undefined, undefined)
      expect(wrapLegendLines(name, font)).toEqual(rendered.lines)
      expect(wrapLegendLines(formatLegendName(name, font), font).length).toBeLessThanOrEqual(LEGEND_MAX_LINES)
    }
  })
})
