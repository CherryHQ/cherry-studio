export type ChartValue = number | null

interface ChartAxisOption {
  axisLabel?: {
    formatter?: (value: number) => string
    show?: boolean
  }
  axisPointer?: {
    type?: 'line' | 'shadow'
  }
  minInterval?: number
}

interface ChartGridOption {
  bottom?: number
  containLabel?: boolean
  left?: number
  right?: number
  top?: number
}

interface ChartTooltipOptionExtension {
  tooltip?: {
    valueFormatter?: (value: unknown) => string
  }
}

interface ChartLegendOptionExtension {
  legend?: {
    formatter?: (name: string) => string
  }
}

export interface CartesianChartOptionExtension extends ChartTooltipOptionExtension, ChartLegendOptionExtension {
  grid?: ChartGridOption
  xAxis?: ChartAxisOption
  yAxis?: ChartAxisOption
}

export interface ChartClickParams {
  seriesIndex?: number
  seriesId?: string
  dataIndex: number
  name?: string
  timelineIndex?: number
}

interface ChartPropsBase {
  ariaLabel: string
  className?: string
  loading?: boolean
  loadingLabel?: string
  onDataPointClick?: (params: ChartClickParams) => void
  onTimelineChange?: (currentIndex: number) => void
}

interface CartesianChartSeries {
  id?: string
  name?: string
  values: ChartValue[]
}

export interface CartesianChartProps extends ChartPropsBase {
  type: 'bar' | 'line'
  categories: Array<number | string>
  series: CartesianChartSeries[]
  barWidth?: number
  horizontal?: boolean
  option?: CartesianChartOptionExtension
  sortLegendOnHover?: boolean
  stack?: string
  visibleCategoryCount?: number
}

export interface PieChartDatum {
  name: string
  value: number
}

export interface PieChartTimelineFrame {
  label: string
  data: PieChartDatum[]
}

export interface PieChartProps extends ChartPropsBase {
  type: 'pie'
  data: PieChartDatum[]
  /** Shown in place of the chart when every legend category is deselected. */
  emptyLabel?: string
  /** Replaces the canvas legend with a scrollable list of category toggles. */
  externalLegend?: {
    label: string
    entries: ReadonlyArray<{ id: string; name: string }>
  }
  option?: ChartTooltipOptionExtension & ChartLegendOptionExtension
  timeline?: {
    currentIndex: number
    frames: PieChartTimelineFrame[]
  }
}

export type ChartProps = CartesianChartProps | PieChartProps
