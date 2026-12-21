import type { EChartsType } from 'echarts/core'
import type { RefObject } from 'react'

import { cn } from '@cherrystudio/ui/lib/utils'

interface PieLegendTogglesProps {
  label: string
  /** Every unique category name in legend order, including blank ones. */
  names: string[]
  selected: Record<string, boolean>
  instanceRef: RefObject<EChartsType | null>
}

/**
 * Keyboard controls for a pie legend. The canvas legend cannot take focus, so
 * each named category gets a button that dispatches the same action a legend
 * click does. Buttons stay off screen until focused.
 */
export function PieLegendToggles({ label, names, selected, instanceRef }: PieLegendTogglesProps) {
  const controls = names.filter((name) => name.trim() !== '')

  const focusCategory = (name: string) => {
    const chart = instanceRef.current
    if (!chart) return
    chart.dispatchAction({ type: 'highlight', seriesIndex: 0, name })
    chart.dispatchAction({ type: 'legendScroll', scrollDataIndex: names.indexOf(name) })
    chart.dispatchAction({ type: 'showTip', seriesIndex: 0, name })
  }

  const blurCategory = (name: string) => {
    const chart = instanceRef.current
    if (!chart) return
    chart.dispatchAction({ type: 'downplay', seriesIndex: 0, name })
    chart.dispatchAction({ type: 'hideTip' })
  }

  return (
    <div role="group" aria-label={label}>
      {controls.map((name) => {
        const isSelected = selected[name] !== false
        return (
          <button
            key={name}
            type="button"
            aria-pressed={isSelected}
            onClick={() => instanceRef.current?.dispatchAction({ type: 'legendToggleSelect', name })}
            onFocus={() => focusCategory(name)}
            onBlur={() => blurCategory(name)}
            className={cn(
              'absolute top-2 -left-[9999px] z-10 rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground shadow-sm focus:left-2',
              !isSelected && 'line-through opacity-60'
            )}>
            {name}
          </button>
        )
      })}
    </div>
  )
}
