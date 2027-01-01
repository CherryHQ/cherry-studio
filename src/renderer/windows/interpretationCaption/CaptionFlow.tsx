import {
  type CSSProperties,
  type FC,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import { cn } from '@renderer/utils/style'
import type { CaptionSegment, CaptionSpeaker } from '@shared/ai/interpretation'

import {
  advanceStage,
  type CaptionSide,
  type CaptionStage,
  openStage,
  type PlacedGroup,
  relayStage,
  type StageLayout
} from './captionStage'
import type { CaptionMetrics, CaptionStyle } from './captionStyle'

const SIDES: readonly CaptionSide[] = ['source', 'translation']
/** Only tell speakers apart faster; the label beside the dot says who it is. */
const SPEAKER_DOTS = ['bg-chart-4', 'bg-chart-2', 'bg-chart-1', 'bg-chart-5']
/** `top` and `height` move in step, so a new line of the original does not shake the translation below it. */
const MOVING = 'duration-200 ease-out motion-reduce:transition-none'

interface CaptionFlowProps {
  readonly segments: readonly CaptionSegment[]
  readonly style: CaptionStyle
  readonly metrics: CaptionMetrics
}

/** The captions of one session. Mount a new one for each session. */
export const CaptionFlow: FC<CaptionFlowProps> = ({ segments, style, metrics }) => {
  const { t } = useTranslation()
  const speakers = useMemo(() => listSpeakers(segments), [segments])
  const { ruler, countLines, width } = useLineCounter(metrics)
  const { groups, leaving, still } = useCaptionStage(segments, metrics, countLines, `${width}`)

  return (
    <div
      className="relative"
      style={{
        height: metrics.height,
        paddingLeft: speakers.size ? metrics.labelWidth : 0,
        opacity: style.textOpacity,
        textShadow: style.textShadow
      }}>
      <div className="relative" ref={ruler}>
        {SIDES.map((side) => (
          <p
            key={side}
            aria-hidden="true"
            className="invisible absolute inset-x-0"
            style={textStyle(side, style, metrics)}
          />
        ))}
      </div>
      <ol
        aria-label={t('interpretation.caption.captions')}
        className="absolute inset-0 overflow-hidden"
        style={{ '--caption-height': `${metrics.height}px` } as CSSProperties}>
        {[...leaving, ...groups].map((group) => (
          <CaptionGroup
            key={group.segment.id}
            group={group}
            leaving={'leftAt' in group}
            past={group !== groups.at(-1) && group.completeAt !== undefined}
            still={still}
            speaker={group.segment.speaker && speakers.get(group.segment.speaker.id)}
            labelled={speakers.size > 0}
            style={style}
            metrics={metrics}
          />
        ))}
      </ol>
    </div>
  )
}

interface CaptionGroupProps extends Omit<CaptionFlowProps, 'segments'> {
  readonly group: PlacedGroup
  readonly leaving: boolean
  readonly past: boolean
  readonly still: boolean
  readonly speaker?: ListedSpeaker
  readonly labelled: boolean
}

const CaptionGroup: FC<CaptionGroupProps> = ({ group, leaving, past, still, speaker, labelled, style, metrics }) => {
  return (
    <li
      aria-hidden={leaving || undefined}
      className={cn(
        'absolute inset-x-0 top-(--caption-y) flex',
        !still && ['transition-[top,opacity] starting:top-(--caption-height)', MOVING],
        past && !style.faint && 'opacity-80',
        leaving && 'opacity-0'
      )}
      style={{ '--caption-y': `${group.y}px` } as CSSProperties}>
      {labelled && (
        <SpeakerLabel
          speaker={speaker}
          still={still}
          lineHeight={metrics.lineHeight[group.lines.source ? 'source' : 'translation']}
          style={style}
          metrics={metrics}
        />
      )}
      <div className="min-w-0 flex-1">
        {SIDES.map((side) => {
          const lineHeight = metrics.lineHeight[side]
          if (!lineHeight) return null
          const { lang, settled, tentative } = group.segment[side]
          const hiddenLines = Math.max(0, group.textLines[side] - group.lines[side])
          return (
            <div
              key={side}
              className={cn('overflow-hidden', !still && ['transition-[height]', MOVING])}
              style={{ height: group.lines[side] * lineHeight }}>
              <p
                lang={lang}
                className={cn(!still && ['transition-transform', MOVING])}
                style={{ ...textStyle(side, style, metrics), transform: `translateY(${-hiddenLines * lineHeight}px)` }}>
                {settled}
                {tentative && (
                  <span className={style.faint ? 'underline decoration-dotted underline-offset-4' : 'opacity-70'}>
                    {tentative}
                  </span>
                )}
              </p>
            </div>
          )
        })}
      </div>
    </li>
  )
}

interface SpeakerLabelProps extends Pick<CaptionGroupProps, 'speaker' | 'still' | 'style' | 'metrics'> {
  /** Of the line it stands beside. */
  readonly lineHeight: number
}

const SpeakerLabel: FC<SpeakerLabelProps> = ({ speaker, still, lineHeight, style, metrics }) => {
  const { t } = useTranslation()
  return (
    <div
      className={cn('flex shrink-0 items-center gap-1.5 pr-2', !still && ['transition-[height]', MOVING])}
      style={{
        width: metrics.labelWidth,
        height: lineHeight,
        fontSize: metrics.labelSize,
        color: style.sourceColor
      }}>
      {speaker && (
        <>
          <span
            aria-hidden="true"
            className={cn('size-1.5 shrink-0 rounded-full', SPEAKER_DOTS[(speaker.number - 1) % SPEAKER_DOTS.length])}
          />
          <span className="truncate">
            {!speaker.name
              ? t('interpretation.caption.speaker', { number: speaker.number })
              : speaker.match === 'unsure'
                ? t('interpretation.caption.speaker_unsure', { name: speaker.name })
                : speaker.name}
          </span>
        </>
      )}
    </div>
  )
}

type ListedSpeaker = CaptionSpeaker & { readonly number: number }

/** Speakers in the order they were first heard, with what is known about each by now. */
function listSpeakers(segments: readonly CaptionSegment[]): ReadonlyMap<string, ListedSpeaker> {
  const speakers = new Map<string, ListedSpeaker>()
  for (const { speaker } of segments) {
    if (speaker) speakers.set(speaker.id, { ...speaker, number: speakers.get(speaker.id)?.number ?? speakers.size + 1 })
  }
  return speakers
}

function textStyle(side: CaptionSide, style: CaptionStyle, metrics: CaptionMetrics): CSSProperties {
  return {
    fontSize: metrics.fontSize[side],
    lineHeight: `${metrics.lineHeight[side]}px`,
    // The original takes the place of the translation when it stands alone.
    ...(side === 'translation' || !metrics.lineHeight.translation
      ? { fontWeight: 600, color: style.color }
      : { fontWeight: 400, color: style.sourceColor }),
    overflowWrap: 'anywhere'
  }
}

/** Counts lines with an invisible copy of each paragraph, before the text is shown. */
function useLineCounter(metrics: CaptionMetrics) {
  const ruler = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)

  useLayoutEffect(() => {
    const element = ruler.current!
    const observer = new ResizeObserver(() => setWidth(element.clientWidth))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const countLines: StageLayout['countLines'] = (side, { lang, settled, tentative }) => {
    const paragraph = ruler.current!.children[SIDES.indexOf(side)] as HTMLElement
    paragraph.lang = lang
    paragraph.textContent = settled + tentative
    return Math.round(paragraph.offsetHeight / metrics.lineHeight[side])
  }
  return { ruler, countLines, width }
}

function useCaptionStage(
  segments: readonly CaptionSegment[],
  metrics: CaptionMetrics,
  countLines: StageLayout['countLines'],
  width: string
) {
  const layoutKey = `${JSON.stringify(metrics)}${width}`
  const sides = SIDES.filter((side) => metrics.lineHeight[side]).join()
  const latest = useRef<{ stage: CaptionStage; layoutKey: string; sides: string }>(undefined)
  const [shown, setShown] = useState<{ stage: CaptionStage; still: boolean }>()

  const update = useEffectEvent(() => {
    const now = performance.now()
    const layout = { ...metrics, countLines }
    const { current } = latest
    const still = current?.layoutKey !== layoutKey
    // Another side has text of its own, also in what has been left out so far.
    const laid =
      current?.sides !== sides
        ? openStage(segments, layout, now)
        : still
          ? relayStage(current.stage, layout)
          : current.stage
    const stage = advanceStage(laid, segments, layout, now)
    latest.current = { stage, layoutKey, sides }
    setShown({ stage, still })
  })

  useLayoutEffect(() => update(), [segments, layoutKey])

  useEffect(() => {
    if (shown?.stage.wakeAt === undefined) return
    const timer = setTimeout(() => update(), Math.max(0, shown.stage.wakeAt - performance.now()))
    return () => clearTimeout(timer)
  }, [shown])

  return { groups: shown?.stage.groups ?? [], leaving: shown?.stage.leaving ?? [], still: shown?.still ?? true }
}
