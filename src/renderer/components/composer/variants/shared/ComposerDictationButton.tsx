import { type ReactNode, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip } from '@cherrystudio/ui'
import { useDictationLauncher } from '@renderer/components/composer/tools/definitions/dictationTool'
import { type QuickPanelInputAdapter, useQuickPanel } from '@renderer/components/QuickPanel'
import { useIsMinimalHome } from '@renderer/hooks/useMinimalMode'
import { cn } from '@renderer/utils/style'

import { COMPOSER_SEND_ACCESSORY_BUTTON_CLASS } from './ComposerControlScaffolding'
import { DICTATION_CAPTURING_PHASES, DictationTranscript } from './ComposerDictationStatus'

function useComposerDictation() {
  const { t } = useTranslation()
  const { launcher, snapshot } = useDictationLauncher(t)
  return { launcher, snapshot, capturing: DICTATION_CAPTURING_PHASES.includes(snapshot.phase) }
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
        <span className="truncate text-muted-foreground tabular-nums">
          {launcher.description}
          {launcher.suffix && <span aria-hidden> {launcher.suffix}</span>}
        </span>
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
  const { launcher, snapshot, capturing } = useComposerDictation()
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
    <>
      {/* The words show at the caret or beside the tools; this copy is for assistive technology. */}
      {!minimalHome && snapshot.transcript && (
        <DictationTranscript transcript={snapshot.transcript} className="sr-only" live />
      )}
      {action}
    </>
  )
}
