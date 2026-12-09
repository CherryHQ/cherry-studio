import { PieChart as EchartsPieChart } from 'echarts/charts'
import { LegendComponent, TimelineComponent, type TimelineComponentOption, TooltipComponent } from 'echarts/components'
import type { EChartsCoreOption } from 'echarts/core'
import { use as registerEchartsModules } from 'echarts/core'

import type { PieChartDatum, PieChartProps } from '../types'
import type { ChartTheme } from '../use-chart-theme'
import { toOptionObject } from './build-cartesian-option'

registerEchartsModules([EchartsPieChart, LegendComponent, TimelineComponent, TooltipComponent])

// A long category name wraps within the legend item width; without a cap the
// wrapped block grows tall enough to cover pie sectors (#27054). Names are
// capped by rendered width, not character count: a name that fits the two
// wrapped lines stays intact, and only a longer one is cut with an explicit
// ellipsis (the ECharts legend ignores lineOverflow). The legend tooltip
// carries the full name on hover.
const LEGEND_FONT_SIZE = 12
const LEGEND_FONT = `${LEGEND_FONT_SIZE}px sans-serif`
const LEGEND_LINE_WIDTH = 240
const LEGEND_NAME_MAX_WIDTH = LEGEND_LINE_WIDTH * 2

// Widths come from a shared canvas, the same measureText ECharts uses for
// layout. Environments without canvas (unit tests) fall back to zrender's
// per-glyph table, encoded one char per glyph from code 32 with the width in
// hundredths of the font size biased by 20; unlisted glyphs count full-width.
let legendMeasureContext: CanvasRenderingContext2D | null | undefined

const GLYPH_WIDTH_MAP: Record<string, number> = {}
{
  const encoded =
    "007LLmW'55;N0500LLLLLLLLLL00NNNLzWW\\\\WQb\\0FWLg\\bWb\\WQ\\WrWWQ000CL5LLFLL0LL**F*gLLLL5F0LF\\FFF5.5N"
  for (let i = 0; i < encoded.length; i++) {
    GLYPH_WIDTH_MAP[String.fromCharCode(i + 32)] = (encoded.charCodeAt(i) - 20) / 100
  }
}

function legendTextWidth(text: string): number {
  if (legendMeasureContext === undefined) {
    legendMeasureContext = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d')
    if (legendMeasureContext) legendMeasureContext.font = LEGEND_FONT
  }
  if (legendMeasureContext) return legendMeasureContext.measureText(text).width
  let width = 0
  for (const glyph of text) width += (GLYPH_WIDTH_MAP[glyph] ?? 1) * LEGEND_FONT_SIZE
  return width
}

function formatLegendName(name: string): string {
  if (legendTextWidth(name) <= LEGEND_NAME_MAX_WIDTH) return name
  // Longest prefix that still fits the two lines once the ellipsis is added.
  let low = 0
  let high = name.length - 1
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (legendTextWidth(`${name.slice(0, mid)}…`) <= LEGEND_NAME_MAX_WIDTH) {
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
      tooltip: { show: true },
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
