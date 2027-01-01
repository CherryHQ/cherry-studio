import type { ReactNode } from 'react'

import { RadioDot } from './RadioDot'

export interface DeviceOptionProps {
  /** Shared by the options of one list. */
  readonly group: string
  readonly name: string
  readonly checked: boolean
  /** Absent for a device that is not there. */
  readonly onChoose?: () => void
  readonly children?: ReactNode
}

/** One microphone or output in a list of them. */
export function DeviceOption({ group, name, checked, onChoose, children }: DeviceOptionProps) {
  return (
    <label className="group relative flex min-h-9 cursor-pointer items-center gap-3 rounded-lg px-2 has-checked:bg-accent has-focus-visible:ring-[3px] has-focus-visible:ring-ring/50">
      <input
        type="radio"
        name={group}
        className="sr-only"
        aria-label={name}
        checked={checked}
        onChange={() => onChoose?.()}
      />
      <RadioDot />
      <span className="min-w-0 flex-1 py-1.5 text-sm wrap-anywhere">{name}</span>
      {children}
    </label>
  )
}
