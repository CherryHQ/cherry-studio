import { X } from 'lucide-react'
import { useRef, useState } from 'react'
import type { ChangeEvent, FocusEvent } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Input } from '@cherrystudio/ui'

export const toTimeOfDay = (minutes: number | null | undefined): string =>
  minutes == null ? '' : `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`

/** Parses a `type="time"` value into minutes after midnight; null while incomplete or out of range. */
export const fromTimeOfDay = (value: string): number | null => {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value)
  if (!match) return null
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (hours > 23 || minutes > 59) return null
  return hours * 60 + minutes
}

interface TimeOfDayInputProps {
  value: number | null
  onChange: (minutes: number | null) => void
  disabled?: boolean
  'aria-label': string
}

/**
 * Time-of-day field backed by `<Input type="time">` with explicit clear support.
 *
 * Native segmented time inputs report `value === ''` with `validity.badInput === true` when only
 * one segment is cleared. Preserving the stored value and resetting the DOM value on blur avoids
 * both silent data loss and Chromium's blank-segment visual glitch.
 */
export function TimeOfDayInput({ value, onChange, disabled, 'aria-label': ariaLabel }: TimeOfDayInputProps) {
  const { t } = useTranslation()
  const [draft, setDraft] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const formatted = toTimeOfDay(value)

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    const raw = event.target.value
    const minutes = fromTimeOfDay(raw)
    if (minutes !== null) {
      setDraft(null)
      if (minutes !== value) onChange(minutes)
      return
    }
    setDraft(raw)
  }

  const handleBlur = (event: FocusEvent<HTMLInputElement>) => {
    const target = event.target
    const cleared = target.value === '' && !target.validity?.badInput
    setDraft(null)
    if (cleared && value !== null) {
      onChange(null)
      return
    }
    // Force the native segmented shadow DOM back to the committed time after an incomplete edit.
    if (inputRef.current && (inputRef.current.value !== formatted || target.validity?.badInput)) {
      inputRef.current.value = formatted
    }
  }

  const handleClear = () => {
    setDraft(null)
    if (inputRef.current) {
      inputRef.current.value = ''
    }
    if (value !== null) {
      onChange(null)
    }
  }

  return (
    <div className="ml-auto flex items-center gap-1.5">
      <Input
        ref={inputRef}
        type="time"
        aria-label={ariaLabel}
        value={draft ?? formatted}
        disabled={disabled}
        onChange={handleChange}
        onBlur={handleBlur}
        className="h-8 w-[124px] font-mono tabular-nums"
      />
      {value !== null && !disabled && (
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="size-8"
          aria-label={t('common.clear')}
          onClick={handleClear}>
          <X size={14} />
        </Button>
      )}
    </div>
  )
}
