import { Cloud, CloudOff } from 'lucide-react'
import type { FC } from 'react'
import { useTranslation } from 'react-i18next'

import { cn } from '@renderer/utils/style'

import { engineName } from './engineName'
import { type CloudEngine, receiverNames, receiversText } from './receivers'

interface AudioMarkProps {
  readonly engine: CloudEngine
  /** Nothing is sent then. */
  readonly paused?: boolean
  /** Says it in a sentence, if the `@container` around it has room. Otherwise it only names the receivers. */
  readonly explained?: boolean
}

/**
 * Stays beside the captions for as long as audio may leave this computer. Two receivers go below each other when there
 * is no room. Clicks go to what is behind it. A demo hears no audio, so it says that it is one.
 */
export const AudioMark: FC<AudioMarkProps> = ({ engine, paused = false, explained = false }) => {
  const { t } = useTranslation()
  const Icon = paused ? CloudOff : Cloud
  const sentence = paused
    ? t('interpretation.caption.audio.paused')
    : engine.demo
      ? engineName(engine, t)
      : receiversText(engine, t)
  const names = paused || engine.demo ? [sentence] : receiverNames(engine)
  const isLong = !paused && engine.translator !== undefined

  return (
    <div className="pointer-events-none flex min-h-6 max-w-full min-w-0 items-center gap-1.5 rounded-xl border border-border bg-popover px-2 py-0.5 text-xs text-muted-foreground">
      <Icon aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="sr-only">{sentence}</span>
      <span className={cn('flex min-w-0 flex-wrap gap-x-1', explained && (isLong ? '@4xl:hidden' : '@2xl:hidden'))}>
        {names.map((name, index) => (
          <span key={index} aria-hidden="true" className="max-w-full truncate">
            {index > 0 && '+ '}
            {name}
          </span>
        ))}
      </span>
      {explained && (
        <span
          aria-hidden="true"
          // Two names need two lines, and room for both.
          className={cn('hidden', isLong ? '@4xl:line-clamp-2 @4xl:min-w-72' : 'truncate @2xl:inline')}>
          {sentence}
        </span>
      )}
    </div>
  )
}
