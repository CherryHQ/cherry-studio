import { RotateCcw } from 'lucide-react'
import { type ReactNode, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, InfoTooltip, SegmentedControl, type SegmentedControlProps, Slider } from '@cherrystudio/ui'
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
      <div className={cn('mb-3 flex flex-wrap items-center gap-x-3 gap-y-1', Boolean(action) && 'min-h-8')}>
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
    // Where both do not fit on one line, the control goes below its name.
    <div className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1 @max-md/settings:py-1">
      <span className="flex max-w-full items-center gap-1.5 text-sm">
        {label}
        {hint && <ClickableIconTooltip icon={InfoTooltip} content={hint} />}
      </span>
      <div className="ml-auto flex max-w-full items-center gap-1">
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
        <div ref={control} className="flex min-w-0">
          {children}
        </div>
      </div>
    </div>
  )
}

/** A few choices side by side. Where even a line of their own is too short, they scroll. */
export function Segments<TValue extends string>(props: Omit<SegmentedControlProps<TValue>, 'className' | 'size'>) {
  return (
    <SegmentedControl<TValue>
      size="sm"
      className="max-w-full overflow-x-auto [&_[role=radio]]:px-2 [&::-webkit-scrollbar]:hidden"
      {...props}
    />
  )
}

interface SliderProps {
  readonly label: string
  readonly unit?: string
  readonly min: number
  readonly max: number
  readonly value: number
  readonly onPreview: (value: number) => void
  readonly onSave: (value: number) => void
}

/** Shows its effect while it moves and saves once, on release. */
export function SettingSlider({ label, unit = '', min, max, value, onPreview, onSave }: SliderProps) {
  return (
    <div className="flex w-44 min-w-0 items-center gap-3">
      <Slider
        size="sm"
        className="min-w-0 flex-1"
        min={min}
        max={max}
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
