import { RotateCcw } from 'lucide-react'
import { type ReactNode, type RefObject, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, InfoTooltip, SegmentedControl, type SegmentedControlProps, Slider } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

import { ClickableIconTooltip } from '../ClickableIconTooltip'

interface PanelProps {
  readonly title: string
  readonly hint?: string
  /** Absent while the setting has its default. */
  readonly onReset?: () => void
  /** Opposite the title. */
  readonly action?: ReactNode
  readonly children: ReactNode
}

/** Settings that belong together. */
export function SettingPanel({ title, hint, onReset, action, children }: PanelProps) {
  const panel = useRef<HTMLElement>(null)
  return (
    <section ref={panel} aria-label={title} className="min-w-0 rounded-xl border border-border-subtle p-4">
      <div className={cn('mb-3 flex flex-wrap items-center gap-x-3 gap-y-1', Boolean(action) && 'min-h-8')}>
        <h2 className="flex items-center gap-1.5 text-sm font-medium">
          {title}
          {hint && <ClickableIconTooltip icon={InfoTooltip} content={hint} />}
        </h2>
        {onReset && (
          <span className="-ml-2 flex">
            <ResetButton name={title} control={panel} onReset={onReset} />
          </span>
        )}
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

interface ResetProps {
  readonly name: string
  readonly control: RefObject<HTMLElement | null>
  readonly onReset: () => void
}

function ResetButton({ name, control, onReset }: ResetProps) {
  const { t } = useTranslation()
  const label = t('interpretation.settings.reset', { name })
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      // Its height must not move the page when it appears.
      className="-my-1.5 text-muted-foreground hover:text-foreground"
      aria-label={label}
      title={label}
      onClick={() => {
        onReset()
        // This button goes away, so the keyboard continues at the control.
        const { current } = control
        ;(current?.querySelector<HTMLElement>(CONTROL) ?? current?.querySelector('input'))?.focus()
      }}>
      <RotateCcw className="size-3.5" />
    </Button>
  )
}

/** One setting: its name, a way back to the default once it was changed, and its control. */
export function Setting({ label, hint, onReset, children }: Props) {
  const control = useRef<HTMLDivElement>(null)
  return (
    // Where both do not fit on one line, the control goes below its name.
    <div className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1 @max-md/settings:py-1">
      <span className="flex max-w-full items-center gap-1.5 text-sm">
        {label}
        {hint && <ClickableIconTooltip icon={InfoTooltip} content={hint} />}
      </span>
      <div className="ml-auto flex max-w-full items-center gap-1">
        {onReset && <ResetButton name={label} control={control} onReset={onReset} />}
        <div ref={control} className="flex min-w-0">
          {children}
        </div>
      </div>
    </div>
  )
}

interface SegmentsProps<TValue extends string> extends Omit<SegmentedControlProps<TValue>, 'className' | 'size'> {
  /** Takes the whole line, each choice with the same share. */
  readonly wide?: boolean
}

/** A few choices side by side. Where even a line of their own is too short, they scroll. */
export function Segments<TValue extends string>({ wide, ...props }: SegmentsProps<TValue>) {
  return (
    <SegmentedControl<TValue>
      size={wide ? 'default' : 'sm'}
      className={cn(
        'max-w-full overflow-x-auto [&_[role=radio]]:px-2 [&::-webkit-scrollbar]:hidden',
        wide && 'flex [&_[role=radio]]:flex-1 @max-md/settings:[&_[role=radio]]:text-xs'
      )}
      {...props}
    />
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
    <div className="flex w-44 min-w-0 items-center gap-3">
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
