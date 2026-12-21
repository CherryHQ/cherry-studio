import { AriaComponent } from 'echarts/components'
import type { EChartsCoreOption, EChartsType, SetOptionOpts } from 'echarts/core'
import * as echarts from 'echarts/core'
import { CanvasRenderer } from 'echarts/renderers'
import { useCallback, useEffect, useRef, useState } from 'react'

import { cn } from '@cherrystudio/ui/lib/utils'

import type { CartesianChartProps, ChartClickParams } from '../types'
import { PieLegendToggles } from './pie-legend-toggles'

echarts.use([AriaComponent, CanvasRenderer])

interface EchartsProps {
  ariaLabel: string
  className?: string
  hoverLegendSeries?: CartesianChartProps['series']
  /** When set on a pie, a keyboard toggle per category is rendered under this accessible name. */
  legendLabel?: string
  loading: boolean | undefined
  loadingColor: string
  loadingLabel: string | undefined
  loadingTextColor: string
  onClick?: (params: ChartClickParams) => void
  onLegendAllDeselectedChange?: (allDeselected: boolean) => void
  onTimelineChange?: (currentIndex: number) => void
  option: EChartsCoreOption
  timelineIndex?: number
}

interface PieLegendState {
  names: string[]
  selected: Record<string, boolean>
}

// Read from the live instance rather than the props: ECharts keeps legend
// selection across timeline frames and clears it when the legend is replaced,
// and the frame's categories can differ from the props' data.
function readPieLegend(instance: EChartsType): PieLegendState {
  const { series, legend } = instance.getOption() as {
    series?: { data?: unknown[] }[]
    legend?: { selected?: Record<string, boolean> }[]
  }
  const data = series?.[0]?.data ?? []
  const names = [
    ...new Set(
      data.flatMap((item) =>
        typeof item === 'object' && item !== null && 'name' in item && typeof item.name === 'string' ? [item.name] : []
      )
    )
  ]
  return { names, selected: legend?.[0]?.selected ?? {} }
}

function isPieLegendAllDeselected({ names, selected }: PieLegendState): boolean {
  return names.length > 0 && names.every((name) => selected[name] === false)
}

export function Echarts({
  ariaLabel,
  className,
  hoverLegendSeries,
  legendLabel,
  loading = false,
  loadingColor,
  loadingLabel,
  loadingTextColor,
  onClick,
  onLegendAllDeselectedChange,
  onTimelineChange,
  option,
  timelineIndex
}: EchartsProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const instanceRef = useRef<EChartsType | null>(null)
  const appliedOptionRef = useRef<{ option: EChartsCoreOption; settings: SetOptionOpts } | null>(null)
  const onClickRef = useRef(onClick)
  onClickRef.current = onClick
  const onTimelineChangeRef = useRef(onTimelineChange)
  onTimelineChangeRef.current = onTimelineChange
  const onLegendAllDeselectedChangeRef = useRef(onLegendAllDeselectedChange)
  onLegendAllDeselectedChangeRef.current = onLegendAllDeselectedChange
  const timelineIndexRef = useRef(timelineIndex)
  timelineIndexRef.current = timelineIndex
  const keyboardLegendRef = useRef(legendLabel !== undefined)
  keyboardLegendRef.current = legendLabel !== undefined
  const [pieLegend, setPieLegend] = useState<PieLegendState>({ names: [], selected: {} })

  const syncPieLegend = useCallback(() => {
    const instance = instanceRef.current
    if (!instance || !keyboardLegendRef.current) return
    setPieLegend(readPieLegend(instance))
  }, [])

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const instance = echarts.init(container, undefined, { renderer: 'canvas' })
    instanceRef.current = instance
    const handleClick = (params: {
      componentType?: string
      seriesIndex?: number
      seriesId?: string
      dataIndex?: number
      name?: string
    }) => {
      if (params.componentType !== 'series' || typeof params.dataIndex !== 'number') return
      onClickRef.current?.({
        seriesIndex: params.seriesIndex,
        seriesId: params.seriesId,
        dataIndex: params.dataIndex,
        name: params.name,
        timelineIndex: timelineIndexRef.current
      })
    }
    const handleTimelineChanged = (params: unknown) => {
      if (
        typeof params === 'object' &&
        params !== null &&
        'currentIndex' in params &&
        typeof params.currentIndex === 'number'
      ) {
        timelineIndexRef.current = params.currentIndex
        onTimelineChangeRef.current?.(params.currentIndex)
        onLegendAllDeselectedChangeRef.current?.(isPieLegendAllDeselected(readPieLegend(instance)))
        syncPieLegend()
      }
    }
    // Legend selection changes arrive under a different event name per action:
    // clicks dispatch legendToggleSelect (legendselectchanged), while the
    // programmatic select actions have their own events.
    const LEGEND_SELECT_EVENTS = [
      'legendselectchanged',
      'legendselected',
      'legendunselected',
      'legendselectall',
      'legendinverseselect'
    ]
    const handleLegendSelectChanged = (params: unknown) => {
      const selected =
        typeof params === 'object' && params !== null && 'selected' in params
          ? (params as { selected?: Record<string, boolean> }).selected
          : undefined
      const allDeselectedHandler = onLegendAllDeselectedChangeRef.current
      if (allDeselectedHandler) {
        const names = Object.keys(selected ?? {})
        allDeselectedHandler(names.length > 0 && names.every((name) => !selected?.[name]))
      }
      syncPieLegend()
    }
    instance.on?.('click', handleClick)
    instance.on?.('timelinechanged', handleTimelineChanged)
    for (const event of LEGEND_SELECT_EVENTS) {
      instance.on?.(event, handleLegendSelectChanged)
    }
    let hasSized = container.clientWidth > 0 && container.clientHeight > 0
    const resizeObserver = new ResizeObserver(() => {
      if (container.clientWidth === 0 || container.clientHeight === 0) return
      if (!hasSized && appliedOptionRef.current) {
        instance.setOption(appliedOptionRef.current.option, appliedOptionRef.current.settings)
      }
      hasSized = true
      instance.resize()
    })
    resizeObserver.observe(container)

    return () => {
      instance.off?.('click', handleClick)
      instance.off?.('timelinechanged', handleTimelineChanged)
      for (const event of LEGEND_SELECT_EVENTS) {
        instance.off?.(event, handleLegendSelectChanged)
      }
      resizeObserver.disconnect()
      instance.dispose()
      instanceRef.current = null
    }
  }, [syncPieLegend])

  useEffect(() => {
    const instance = instanceRef.current
    if (!instance || loading) return

    const aria = { enabled: true, label: { description: ariaLabel } }
    const nextOption: EChartsCoreOption = option.baseOption
      ? { ...option, baseOption: { ...option.baseOption, aria } }
      : { ...option, aria }
    const hasTimeline = option.baseOption !== undefined
    const settings: SetOptionOpts = {
      lazyUpdate: true,
      replaceMerge: hasTimeline
        ? ['series', 'dataZoom', 'grid', 'xAxis', 'yAxis']
        : ['series', 'dataZoom', 'timeline', 'grid', 'xAxis', 'yAxis', 'legend']
    }
    appliedOptionRef.current = { option: nextOption, settings }
    instance.setOption(nextOption, settings)
    onLegendAllDeselectedChangeRef.current?.(isPieLegendAllDeselected(readPieLegend(instance)))
    syncPieLegend()
  }, [ariaLabel, loading, option, syncPieLegend])

  useEffect(() => {
    const instance = instanceRef.current
    if (!instance || loading || !hoverLegendSeries || hoverLegendSeries.length < 2) return

    let hoveredIndex: number | undefined
    const handleAxisPointer = (event: unknown) => {
      if (!event || typeof event !== 'object' || !('axesInfo' in event) || !Array.isArray(event.axesInfo)) return
      const value: unknown = event.axesInfo[0]?.value
      const index = typeof value === 'number' ? value : undefined
      if (index === hoveredIndex) return
      hoveredIndex = index
      const data =
        index === undefined
          ? null
          : [...hoverLegendSeries]
              .sort((a, b) => (b.values[index] ?? 0) - (a.values[index] ?? 0))
              .map((series) => series.name)
      instance.setOption({ legend: { data } }, { silent: true })
    }
    instance.on('updateaxispointer', handleAxisPointer)
    return () => {
      if (instanceRef.current !== instance) return
      instance.off('updateaxispointer', handleAxisPointer)
      if (hoveredIndex !== undefined) {
        instance.setOption({ legend: { data: null } }, { silent: true })
      }
    }
  }, [hoverLegendSeries, loading])

  useEffect(() => {
    if (loading) {
      instanceRef.current?.showLoading('default', {
        color: loadingColor,
        text: loadingLabel ?? '',
        textColor: loadingTextColor,
        maskColor: 'transparent'
      })
    } else {
      instanceRef.current?.hideLoading()
    }
  }, [loading, loadingColor, loadingLabel, loadingTextColor])

  return (
    <>
      <div
        ref={containerRef}
        role="img"
        aria-busy={loading}
        aria-label={ariaLabel}
        className={cn('h-64 w-full min-w-0', className)}
      />
      {legendLabel !== undefined && (
        <PieLegendToggles
          label={legendLabel}
          names={pieLegend.names}
          selected={pieLegend.selected}
          instanceRef={instanceRef}
        />
      )}
    </>
  )
}
