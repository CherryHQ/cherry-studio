import { useReducedMotion } from 'motion/react'

import { buildCartesianChart } from './charts/build-cartesian-chart'
import { buildPieChart } from './charts/build-pie-chart'
import { Echarts } from './runtime/echarts'
import type { ChartProps } from './types'
import { useChartTheme } from './use-chart-theme'

export function Chart(props: ChartProps) {
  const theme = useChartTheme()
  const animation = !useReducedMotion()
  const option =
    props.type === 'pie' ? buildPieChart(props, animation, theme) : buildCartesianChart(props, animation, theme)

  return (
    <Echarts
      ariaLabel={props.ariaLabel}
      className={props.className}
      hoverLegendSeries={props.type !== 'pie' && props.sortLegendOnHover ? props.series : undefined}
      loading={props.loading}
      loadingColor={theme.colors[0] ?? theme.mutedForeground}
      loadingLabel={props.loadingLabel}
      loadingTextColor={theme.mutedForeground}
      onClick={props.onDataPointClick}
      onTimelineChange={props.type === 'pie' ? props.onTimelineChange : undefined}
      option={option}
      timelineIndex={props.type === 'pie' ? props.timeline?.currentIndex : undefined}
    />
  )
}
