import type { PieChartDatum, PieChartProps } from '../types'

type LegendProps = Pick<PieChartProps, 'data' | 'timeline' | 'unnamedCategoryLabel'>

/** Use the same non-empty ECharts name for all unnamed slices across timeline frames. */
export function pieLegendCategories({ data, timeline, unnamedCategoryLabel }: LegendProps) {
  const names = new Set(data.map(({ name }) => name))
  for (const frame of timeline?.frames ?? []) {
    for (const { name } of frame.data) names.add(name)
  }
  const label = unnamedCategoryLabel?.trim() || 'Unnamed'
  let unnamed = label
  for (let suffix = 2; names.has(unnamed); suffix++) unnamed = `${label} (${suffix})`

  const nameFor = (name: string) => (name.trim() ? name : unnamed)
  const normalize = (slices: PieChartDatum[]) =>
    slices.map((slice) => {
      const name = nameFor(slice.name)
      return name === slice.name ? slice : { ...slice, name }
    })

  return { nameFor, normalize }
}
