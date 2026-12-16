import { Check } from 'lucide-react'
import { useReducedMotion } from 'motion/react'
import { useMemo, useState } from 'react'

import { buildCartesianChart } from './charts/build-cartesian-chart'
import { buildPieChart } from './charts/build-pie-chart'
import { Echarts } from './runtime/echarts'
import type { ChartProps } from './types'
import { useChartTheme } from './use-chart-theme'

export function Chart(props: ChartProps) {
  const theme = useChartTheme()
  const animation = !useReducedMotion()
  const externalLegend = props.type === 'pie' ? props.externalLegend : undefined
  const [hiddenIds, setHiddenIds] = useState<ReadonlySet<string>>(() => new Set())
  const legendState = useMemo(() => {
    if (!externalLegend) return undefined
    return {
      selected: Object.fromEntries(externalLegend.entries.map(({ id, name }) => [name, !hiddenIds.has(id)])),
      colors: new Map(
        externalLegend.entries.map(({ name }, index) => [
          name,
          theme.colors[index % theme.colors.length] || theme.mutedForeground
        ])
      )
    }
  }, [externalLegend, hiddenIds, theme])
  const toggleLegendEntry = (id: string) => {
    setHiddenIds((previous) => {
      const next = new Set(previous)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }
  // Memoized so a legend toggle (which only changes local state) does not
  // rebuild the option and reset the chart's legend selection.
  const option = useMemo(
    () =>
      props.type === 'pie'
        ? buildPieChart(props, animation, theme, legendState)
        : buildCartesianChart(props, animation, theme),
    [props, animation, theme, legendState]
  )
  const [legendAllDeselected, setLegendAllDeselected] = useState(false)

  // Switching legend owners must not reuse the timeline legend model.
  const chart = (
    <Echarts
      key={externalLegend ? 'external-legend' : 'canvas-legend'}
      ariaLabel={props.ariaLabel}
      className={props.className}
      hoverLegendSeries={props.type !== 'pie' && props.sortLegendOnHover ? props.series : undefined}
      loading={props.loading}
      loadingColor={theme.colors[0] ?? theme.mutedForeground}
      loadingLabel={props.loadingLabel}
      loadingTextColor={theme.mutedForeground}
      onClick={props.onDataPointClick}
      onLegendAllDeselectedChange={props.type === 'pie' && !externalLegend ? setLegendAllDeselected : undefined}
      onTimelineChange={props.type === 'pie' ? props.onTimelineChange : undefined}
      option={option}
      timelineIndex={props.type === 'pie' ? props.timeline?.currentIndex : undefined}
    />
  )

  if (props.type !== 'pie') return chart

  const showEmpty = externalLegend
    ? externalLegend.entries.length > 0 && externalLegend.entries.every(({ id }) => hiddenIds.has(id))
    : legendAllDeselected
  const plot = (
    <div className="relative">
      {chart}
      {!props.loading && showEmpty && (
        <div
          role="status"
          className="pointer-events-none absolute inset-0 flex items-center justify-center pb-8 text-sm text-muted-foreground">
          {props.emptyLabel ?? 'No categories selected'}
        </div>
      )}
    </div>
  )

  if (!externalLegend || props.loading || externalLegend.entries.length === 0) return plot

  return (
    <>
      {plot}
      <div className="border-t border-border pt-2">
        <div className="mb-1 text-sm font-medium">{externalLegend.label}</div>
        <div
          role="group"
          aria-label={externalLegend.label}
          tabIndex={0}
          className="max-h-60 overflow-x-hidden overflow-y-auto rounded-md p-1 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
          <ul className="space-y-1">
            {externalLegend.entries.map(({ id, name }) => {
              const selected = !hiddenIds.has(id)
              return (
                <li key={id}>
                  <button
                    type="button"
                    aria-pressed={selected}
                    onClick={() => toggleLegendEntry(id)}
                    className="flex w-full min-w-0 items-start gap-2 rounded-md border border-border px-2 py-1.5 text-start text-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none aria-pressed:text-foreground aria-[pressed=false]:text-muted-foreground">
                    <span
                      aria-hidden="true"
                      className="mt-[0.4em] size-2.5 shrink-0 rounded-full border"
                      style={{
                        borderColor: legendState?.colors.get(name),
                        backgroundColor: selected ? legendState?.colors.get(name) : 'transparent'
                      }}
                    />
                    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{name}</span>
                    <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center">
                      {selected && <Check className="size-3.5" />}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        </div>
      </div>
    </>
  )
}
