import type { FC } from 'react'
import { useTranslation } from 'react-i18next'

import { cn } from '@renderer/utils/style'

import { PULLS, useWindowWiden } from './useWindowMove'

const SIDE = 'absolute inset-y-0 flex w-3 cursor-ew-resize touch-none items-center justify-center outline-none'

interface CaptionSidesProps {
  /** They can be pulled all the same. */
  readonly visible: boolean
  /** In percent of the display. */
  readonly width: number
}

/** The sides of the captions, pulled to change their width. One of them is enough for the keyboard. */
export const CaptionSides: FC<CaptionSidesProps> = ({ visible, width }) => {
  const { t } = useTranslation()
  const left = useWindowWiden('left')
  const right = useWindowWiden('right')

  return (
    <>
      <span {...PULLS} {...left} aria-hidden="true" className={cn(SIDE, 'left-0')}>
        {visible && <Grip />}
      </span>
      <span
        {...PULLS}
        {...right}
        role="slider"
        tabIndex={0}
        aria-label={t('interpretation.settings.width')}
        aria-valuenow={width}
        aria-valuetext={`${width}%`}
        className={cn(SIDE, 'group right-0')}>
        {visible && <Grip />}
      </span>
    </>
  )
}

/** Looks like the one on the small screen in the settings. */
const Grip: FC = () => (
  <span className="h-6 w-1.5 rounded-full border border-black/30 bg-white shadow-sm group-focus-visible:ring-[3px] group-focus-visible:ring-ring/50" />
)
