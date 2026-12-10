import { PieChart as EchartsPieChart } from 'echarts/charts'
import { LegendComponent, TimelineComponent, type TimelineComponentOption, TooltipComponent } from 'echarts/components'
import type { EChartsCoreOption } from 'echarts/core'
import { use as registerEchartsModules } from 'echarts/core'
import { ensureFontMeasureInfo, measureCharWidth } from 'zrender/lib/contain/text.js'

import type { PieChartDatum, PieChartProps } from '../types'
import type { ChartTheme } from '../use-chart-theme'
import { toOptionObject } from './build-cartesian-option'

registerEchartsModules([EchartsPieChart, LegendComponent, TimelineComponent, TooltipComponent])

// A long category name wraps within the legend item width; without a cap the
// wrapped block grows tall enough to cover pie sectors (#27054). Names are
// capped by wrapping them exactly the way ECharts does (zrender's wrapText
// for overflow 'break', ported below), not by character count or total
// width: a name that wraps onto the two lines stays intact, and only one
// that needs a third is cut with an explicit ellipsis (the ECharts legend
// ignores lineOverflow). The legend tooltip carries the full name on hover.
// The legend sets no textStyle fontFamily, so its text inherits ECharts'
// global default textStyle (echarts/lib/model/globalDefault.js): 'Microsoft
// YaHei' when navigator.platform matches /^Win/, 'sans-serif' elsewhere, at
// 12px with normal style and weight. The cap below measures with the exact
// font string zrender's makeFont builds for the rendered legend text
// ('normal normal 12px <family>'), so the simulation and the renderer share
// one char-width cache entry and one set of metrics on every platform.
const LEGEND_FONT_SIZE = 12
export const LEGEND_FONT_FAMILY =
  typeof navigator !== 'undefined' && (navigator.platform || '').startsWith('Win') ? 'Microsoft YaHei' : 'sans-serif'
export const LEGEND_FONT = `normal normal ${LEGEND_FONT_SIZE}px ${LEGEND_FONT_FAMILY}`
const LEGEND_LINE_WIDTH = 240
const LEGEND_MAX_LINES = 2

// Widths come from zrender's own measureCharWidth with the per-font
// FontMeasureInfo cache, the exact call and cache ECharts' wrapText makes, so
// the cap and the legend always measure with the same entry point and the
// same metrics on every platform (canvas in the app, zrender's glyph-table
// fallback in unit tests). Characters are measured individually: ASCII at
// their own width and every wider-script glyph at one shared wide-char width.
function legendCharWidth(ch: string, font: string): number {
  return measureCharWidth(ensureFontMeasureInfo(font), ch.charCodeAt(0))
}

// zrender breaks words after these alphabetic characters; characters outside
// its alphabetic ranges (CJK and friends) break anywhere.
const LEGEND_WORD_BREAK_CHARS = new Set(',&?/;] ')

function isWordChar(ch: string): boolean {
  const code = ch.charCodeAt(0)
  const alphabetic =
    (code >= 0x20 && code <= 0x24f) ||
    (code >= 0x370 && code <= 0x10ff) ||
    (code >= 0x1200 && code <= 0x13ff) ||
    (code >= 0x1e00 && code <= 0x206f)
  return alphabetic && !LEGEND_WORD_BREAK_CHARS.has(ch)
}

/**
 * Wraps a legend name the way zrender's wrapText does for the legend's
 * overflow: 'break' (isBreakAll false, lastAccumWidth 0). Exported so tests
 * can assert the line count a formatted name lands on.
 */
export function wrapLegendLines(name: string, font: string = LEGEND_FONT): string[] {
  const lines: string[] = []
  let line = ''
  let word = ''
  let wordWidth = 0
  let accumWidth = 0
  for (let i = 0; i < name.length; i++) {
    const ch = name.charAt(i)
    if (ch === '\n') {
      lines.push(line + word)
      line = ''
      word = ''
      wordWidth = 0
      accumWidth = 0
      continue
    }
    const chWidth = legendCharWidth(ch, font)
    const inWord = isWordChar(ch)
    if (accumWidth + chWidth > LEGEND_LINE_WIDTH) {
      if (accumWidth === 0) {
        if (inWord) {
          lines.push(word)
          word = ch
          wordWidth = chWidth
        } else {
          lines.push(ch)
        }
      } else if (line || word) {
        if (inWord) {
          if (!line) {
            line = word
            word = ''
            wordWidth = 0
          }
          lines.push(line)
          word += ch
          wordWidth += chWidth
          line = ''
          accumWidth = wordWidth
        } else {
          line += word
          word = ''
          wordWidth = 0
          lines.push(line)
          line = ch
          accumWidth = chWidth
        }
      }
      continue
    }
    accumWidth += chWidth
    if (inWord) {
      word += ch
      wordWidth += chWidth
    } else {
      line += word
      word = ''
      wordWidth = 0
      line += ch
    }
  }
  line += word
  if (line) lines.push(line)
  return lines
}

/**
 * Caps a legend name at LEGEND_MAX_LINES wrapped lines, cutting with an
 * ellipsis only when wrapping alone cannot keep it on two lines. Exported so
 * tests can assert the cap under metric stubs for other platforms.
 */
export function formatLegendName(name: string, font: string = LEGEND_FONT): string {
  if (wrapLegendLines(name, font).length <= LEGEND_MAX_LINES) return name
  // Longest prefix that still wraps onto the two lines once the ellipsis is added.
  let low = 0
  let high = name.length - 1
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (wrapLegendLines(`${name.slice(0, mid)}…`, font).length <= LEGEND_MAX_LINES) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  return `${name.slice(0, low)}…`
}

function buildSeries(data: PieChartDatum[], hasTimeline: boolean, theme: ChartTheme) {
  return {
    id: 'distribution',
    type: 'pie' as const,
    radius: hasTimeline ? ['32%', '56%'] : ['38%', '64%'],
    center: hasTimeline ? ['50%', '37%'] : ['50%', '43%'],
    stillShowZeroSum: false,
    // ECharts draws a placeholder gray ring when the legend filters out every
    // category; the Chart component renders an explicit empty state instead.
    showEmptyCircle: false,
    avoidLabelOverlap: true,
    label: { show: false },
    emphasis: { scale: true, scaleSize: 6 },
    itemStyle: {
      borderColor: theme.background,
      borderRadius: 2,
      borderWidth: 1
    },
    data
  }
}

export function buildPieChart(
  props: Omit<PieChartProps, 'ariaLabel' | 'className' | 'loading' | 'loadingLabel' | 'type'>,
  animation: boolean,
  theme: ChartTheme
): EChartsCoreOption {
  const option = props.option ?? {}
  const tooltip = toOptionObject(option.tooltip)
  const legend = option.legend
  const frames = props.timeline?.frames ?? []
  const hasTimeline = frames.length > 1
  const timeline: TimelineComponentOption | undefined = hasTimeline
    ? {
        axisType: 'category',
        autoPlay: false,
        loop: false,
        replaceMerge: ['series'],
        currentIndex: props.timeline?.currentIndex ?? frames.length - 1,
        left: 20,
        right: 20,
        bottom: 0,
        height: 32,
        symbol: 'none',
        data: frames.map((frame) => frame.label),
        lineStyle: { color: theme.border },
        itemStyle: { color: theme.mutedForeground },
        checkpointStyle: {
          color: theme.colors[0] ?? theme.mutedForeground,
          borderColor: theme.background,
          borderWidth: 2,
          symbolSize: 10
        },
        controlStyle: {
          showPlayBtn: false,
          itemSize: 14,
          color: theme.mutedForeground,
          borderColor: theme.mutedForeground
        },
        label: {
          color: theme.foregroundTertiary,
          fontSize: 10,
          interval: 'auto',
          position: 'bottom'
        },
        progress: {
          lineStyle: { color: theme.mutedForeground },
          itemStyle: { color: theme.mutedForeground },
          label: { color: theme.mutedForeground }
        }
      }
    : undefined
  const baseOption: EChartsCoreOption = {
    ...option,
    animation,
    color: theme.colors,
    tooltip: {
      trigger: 'item',
      confine: true,
      backgroundColor: theme.popover,
      borderColor: theme.border,
      ...tooltip,
      textStyle: {
        color: theme.popoverForeground,
        ...toOptionObject(tooltip.textStyle)
      }
    },
    // Pie charts hide sector labels and lack axes, so they always render a category legend.
    legend: {
      type: 'scroll',
      left: 'center',
      bottom: hasTimeline ? 46 : 0,
      icon: 'circle',
      itemWidth: 8,
      itemHeight: 8,
      itemGap: 16,
      // Keep the scrolled legend in lockstep with the synchronous page indicator update (#27055).
      animationDurationUpdate: 0,
      formatter: legend?.formatter ?? formatLegendName,
      // Long category names wrap instead of being clipped when the scroll
      // legend paginates (#26923, #26900).
      textStyle: { color: theme.mutedForeground, width: 240, height: 32, overflow: 'break' },
      // Bound the HTML tooltip and let unbroken ids wrap; the default
      // nowrap lets a long category name overflow the panel (#27054).
      tooltip: { show: true, extraCssText: 'max-width: 360px; white-space: normal; word-break: break-all;' },
      pageIconColor: theme.mutedForeground,
      pageIconInactiveColor: theme.border,
      pageTextStyle: { color: theme.foregroundTertiary }
    },
    timeline,
    series: [buildSeries(props.data, hasTimeline, theme)]
  }

  if (!hasTimeline) return baseOption

  return {
    baseOption,
    options: frames.map((frame) => ({
      series: [{ id: 'distribution', type: 'pie', data: frame.data }]
    }))
  }
}
