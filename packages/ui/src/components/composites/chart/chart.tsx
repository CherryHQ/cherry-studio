import type { EChartsType } from 'echarts/core'
import { useReducedMotion } from 'motion/react'
import { useEffect, useMemo, useRef, useState } from 'react'

import { cn } from '@cherrystudio/ui/lib/utils'

import { buildCartesianChart } from './charts/build-cartesian-chart'
import { buildPieChart } from './charts/build-pie-chart'
import { Echarts } from './runtime/echarts'
import type { ChartProps } from './types'
import { useChartTheme } from './use-chart-theme'

// ECharts keeps one legend entry per category name and omits the empty name
// from legend selection events, so a duplicated name would render two
// buttons for one legend item and an unnamed slice could expose a control
// whose state cannot track the live selection. The keyboard controls expose
// one button per actionable, trackable name; unnamed slices stay toggleable
// through the canvas legend.
export function legendCategoryNames<T extends { name: string }>(data: T[]): string[] {
  const names: string[] = []
  for (const datum of data) {
    if (datum.name && !names.includes(datum.name)) names.push(datum.name)
  }
  return names
}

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

  // Keyboard-accessible legend for pie charts: the canvas legend cannot be
  // focused, so each category also gets a real button that drives the same
  // ECharts legend action a mouse click dispatches. The buttons stay off
  // screen until focused.
  const instanceRef = useRef<EChartsType | null>(null)
  const [legendSelection, setLegendSelection] = useState<Record<string, boolean>>({})
  useEffect(() => {
    // Mirror the live legend instead of assuming: a timeline frame switch
    // keeps the legend's selection, while recreating the chart or replacing
    // the legend on a non-timeline option rebuild clears it (#26925).
    if (props.type === 'pie') {
      const liveOption = instanceRef.current?.getOption() as
        | { legend?: { selected?: Record<string, boolean> } | Array<{ selected?: Record<string, boolean> }> }
        | undefined
      const liveLegend = Array.isArray(liveOption?.legend) ? liveOption?.legend[0] : liveOption?.legend
      const selected = liveLegend?.selected
      setLegendSelection(Object.fromEntries(props.data.map((datum) => [datum.name, selected?.[datum.name] ?? true])))
    }
  }, [option, props])

  const chart = (
    <Echarts
      ariaLabel={props.ariaLabel}
      className={props.className}
      hoverLegendSeries={props.type !== 'pie' && props.sortLegendOnHover ? props.series : undefined}
      chartInstanceRef={props.type === 'pie' ? instanceRef : undefined}
      loading={props.loading}
      loadingColor={theme.colors[0] ?? theme.mutedForeground}
      loadingLabel={props.loadingLabel}
      loadingTextColor={theme.mutedForeground}
      onClick={props.onDataPointClick}
      onLegendAllDeselectedChange={props.type === 'pie' ? setLegendAllDeselected : undefined}
      onLegendSelectionChange={props.type === 'pie' ? setLegendSelection : undefined}
      onTimelineChange={props.type === 'pie' ? props.onTimelineChange : undefined}
      option={option}
      timelineIndex={props.type === 'pie' ? props.timeline?.currentIndex : undefined}
    />
  )

  if (props.type !== 'pie') return chart

  return (
    <div className="relative">
      {chart}
      {legendAllDeselected && (
        <div
          role="status"
          className="pointer-events-none absolute inset-0 flex items-center justify-center pb-8 text-sm text-muted-foreground">
          {props.emptyLabel ?? 'No categories selected'}
        </div>
      )}
      <div role="group" aria-label={props.legendLabel ?? 'Chart legend'}>
        {legendCategoryNames(props.data).map((name) => {
          const selected = legendSelection[name] !== false
          return (
            <button
              key={name}
              type="button"
              aria-pressed={selected}
              onClick={() => instanceRef.current?.dispatchAction({ type: 'legendToggleSelect', name })}
              className={cn(
                'absolute top-2 -left-[9999px] z-10 rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground shadow-sm focus:left-2 focus:outline-2',
                !selected && 'line-through opacity-60'
              )}>
              {name}
            </button>
          )
        })}
      </div>
    </div>
  )
}
