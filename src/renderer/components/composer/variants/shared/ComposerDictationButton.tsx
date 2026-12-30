import { X } from 'lucide-react'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { BarVisualizer, Button, Tooltip } from '@cherrystudio/ui'
import { useDictationLauncher } from '@renderer/components/composer/tools/definitions/dictationTool'
import { type QuickPanelInputAdapter, useQuickPanel } from '@renderer/components/QuickPanel'
import { useIsMinimalHome } from '@renderer/hooks/useMinimalMode'
import { cn } from '@renderer/utils/style'

import { COMPOSER_SEND_ACCESSORY_BUTTON_CLASS } from './ComposerControlScaffolding'

export function ComposerDictationButton({
  inputAdapter,
  idleAction
}: {
  inputAdapter?: QuickPanelInputAdapter
  idleAction?: ReactNode
}) {
  const { t } = useTranslation()
  const minimalHome = useIsMinimalHome()
  const quickPanel = useQuickPanel()
  const { launcher, snapshot } = useDictationLauncher(t)
  const { label } = launcher
  const capturing = ['starting', 'recording', 'stopping', 'transcribing'].includes(snapshot.phase)
  const primaryAction = minimalHome && !launcher.active
  const discardLauncher =
    snapshot.phase === 'recorded' || snapshot.retryAvailable || snapshot.recoveryAvailable
      ? launcher.submenu?.find((item) => item.id === 'dictation:discard')
      : undefined

  if (launcher.hidden || (!capturing && idleAction != null)) return idleAction ?? null

  const status = (
    <>
      {snapshot.transcript && (
        <span
          role="status"
          className={cn('max-w-64 truncate text-sm', minimalHome && 'min-w-0')}
          title={snapshot.transcript.text}>
          {snapshot.transcript.text.slice(0, snapshot.transcript.provisionalStart)}
          <span className="text-muted-foreground">
            {snapshot.transcript.text.slice(snapshot.transcript.provisionalStart)}
          </span>
        </span>
      )}
      {capturing && (
        <BarVisualizer
          aria-hidden
          analyser={snapshot.analyser}
          state={snapshot.phase === 'recording' ? 'listening' : undefined}
          className={cn('h-5 w-16', minimalHome && 'shrink-0')}
        />
      )}
      {capturing && launcher.suffix ? (
        <span className={cn('text-xs text-muted-foreground tabular-nums', minimalHome && 'shrink-0 whitespace-nowrap')}>
          {launcher.suffix}
        </span>
      ) : null}
    </>
  )
  const action = (
    <Tooltip
      content={
        <>
          {label}
          {launcher.description ? <div role="status">{launcher.description}</div> : null}
        </>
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
        onClick={() => launcher.action?.({ quickPanel, source: 'root-panel', inputAdapter })}>
        {launcher.icon}
      </Button>
    </Tooltip>
  )
  const discardAction = discardLauncher && (
    <Tooltip content={discardLauncher.label}>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className={COMPOSER_SEND_ACCESSORY_BUTTON_CLASS}
        aria-label={typeof discardLauncher.label === 'string' ? discardLauncher.label : undefined}
        onClick={() => discardLauncher.action?.({ quickPanel, source: 'root-panel', inputAdapter })}>
        <X className="size-4" />
      </Button>
    </Tooltip>
  )

  if (minimalHome) {
    return (
      <div className="relative flex shrink-0 items-center">
        {action}
        {/* Keep recording feedback out of the editor’s size and line-wrap calculations. */}
        {(capturing || discardAction) && (
          <div className="absolute end-0 bottom-full z-10 mb-2.5 flex w-max max-w-[calc(100vw-3rem)] items-center gap-1.5 rounded-full border border-border bg-popover px-3 py-1">
            {status}
            {discardAction}
          </div>
        )}
      </div>
    )
  }

  return (
    <div
      className={
        capturing
          ? 'flex shrink-0 items-center gap-1.5 rounded-full border border-border bg-popover py-0.5 pr-0.5 pl-3'
          : 'flex shrink-0 items-center gap-1.5'
      }>
      {status}
      {action}
      {discardAction}
    </div>
  )
}
