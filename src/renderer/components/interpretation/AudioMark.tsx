import { Cloud, CloudOff } from 'lucide-react'
import type { FC } from 'react'
import { useTranslation } from 'react-i18next'

import { Tooltip } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'
import type { InterpretationEngineIdentity } from '@shared/ai/interpretation'

import { engineName } from './engineName'

interface AudioMarkProps {
  readonly engine: Extract<InterpretationEngineIdentity, { kind: 'cloud' }>
  /** Nothing is sent then. */
  readonly paused?: boolean
  /** Says it in a sentence, if the `@container` around it has room. Otherwise it only names who receives the audio. */
  readonly explained?: boolean
  /** Of the tooltip, which stands in for the words where there is no room for them. */
  readonly tooltipSide?: 'top' | 'bottom'
}

/**
 * Stays beside the captions for as long as audio may leave this computer. Clicks go to what is behind it. A demo
 * hears no audio, so it says that it is one. In a narrow `@container`, a pause is only a crossed-out cloud with a
 * tooltip. The name of a service always stays, because then audio is sent.
 */
export const AudioMark: FC<AudioMarkProps> = ({ engine, paused = false, explained = false, tooltipSide }) => {
  const { t } = useTranslation()
  const Icon = paused ? CloudOff : Cloud
  const sentence = paused
    ? t('interpretation.caption.audio.paused')
    : engine.demo
      ? engineName(engine, t)
      : t('interpretation.caption.audio.cloud', { service: engine.service })
  const short = paused || engine.demo ? sentence : engine.service

  return (
    <Tooltip content={sentence} placement={tooltipSide} asChild>
      <div
        className={cn(
          'pointer-events-none flex h-6 max-w-full min-w-0 items-center gap-1.5 rounded-full border border-border bg-popover px-2 text-xs text-muted-foreground',
          paused && '@max-xl:pointer-events-auto'
        )}>
        <Icon aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="sr-only">{sentence}</span>
        <span aria-hidden="true" className={cn('truncate', paused && '@max-xl:hidden')}>
          {explained ? (
            <>
              <span className="@2xl:hidden">{short}</span>
              <span className="hidden @2xl:inline">{sentence}</span>
            </>
          ) : (
            short
          )}
        </span>
      </div>
    </Tooltip>
  )
}
