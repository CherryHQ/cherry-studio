import type { FC } from 'react'
import { useTranslation } from 'react-i18next'

import { cn } from '@renderer/utils/style'

import { PULLS, useWindowWiden } from './useWindowMove'

const SIDE = 'absolute inset-y-0 flex w-3 cursor-ew-resize touch-none items-center justify-center'
/** Looks like the one on the small screen in the settings. */
const GRIP = 'h-6 w-1.5 rounded-full border border-black/30 bg-white shadow-sm'

interface CaptionSidesProps {
  /** The sides can be pulled all the same. */
  readonly grips: boolean
  /** In percent of the display. */
  readonly width: number
  readonly minWidth: number
}

/** The sides of the captions, pulled to change their width. One of them is enough for the keyboard. */
export const CaptionSides: FC<CaptionSidesProps> = ({ grips, width, minWidth }) => {
  const { t } = useTranslation()
  const left = useWindowWiden('left')
  const { onKeyDown, ...right } = useWindowWiden('right')
  const value = Math.max(width, minWidth)

  return (
    <>
      <span {...PULLS} {...left} className={cn(SIDE, 'left-0')}>
        {grips && <span aria-hidden="true" className={GRIP} />}
      </span>
      <span {...PULLS} {...right} className={cn(SIDE, 'right-0')}>
        {grips && (
          <span
            role="slider"
            tabIndex={0}
            aria-label={t('interpretation.settings.width')}
            aria-valuemin={minWidth}
            aria-valuenow={value}
            aria-valuetext={`${value}%`}
            className={GRIP}
            onKeyDown={onKeyDown}
          />
        )}
      </span>
    </>
  )
}
