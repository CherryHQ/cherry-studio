import { X } from 'lucide-react'
import { type ReactNode, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { BarVisualizer, Button, Tooltip } from '@cherrystudio/ui'
import { useDictationLauncher } from '@renderer/components/composer/tools/definitions/dictationTool'
import { type QuickPanelInputAdapter, useQuickPanel } from '@renderer/components/QuickPanel'
import { useIsMinimalHome } from '@renderer/hooks/useMinimalMode'
import { cn } from '@renderer/utils/style'

import { COMPOSER_SEND_ACCESSORY_BUTTON_CLASS } from './ComposerControlScaffolding'

type DictationPresentation = ReturnType<typeof useDictationLauncher>

function useComposerDictation() {
  const { t } = useTranslation()
  const { launcher, snapshot } = useDictationLauncher(t)
  const capturing = ['starting', 'recording', 'stopping', 'transcribing'].includes(snapshot.phase)
  const discardLauncher =
    snapshot.phase === 'recorded' || snapshot.retryAvailable || snapshot.recoveryAvailable
      ? launcher.submenu?.find((item) => item.id === 'dictation:discard')
      : undefined

  return { launcher, snapshot, capturing, discardLauncher }
}

function DictationTranscript({
  transcript,
  className,
  live
}: {
  transcript: NonNullable<DictationPresentation['snapshot']['transcript']>
  className?: string
  live?: boolean
}) {
  return (
    <span role={live ? 'status' : undefined} className={cn('truncate', className)} title={transcript.text}>
      {transcript.text.slice(0, transcript.provisionalStart)}
      <span className="text-muted-foreground">{transcript.text.slice(transcript.provisionalStart)}</span>
    </span>
  )
}

function DictationWaveform({
  snapshot,
  className
}: {
  snapshot: DictationPresentation['snapshot']
  className?: string
}) {
  return (
    <BarVisualizer
      aria-hidden
      analyser={snapshot.analyser}
      state={snapshot.phase === 'recording' ? 'listening' : undefined}
      className={cn('h-5 w-16', className)}
    />
  )
}

function DictationDiscardButton({
  discardLauncher,
  inputAdapter,
  compact
}: {
  discardLauncher: NonNullable<ReturnType<typeof useComposerDictation>['discardLauncher']>
  inputAdapter?: QuickPanelInputAdapter
  compact?: boolean
}) {
  const quickPanel = useQuickPanel()
  return (
    <Tooltip content={discardLauncher.label}>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className={cn(COMPOSER_SEND_ACCESSORY_BUTTON_CLASS, compact && 'size-7 focus-visible:outline-offset-[-2px]')}
        aria-label={typeof discardLauncher.label === 'string' ? discardLauncher.label : undefined}
        onClick={() => discardLauncher.action?.({ quickPanel, source: 'root-panel', inputAdapter })}>
        <X className="size-4" />
      </Button>
    </Tooltip>
  )
}

export function ComposerDictationPreview() {
  const { launcher, snapshot, capturing } = useComposerDictation()
  if (launcher.hidden || !capturing) return null
  // Covering the editor would hide the transcript it shows at the caret.
  if (snapshot.transcript && snapshot.transcriptInTarget)
    return <DictationTranscript transcript={snapshot.transcript} className="sr-only" live />

  return (
    <div
      role="status"
      className="pointer-events-none absolute inset-0 z-1 flex min-w-0 items-center bg-composer-surface px-2.5 text-sm text-foreground">
      {snapshot.transcript ? (
        <DictationTranscript transcript={snapshot.transcript} />
      ) : (
        <span className="truncate text-muted-foreground">{launcher.description}</span>
      )}
    </div>
  )
}

export function ComposerDictationAccessory({
  children,
  inputAdapter,
  showRecoveryActions
}: {
  children: ReactNode
  inputAdapter?: QuickPanelInputAdapter
  showRecoveryActions: boolean
}) {
  const { launcher, snapshot, capturing, discardLauncher } = useComposerDictation()
  const discard = showRecoveryActions ? discardLauncher : undefined
  const showFeedback = !launcher.hidden && (capturing || Boolean(discard))

  return (
    <div className="relative flex min-w-0 items-center">
      {/* Retain the picker’s measured footprint so voice feedback never reflows the draft. */}
      <div inert={showFeedback} className={cn('flex min-w-0 items-center', showFeedback && 'invisible')}>
        {children}
      </div>
      {showFeedback && (
        <div className="absolute inset-0 flex min-w-0 items-center justify-end gap-1.5 overflow-hidden">
          {capturing && (
            <>
              <DictationWaveform snapshot={snapshot} className="min-w-0 shrink" />
              {launcher.suffix && (
                <span className="shrink-0 text-xs whitespace-nowrap text-muted-foreground tabular-nums">
                  {launcher.suffix}
                </span>
              )}
            </>
          )}
          {discard && <DictationDiscardButton discardLauncher={discard} inputAdapter={inputAdapter} compact />}
        </div>
      )}
    </div>
  )
}

export function ComposerDictationButton({
  inputAdapter,
  idleAction
}: {
  inputAdapter?: QuickPanelInputAdapter
  idleAction?: ReactNode
}) {
  const minimalHome = useIsMinimalHome()
  const quickPanel = useQuickPanel()
  const { launcher, snapshot, capturing, discardLauncher } = useComposerDictation()
  const { label } = launcher
  const { phase } = snapshot
  const primaryAction = minimalHome && !launcher.active
  const [tooltipOpen, setTooltipOpen] = useState(false)
  const tooltipIntent = useRef(false)

  // A new action needs a fresh hover or focus, not an open request left by the previous action.
  useLayoutEffect(() => {
    if (!minimalHome) return
    tooltipIntent.current = false
    setTooltipOpen(false)
  }, [minimalHome, phase])

  const armTooltip = () => {
    tooltipIntent.current = true
  }
  const dismissTooltip = () => {
    tooltipIntent.current = false
    setTooltipOpen(false)
  }

  if (launcher.hidden || (!capturing && idleAction != null)) return idleAction ?? null

  const action = (
    <Tooltip
      isOpen={minimalHome ? tooltipOpen : undefined}
      onOpenChange={minimalHome ? (open) => setTooltipOpen(open && tooltipIntent.current) : undefined}
      className={minimalHome && capturing ? 'data-[state=closed]:hidden' : undefined}
      content={
        minimalHome && phase === 'recording' ? (
          label
        ) : (
          <>
            {label}
            {launcher.description ? <div role="status">{launcher.description}</div> : null}
            {minimalHome && idleAction != null && snapshot.transcript && (
              <DictationTranscript transcript={snapshot.transcript} className="block max-w-64" />
            )}
          </>
        )
      }>
      <Button
        type="button"
        variant={primaryAction ? 'emphasis' : 'ghost'}
        size="icon-sm"
        className={
          primaryAction
            ? 'rounded-full focus-visible:inset-ring-1 focus-visible:inset-ring-ring'
            : cn(COMPOSER_SEND_ACCESSORY_BUTTON_CLASS, minimalHome && 'size-7 text-foreground!', '[&>svg]:!size-4.5')
        }
        aria-label={typeof label === 'string' ? label : undefined}
        data-active={launcher.active || undefined}
        disabled={launcher.disabled}
        onPointerEnter={minimalHome ? armTooltip : undefined}
        onPointerLeave={minimalHome ? dismissTooltip : undefined}
        onFocus={minimalHome ? armTooltip : undefined}
        onBlur={minimalHome ? dismissTooltip : undefined}
        onClick={() => {
          if (minimalHome) dismissTooltip()
          launcher.action?.({ quickPanel, source: 'root-panel', inputAdapter })
        }}>
        {launcher.icon}
      </Button>
    </Tooltip>
  )

  if (minimalHome) return action

  return (
    <div
      className={
        capturing
          ? 'flex shrink-0 items-center gap-1.5 rounded-full border border-border bg-popover py-0.5 pr-0.5 pl-3'
          : 'flex shrink-0 items-center gap-1.5'
      }>
      {snapshot.transcript && (
        // The composer shows the transcript at the caret; keep this one for assistive technology only.
        <DictationTranscript
          transcript={snapshot.transcript}
          className={snapshot.transcriptInTarget ? 'sr-only' : 'max-w-64 text-sm'}
          live
        />
      )}
      {capturing && <DictationWaveform snapshot={snapshot} />}
      {capturing && launcher.suffix && (
        <span className="text-xs text-muted-foreground tabular-nums">{launcher.suffix}</span>
      )}
      {action}
      {discardLauncher && <DictationDiscardButton discardLauncher={discardLauncher} inputAdapter={inputAdapter} />}
    </div>
  )
}
