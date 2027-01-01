import { X } from 'lucide-react'
import { type ReactNode, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip } from '@cherrystudio/ui'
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

function DictationDiscardButton({
  discardLauncher,
  inputAdapter
}: {
  discardLauncher: NonNullable<ReturnType<typeof useComposerDictation>['discardLauncher']>
  inputAdapter?: QuickPanelInputAdapter
}) {
  const quickPanel = useQuickPanel()
  return (
    <Tooltip content={discardLauncher.label}>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className={cn(COMPOSER_SEND_ACCESSORY_BUTTON_CLASS, '-mx-0.5 size-5')}
        aria-label={typeof discardLauncher.label === 'string' ? discardLauncher.label : undefined}
        onClick={() => discardLauncher.action?.({ quickPanel, source: 'root-panel', inputAdapter })}>
        <X className="size-3.5" />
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

  // Minimal mode shows the transcript in the editor or the tooltip instead.
  const transcript = minimalHome ? undefined : snapshot.transcript
  const caption = snapshot.transcriptInTarget ? undefined : transcript
  const elapsed = capturing ? launcher.suffix : undefined
  const hasFeedback = Boolean(caption || elapsed || discardLauncher)

  const action = (
    <Tooltip
      isOpen={minimalHome ? tooltipOpen : undefined}
      onOpenChange={minimalHome ? (open) => setTooltipOpen(open && tooltipIntent.current) : undefined}
      className={minimalHome && capturing ? 'data-[state=closed]:hidden' : undefined}
      sideOffset={hasFeedback ? 28 : undefined}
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
            ? 'rounded-full align-top focus-visible:inset-ring-1 focus-visible:inset-ring-ring'
            : cn(
                COMPOSER_SEND_ACCESSORY_BUTTON_CLASS,
                minimalHome && 'size-7 align-top text-foreground!',
                '[&>svg]:!size-4.5'
              )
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

  return (
    <div className="flex shrink-0 justify-end">
      {/* The composer shows the transcript at the caret; keep this one for assistive technology only. */}
      {transcript && !caption && <DictationTranscript transcript={transcript} className="sr-only" live />}
      {hasFeedback && (
        // Out of the flow, above the button: feedback that took room here pushed the model selector aside.
        <div
          data-slot="dictation-feedback"
          className="absolute z-1 flex min-w-7.5 -translate-y-full items-center justify-center gap-1.5 self-start rounded-full border border-border bg-popover px-1.5 text-xs whitespace-nowrap text-muted-foreground tabular-nums">
          {caption && <DictationTranscript transcript={caption} className="max-w-64 text-foreground" live />}
          {elapsed && <span>{elapsed}</span>}
          {discardLauncher && <DictationDiscardButton discardLauncher={discardLauncher} inputAdapter={inputAdapter} />}
        </div>
      )}
      {action}
    </div>
  )
}
