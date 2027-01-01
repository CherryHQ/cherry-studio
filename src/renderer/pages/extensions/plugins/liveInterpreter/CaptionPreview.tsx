import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { AudioMark } from '@renderer/components/interpretation/AudioMark'
import { CaptionFlow } from '@renderer/components/interpretation/CaptionFlow'
import { type CaptionLook, captionMetrics, captionStyle } from '@renderer/components/interpretation/captionStyle'
import type { InterpretationEngineIdentity } from '@shared/ai/interpretation'
import type { InterpretationLanguagePair } from '@shared/data/preference/preferenceTypes'

import { sampleCaptions, STILL_MS } from './sampleCaptions'

const TICK_MS = 120

/** A short conversation that keeps going, in the languages people chose. */
export function useSampleCaptions(pair: InterpretationLanguagePair) {
  const [elapsedMs, setElapsedMs] = useState(0)

  useEffect(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setElapsedMs(STILL_MS)
      return
    }
    const startedAt = performance.now()
    const timer = setInterval(() => setElapsedMs(performance.now() - startedAt), TICK_MS)
    return () => clearInterval(timer)
  }, [])

  return useMemo(() => sampleCaptions(pair, elapsedMs), [pair, elapsedMs])
}

interface CaptionBoxProps {
  readonly look: CaptionLook
  readonly pair: InterpretationLanguagePair
  readonly scale: number
}

/** The captions as the caption window draws them, made smaller. */
export function CaptionBox({ look, pair, scale }: CaptionBoxProps) {
  const style = useMemo(() => captionStyle(look), [look])
  const metrics = useMemo(() => captionMetrics(look), [look])
  const segments = useSampleCaptions(pair)
  const height = metrics.height + 2 * metrics.paddingY

  return (
    <div className="relative" style={{ height: height * scale }}>
      <div
        className="absolute top-0 left-0 origin-top-left rounded-xl"
        style={{
          width: `${100 / scale}%`,
          transform: `scale(${scale})`,
          background: style.background,
          padding: `${metrics.paddingY}px ${metrics.paddingX}px`
        }}>
        {/* Another conversation begins when the languages change. */}
        <CaptionFlow
          key={`${pair.first}-${pair.second}-${pair.twoWay}`}
          segments={segments}
          style={style}
          metrics={metrics}
        />
      </div>
    </div>
  )
}

const ROOM = 152
/** Of the mark above the captions. */
const MARK_ROOM = 28

/** The captions over an empty background, for the first page. */
export function CaptionPreview({
  look,
  pair,
  engine
}: Omit<CaptionBoxProps, 'scale'> & { readonly engine?: InterpretationEngineIdentity }) {
  const { t } = useTranslation()
  const { height, paddingY } = captionMetrics(look)
  const marked = engine?.kind === 'cloud'
  const scale = Math.min(1, (marked ? ROOM - MARK_ROOM : ROOM) / (height + 2 * paddingY))

  return (
    <div
      role="img"
      aria-label={t('interpretation.settings.preview')}
      className="flex h-48 items-end justify-center rounded-xl border border-border-subtle bg-linear-to-b from-muted to-secondary px-5 pb-5">
      <div className="w-full max-w-176">
        {marked && (
          <div className="mb-1 flex justify-end">
            <AudioMark engine={engine} />
          </div>
        )}
        <CaptionBox look={look} pair={pair} scale={scale} />
      </div>
    </div>
  )
}
