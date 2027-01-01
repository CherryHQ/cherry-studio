import { RotateCcw } from 'lucide-react'
import { type ReactNode, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, InfoTooltip, Slider } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

import { ClickableIconTooltip } from '../ClickableIconTooltip'

interface PanelProps {
  readonly title: string
  readonly hint?: string
  /** Opposite the title. */
  readonly action?: ReactNode
  readonly children: ReactNode
}

/** Settings that belong together. */
export function SettingPanel({ title, hint, action, children }: PanelProps) {
  return (
    <section aria-label={title} className="min-w-0 rounded-xl border border-border-subtle p-4">
      <div className={cn('mb-3 flex items-center gap-3', Boolean(action) && 'min-h-8')}>
        <h2 className="flex items-center gap-1.5 text-sm font-medium">
          {title}
          {hint && <ClickableIconTooltip icon={InfoTooltip} content={hint} />}
        </h2>
        {action && <div className="ml-auto shrink-0">{action}</div>}
      </div>
      {children}
    </section>
  )
}

interface Props {
  readonly label: string
  /** Its explanation, behind an icon. */
  readonly hint?: string
  /** Absent while the setting has its default. */
  readonly onReset?: () => void
  readonly children: ReactNode
}

const CONTROL = '[role=slider], [role=radio][aria-checked=true], input:checked'

/** One setting: its name, a way back to the default once it was changed, and its control. */
export function Setting({ label, hint, onReset, children }: Props) {
  const { t } = useTranslation()
  const control = useRef<HTMLDivElement>(null)
  return (
    <div className="flex min-h-9 items-center gap-3">
      <span className="flex min-w-0 items-center gap-1.5 text-sm">
        {label}
        {hint && <ClickableIconTooltip icon={InfoTooltip} content={hint} />}
      </span>
      <div className="ml-auto flex shrink-0 items-center gap-1">
        {onReset && (
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground hover:text-foreground"
            aria-label={t('interpretation.settings.reset', { name: label })}
            title={t('interpretation.settings.reset', { name: label })}
            onClick={() => {
              onReset()
              // This button goes away, so the keyboard continues at the control.
              const { current } = control
              ;(current?.querySelector<HTMLElement>(CONTROL) ?? current?.querySelector('input'))?.focus()
            }}>
            <RotateCcw className="size-3.5" />
          </Button>
        )}
        <div ref={control}>{children}</div>
      </div>
    </div>
  )
}

interface SliderProps {
  readonly label: string
  readonly unit?: string
  readonly min: number
  readonly max: number
  readonly step?: number
  readonly value: number
  readonly onPreview: (value: number) => void
  readonly onSave: (value: number) => void
}

/** Shows its effect while it moves and saves once, on release. */
export function SettingSlider({ label, unit = '', min, max, step, value, onPreview, onSave }: SliderProps) {
  return (
    <div className="flex w-44 items-center gap-3">
      <Slider
        size="sm"
        className="min-w-0 flex-1"
        min={min}
        max={max}
        step={step}
        value={[value]}
        getThumbAriaLabel={() => label}
        getThumbAriaValueText={(shown) => `${shown}${unit}`}
        onValueChange={([next]) => onPreview(next)}
        onValueCommit={([next]) => onSave(next)}
      />
      <span className="w-10 shrink-0 text-right text-xs text-muted-foreground tabular-nums">{`${value}${unit}`}</span>
    </div>
  )
}
