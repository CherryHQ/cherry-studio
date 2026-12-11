import { useReducedMotion } from 'motion/react'
import { useEffect, useMemo, useState } from 'react'

import { buildCartesianChart } from './charts/build-cartesian-chart'
import { buildPieChart } from './charts/build-pie-chart'
import { Echarts } from './runtime/echarts'
import type { ChartProps } from './types'
import { useChartTheme } from './use-chart-theme'

export function Chart(props: ChartProps) {
  const theme = useChartTheme()
  const animation = !useReducedMotion()
  // Memoized so a legend toggle (which only changes local state) does not
  // rebuild the option and reset the chart's legend selection.
  const option = useMemo(
    () =>
      props.type === 'pie' ? buildPieChart(props, animation, theme) : buildCartesianChart(props, animation, theme),
    [props, animation, theme]
  )
  const [legendAllDeselected, setLegendAllDeselected] = useState(false)
  // A rebuilt option replaces the legend, which reselects every category.
  useEffect(() => setLegendAllDeselected(false), [option])

  const chart = (
    <Echarts
      ariaLabel={props.ariaLabel}
      className={props.className}
      hoverLegendSeries={props.type !== 'pie' && props.sortLegendOnHover ? props.series : undefined}
      loading={props.loading}
      loadingColor={theme.colors[0] ?? theme.mutedForeground}
      loadingLabel={props.loadingLabel}
      loadingTextColor={theme.mutedForeground}
      onClick={props.onDataPointClick}
      onLegendAllDeselectedChange={props.type === 'pie' ? setLegendAllDeselected : undefined}
      onTimelineChange={props.type === 'pie' ? props.onTimelineChange : undefined}
      option={option}
      timelineIndex={props.type === 'pie' ? props.timeline?.currentIndex : undefined}
    />
  )

  if (props.type !== 'pie') return chart

  const emptyLabel = props.emptyLabel ?? 'No categories selected'

  return (
    <div className="relative">
      {chart}
      {legendAllDeselected && emptyLabel && (
        <div
          role="status"
          className="pointer-events-none absolute inset-0 flex items-center justify-center pb-8 text-sm text-muted-foreground">
          {emptyLabel}
        </div>
      )}
    </div>
  )
}
