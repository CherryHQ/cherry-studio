import { cn } from '@renderer/utils/style'

const STEPS = 14

/** How loud one source is now, from 0 to 1. */
export function LevelMeter({ label, level }: { readonly label: string; readonly level: number }) {
  return (
    <span
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(level * 100)}
      className="flex shrink-0 gap-0.5">
      {Array.from({ length: STEPS }, (_, step) => (
        <span key={step} className={cn('h-2 w-1.5 rounded-[1px]', level * STEPS > step ? 'bg-success' : 'bg-border')} />
      ))}
    </span>
  )
}
