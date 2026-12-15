import { PieChart as EchartsPieChart } from 'echarts/charts'
import { LegendComponent, TimelineComponent, type TimelineComponentOption, TooltipComponent } from 'echarts/components'
import type { EChartsCoreOption } from 'echarts/core'
import { use as registerEchartsModules } from 'echarts/core'

import type { PieChartDatum, PieChartProps } from '../types'
import type { ChartTheme } from '../use-chart-theme'
import { toOptionObject } from './build-cartesian-option'

registerEchartsModules([EchartsPieChart, LegendComponent, TimelineComponent, TooltipComponent])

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
  theme: ChartTheme,
  externalLegend?: { selected: Record<string, boolean>; colors: ReadonlyMap<string, string> }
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
  // Give the DOM swatches and slices the same color even after filtering or changing frames.
  const colorData = (data: PieChartDatum[]) =>
    externalLegend
      ? data.map((datum) => ({ ...datum, itemStyle: { color: externalLegend.colors.get(datum.name) } }))
      : data
  // A hidden ECharts legend still filters the same data and preserves click indices.
  const canvasLegend = {
    type: 'scroll' as const,
    left: 'center' as const,
    bottom: hasTimeline ? 46 : 0,
    icon: 'circle',
    itemWidth: 8,
    itemHeight: 8,
    itemGap: 16,
    // Keep the scrolled legend in lockstep with the synchronous page indicator update (#27055).
    animationDurationUpdate: 0,
    formatter: legend?.formatter,
    // Long category names wrap instead of being clipped when the scroll
    // legend paginates (#26923, #26900).
    textStyle: { color: theme.mutedForeground, width: 240, overflow: 'break' as const },
    pageIconColor: theme.mutedForeground,
    pageIconInactiveColor: theme.border,
    pageTextStyle: { color: theme.foregroundTertiary }
  }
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
    legend: externalLegend ? { show: false, selected: externalLegend.selected } : canvasLegend,
    timeline,
    series: [buildSeries(colorData(props.data), hasTimeline, theme)]
  }

  if (!hasTimeline) return baseOption

  return {
    baseOption,
    options: frames.map((frame) => ({
      series: [{ id: 'distribution', type: 'pie', data: colorData(frame.data) }]
    }))
  }
}
