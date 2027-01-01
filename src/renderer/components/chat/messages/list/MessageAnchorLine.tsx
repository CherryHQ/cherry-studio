import {
  type FC,
  memo,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type UIEvent as ReactUIEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import { type MessagePartRows, messagePartsAt } from '@renderer/utils/message/messagePartRows'
import { classNames } from '@renderer/utils/style'
import type { CherryMessagePart } from '@shared/data/types/message'

import { useMessageParts } from '../blocks/MessagePartsContext'
import type { AnchorMessage } from '../types'
import { scheduledRunReportTaskName } from '../utils/scheduledRunReport'

interface MessageLineProps {
  /** Topology only — see `AnchorMessage`. MessageList projects onto it so this
   * prop survives a streaming chunk unchanged and `memo` below can bail. */
  messages: readonly AnchorMessage[]
  /** Message under the viewport-top reading line; highlights its turn's tick. */
  activeMessageId?: string | null
  /** 0–1 gutter ratio controlling only the hit strip's width (8–32px). */
  railOpacity?: number
  /** Older turns exist beyond the loaded pages — fade the strip's top as a
   * "more above" hint. The mount-time value also fixes the strip's alignment
   * for the whole rail lifetime (bottom-anchored vs centred), so finishing the
   * last page load never shifts the visible ticks. */
  hasOlder?: boolean
  /** Parts for every message outside the mutable streaming tail. Passing this
   * snapshot instead of reading PartsContext here keeps the rail out of the
   * streaming render path — only the live preview leaf subscribes to chunks. */
  historyPartsByMessageId: MessagePartRows
  /** Messages that must read their current parts from PartsContext. */
  liveMessageIds: readonly string[]
  scrollToMessageId?: (messageId: string) => void
  /** Space at the bottom covered by the composer overlay; the rail stops above it. */
  bottomInset?: number
}

/** One conversation turn: a user question plus the replies that follow it. */
interface AnchorTurn {
  /** Turn start message — the scroll target. */
  anchorId: string
  userMessageId?: string
  reportRun?: AnchorMessage['reportRun']
  assistantMessageId?: string
  memberIds: string[]
}

const TICK_BASE_WIDTH = 6
/** The hovered tick leads the wave without towering over it. */
const TICK_PEAK_WIDTH = 20
/** Neighbouring ticks swell towards the peak so the wave reads as one shape. */
const TICK_WAVE_BONUS = 10
const HOVER_FALLOFF_DISTANCE = 56
/** Beyond this distance from the nearest tick, nothing is focused and no card shows. */
const FOCUS_MAX_DISTANCE = 24
/** Keep the preview card's center away from the rail's vertical edges. */
const PREVIEW_EDGE_INSET = 56
const PREVIEW_MAX_CHARS = 240
/** Below this usable height the rail is cramped, so hide it. */
const RAIL_MIN_HEIGHT_PX = 220
/** Fixed minimum gap kept above the first and below the last tick — the ticks
 * never enter this zone, and it stays put while the strip scrolls. */
const RAIL_MIN_EDGE_MARGIN_PX = 24
/** Constant spacing between ticks. It never varies with the turn count (few → a
 * centred cluster); once the ticks outgrow the rail it scrolls instead. */
const RAIL_TICK_PITCH_PX = 10
/** Length of the fade applied to whichever end still has ticks scrolled past it. */
const RAIL_FADE_PX = 44
const EMPTY_MESSAGE_PARTS: CherryMessagePart[] = []

const tickTransitionClassName =
  'transition-[width,height,background-color] duration-150 ease-[cubic-bezier(0.25,1,0.5,1)] [will-change:width]'

const MessageAnchorLine = memo(function MessageAnchorLine({
  messages,
  activeMessageId,
  railOpacity = 1,
  hasOlder = false,
  historyPartsByMessageId,
  liveMessageIds,
  scrollToMessageId,
  bottomInset = 0
}: MessageLineProps) {
  const { t } = useTranslation()
  const liveMessageIdSet = useMemo(() => new Set(liveMessageIds), [liveMessageIds])

  const wrapperRef = useRef<HTMLDivElement>(null)
  const railScrollRef = useRef<HTMLDivElement>(null)
  /** Scroll anchoring state: first-turn identity and count spot prepends and
   * appends; `pinned` says the user left the strip on the newest ticks, so
   * inset/viewport changes re-pin it (a manual scroll clears the pin). */
  const scrollAnchorRef = useRef<{
    firstId: string | null
    count: number
    entered: boolean
    pinned: boolean
    scrollTop: number
  }>({
    firstId: null,
    count: 0,
    entered: false,
    pinned: true,
    scrollTop: 0
  })
  const latestClientYRef = useRef<number | null>(null)
  const animationFrameRef = useRef<number | null>(null)
  const lastAnchorSyncKeyRef = useRef<string | null>(null)
  const hasMeasuredRailHeightRef = useRef(false)
  const lastBottomInsetRef = useRef(bottomInset)

  /** Rail height in px; drives every tick position so they never depend on DOM
   * reads. Null until the first layout measurement, so a rail genuinely
   * collapsed to zero height (a composer inset taller than the message area) is
   * told apart from an unmeasured one — only the measured kind may hide it. */
  const [railHeight, setRailHeight] = useState<number | null>(null)
  /** The rail's own scroll offset (only moves when the user wheels the rail itself). */
  const [scrollTop, setScrollTop] = useState(0)
  /** Cursor Y relative to the rail's top; null when not hovering. */
  const [mouseY, setMouseY] = useState<number | null>(null)
  /** Anchor id of the tick holding keyboard focus; shows the same preview card
   * as hover. Stored by identity, not array position: a prepended history page
   * shifts every index while React keeps the focused button by key, so an
   * index would silently point at the wrong turn (and blur would fail to
   * clear the preview, comparing the stale index against the shifted one). */
  const [keyboardAnchorId, setKeyboardAnchorId] = useState<string | null>(null)
  /** Hide the rail once its measured wrapper height is too short to be usable —
   * zero included: an inset-collapsed rail must not keep focusable ticks. */
  const tooShort = railHeight !== null && railHeight < RAIL_MIN_HEIGHT_PX
  const visible = !tooShort
  const railHeightPx = railHeight ?? 0
  // The 8px base fits the existing right padding; extra width tracks the gutter
  // so the hit strip stays outside the message content even in narrow columns.
  const hitStripWidth = 8 + Math.round(railOpacity * 24)

  const turns = useMemo<AnchorTurn[]>(() => {
    const result: AnchorTurn[] = []
    let current: AnchorTurn | null = null
    /** Whether the current turn's preview assistant sits on the active branch. */
    let assistantOnActiveBranch = false
    for (const message of messages) {
      if (message.isContextBoundary) continue
      if (message.role === 'user') {
        current = {
          anchorId: message.id,
          userMessageId: message.id,
          reportRun: message.reportRun,
          memberIds: [message.id]
        }
        assistantOnActiveBranch = false
        result.push(current)
        continue
      }
      if (!current) {
        current = { anchorId: message.id, memberIds: [] }
        assistantOnActiveBranch = false
        result.push(current)
      }
      current.memberIds.push(message.id)
      // Preview the reply the body actually renders: regenerated/multi-model
      // turns carry off-path siblings (isActiveBranch false), so prefer the
      // first active-branch assistant and fall back to the first one only when
      // no member carries the flag.
      if (message.role === 'assistant' && !assistantOnActiveBranch) {
        if (message.isActiveBranch) {
          current.assistantMessageId = message.id
          assistantOnActiveBranch = true
        } else if (!current.assistantMessageId) {
          current.assistantMessageId = message.id
        }
      }
    }
    return result
  }, [messages])

  // The focused tick's current position, re-derived on every prepend/append so
  // the preview and blur cleanup follow the turn, not a stale slot. A focused
  // anchor that left the list (branch switch) yields no keyboard focus.
  const keyboardIndex = useMemo(() => {
    if (keyboardAnchorId === null) return null
    const index = turns.findIndex((turn) => turn.anchorId === keyboardAnchorId)
    return index >= 0 ? index : null
  }, [keyboardAnchorId, turns])

  const turnIndexByMessageId = useMemo(() => {
    const map = new Map<string, number>()
    turns.forEach((turn, index) => turn.memberIds.forEach((id) => map.set(id, index)))
    return map
  }, [turns])

  const activeTurnIndex =
    activeMessageId != null ? (turnIndexByMessageId.get(activeMessageId) ?? turns.length - 1) : turns.length - 1

  // Tick geometry — CONSTANT pitch, so spacing never varies with the turn count.
  // viewport = railHeight − 2·edgeMargin (the space between the fixed margins).
  // • ticks fit      → centred within the viewport, wider margins.
  // • ticks overflow → the strip scrolls inside the fixed margins.
  // The margins live OUTSIDE the scroll area, so they never move while scrolling,
  // and every query (nearest tick, wave, card) is arithmetic against `scrollTop`.
  const geometry = useMemo(() => {
    const count = turns.length
    const viewport = Math.max(0, railHeightPx - RAIL_MIN_EDGE_MARGIN_PX * 2)
    const content = count * RAIL_TICK_PITCH_PX
    const free = Math.max(0, viewport - content)
    const padTop = free / 2
    const padBottom = free - padTop
    // Center of tick `index` in rail coordinates: fixed margin + top pad +
    // its slot, projected into the viewport by the strip's own scroll offset.
    const centerOf = (index: number) =>
      RAIL_MIN_EDGE_MARGIN_PX + padTop + index * RAIL_TICK_PITCH_PX + RAIL_TICK_PITCH_PX / 2 - scrollTop
    return { padTop, padBottom, centerOf }
  }, [turns.length, railHeightPx, scrollTop])

  // Nearest tick to the cursor, only when the cursor is genuinely near one.
  const pointerFocusedIndex = useMemo(() => {
    if (mouseY === null || turns.length === 0 || railHeightPx === 0) return null
    const raw = Math.round((mouseY - geometry.centerOf(0)) / RAIL_TICK_PITCH_PX)
    const index = Math.min(Math.max(raw, 0), turns.length - 1)
    return Math.abs(mouseY - geometry.centerOf(index)) <= FOCUS_MAX_DISTANCE ? index : null
  }, [mouseY, turns.length, railHeightPx, geometry])
  const focusedIndex = pointerFocusedIndex ?? keyboardIndex

  const flushMouseMove = useCallback(() => {
    animationFrameRef.current = null
    const wrapper = wrapperRef.current
    const clientY = latestClientYRef.current
    if (!wrapper || clientY === null) return
    setMouseY(clientY - wrapper.getBoundingClientRect().top)
  }, [])

  // Pointer moves fire far faster than paint, and each one re-renders every
  // tick — coalesce them so at most one layout read and one render happen per
  // frame, always against the latest cursor position.
  const handleMouseMove = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      latestClientYRef.current = event.clientY
      if (animationFrameRef.current !== null) return
      animationFrameRef.current = requestAnimationFrame(flushMouseMove)
    },
    [flushMouseMove]
  )

  const clearPointerState = useCallback(() => {
    latestClientYRef.current = null
    if (animationFrameRef.current !== null) {
      cancelAnimationFrame(animationFrameRef.current)
      animationFrameRef.current = null
    }
    setMouseY(null)
  }, [])

  // The rail scrolls independently of the conversation and never auto-follows
  // reading, so a tick's on-screen position is stable until the user scrolls
  // the rail itself. Mirror that offset into state so the card and wave track it.
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const ticks = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[data-message-anchor-tick]'))
    const current = ticks.indexOf(document.activeElement as HTMLElement)
    if (current < 0) return
    const next =
      event.key === 'ArrowUp'
        ? current - 1
        : event.key === 'ArrowDown'
          ? current + 1
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? ticks.length - 1
              : null
    if (next === null) return
    event.preventDefault()
    ticks[Math.min(Math.max(next, 0), ticks.length - 1)]?.focus()
  }

  const handleScroll = (event: ReactUIEvent<HTMLDivElement>) => {
    const el = event.currentTarget
    if (el.scrollHeight === 0 && el.clientHeight === 0) return
    // Recompute the pin on every scroll: a resize re-pin below only fires while
    // the strip is on the newest ticks, so deliberate positions survive.
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
    scrollAnchorRef.current.pinned = maxScroll - el.scrollTop <= 1
    scrollAnchorRef.current.scrollTop = el.scrollTop
    setScrollTop(el.scrollTop)
  }

  // Height-based hiding must clear the wave and preview before the rail returns.
  useEffect(() => {
    if (!visible) clearPointerState()
  }, [clearPointerState, visible])

  useEffect(
    () => () => {
      if (animationFrameRef.current !== null) cancelAnimationFrame(animationFrameRef.current)
    },
    []
  )

  const turnCount = turns.length
  const firstTurnId = turns[0]?.anchorId ?? null
  const hasRail = turnCount > 0

  // Track the rail height so tick geometry stays exact across window/composer
  // resizes, and hide the rail once it is too short to be usable. Layout effect
  // keyed on hasRail: messages load asynchronously, so on first run the rail is
  // often not rendered yet (wrapper null) — the effect must re-run once it
  // mounts, and measure before paint or the ticks flash top-aligned.
  useLayoutEffect(() => {
    if (!hasRail) {
      hasMeasuredRailHeightRef.current = false
      return
    }
    const wrapper = wrapperRef.current
    if (!wrapper || typeof ResizeObserver === 'undefined') return
    const update = (entries?: ResizeObserverEntry[]) => {
      hasMeasuredRailHeightRef.current = true
      const entry = entries?.[0]
      const nextHeight =
        // oxlint-disable-next-line renderer-perf/no-sync-layout-read-in-layout-effect -- Initial pre-paint rail height prevents ticks from flashing top-aligned.
        entry?.borderBoxSize?.[0]?.blockSize ?? entry?.contentRect?.height ?? wrapper.getBoundingClientRect().height
      setRailHeight(nextHeight)
    }
    if (!hasMeasuredRailHeightRef.current) {
      update()
    }
    const observer = new ResizeObserver(update)
    observer.observe(wrapper)
    return () => observer.disconnect()
  }, [hasRail])

  // Keep the strip's reading anchor stable across async page loads and
  // viewport changes:
  // • on entry, start at the bottom — the user enters at the newest turn;
  // • when older turns prepend, offset the scroll so visible ticks stay put
  //   (the browser clamp lands exactly right when the strip just overflowed);
  // • when new turns append while pinned to the bottom, stay pinned;
  // • when the rail itself resizes (composer inset growth, window resize), the
  //   same pin keeps a bottom-pinned strip on the newest ticks — otherwise the
  //   shrinking viewport clips them until a manual scroll — while a deliberate
  //   user scroll position (pin cleared by handleScroll) is left alone.
  // bottomInset is a dependency in its own right (not just via railHeight):
  // the inset commit must re-pin synchronously, because the pin's own
  // programmatic scroll event is delivered asynchronously — once the viewport
  // has already shrunk, that stale event would otherwise read as a user scroll
  // away from the bottom and clear the pin.
  useLayoutEffect(() => {
    // Wait for the initial railHeight commit so mount does not force scrollHeight reads twice.
    if (hasRail && railHeight === null && typeof ResizeObserver !== 'undefined') return undefined

    const syncKey = `${firstTurnId ?? ''}:${turnCount}:${railHeight ?? ''}:${bottomInset}`
    const bottomInsetChanged = lastBottomInsetRef.current !== bottomInset
    lastBottomInsetRef.current = bottomInset
    const viewport = Math.max(0, (railHeight ?? 0) - RAIL_MIN_EDGE_MARGIN_PX * 2)
    const overflows = railHeight === null ? true : turnCount * RAIL_TICK_PITCH_PX > viewport

    const syncAnchorScroll = () => {
      const el = railScrollRef.current
      const anchor = scrollAnchorRef.current
      if (el) {
        // oxlint-disable-next-line renderer-perf/no-sync-layout-read-in-layout-effect -- Pre-paint anchor sync must re-pin before stale async scroll events clear the pin.
        const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
        const currentScrollTop = el.scrollTop
        const baseScrollTop = anchor.entered ? anchor.scrollTop : currentScrollTop
        let target = Math.min(maxScroll, baseScrollTop)
        const added = turnCount - anchor.count
        if (!anchor.entered) {
          anchor.entered = true
          anchor.pinned = true
        } else if (added > 0 && firstTurnId !== anchor.firstId) {
          target = Math.min(maxScroll, baseScrollTop + added * RAIL_TICK_PITCH_PX)
        } else if (added > 0 && maxScroll - baseScrollTop <= added * RAIL_TICK_PITCH_PX + 1) {
          anchor.pinned = true
        }
        if (anchor.pinned) target = maxScroll
        target = Math.max(0, Math.min(maxScroll, target))
        if (target !== currentScrollTop) {
          el.scrollTop = target
        }
        anchor.scrollTop = target
        setScrollTop(target)
      }
      anchor.firstId = firstTurnId
      anchor.count = turnCount
    }

    if (lastAnchorSyncKeyRef.current === syncKey && scrollAnchorRef.current.entered) {
      if (!overflows) return undefined
      const restoreRafId = requestAnimationFrame(syncAnchorScroll)
      return () => cancelAnimationFrame(restoreRafId)
    }

    lastAnchorSyncKeyRef.current = syncKey
    // Non-overflowing strips already have maxScroll === 0; skip synchronous scrollHeight reads.
    if (hasRail && !overflows && !bottomInsetChanged && scrollAnchorRef.current.scrollTop === 0) {
      const anchor = scrollAnchorRef.current
      anchor.entered = true
      anchor.pinned = true
      anchor.scrollTop = 0
      anchor.firstId = firstTurnId
      anchor.count = turnCount
      setScrollTop(0)
      return undefined
    }

    syncAnchorScroll()
    return undefined
  }, [hasRail, firstTurnId, turnCount, railHeight, bottomInset])

  if (!hasRail) return null

  const isHovering = mouseY !== null
  const focusedTurn = focusedIndex !== null ? turns[focusedIndex] : null
  const cardTop =
    focusedIndex !== null
      ? Math.min(
          Math.max(geometry.centerOf(focusedIndex), PREVIEW_EDGE_INSET),
          Math.max(railHeightPx - PREVIEW_EDGE_INSET, PREVIEW_EDGE_INSET)
        )
      : 0

  const waveBonus = (index: number) => {
    if (mouseY === null) return 0
    const falloff = Math.max(0, 1 - Math.abs(geometry.centerOf(index) - mouseY) / HOVER_FALLOFF_DISTANCE)
    return TICK_WAVE_BONUS * falloff ** 1.5
  }

  // Fade whichever end still has ticks scrolled past it, signalling "there's
  // more" like Codex. Derived from the model — no DOM reads.
  const railViewport = Math.max(0, railHeightPx - RAIL_MIN_EDGE_MARGIN_PX * 2)
  const maxScroll = Math.max(0, turns.length * RAIL_TICK_PITCH_PX - railViewport)
  // hasOlder keeps the top fade on as a "more above" hint even at rest.
  const fadeTop = scrollTop > 1 || hasOlder
  const fadeBottom = scrollTop < maxScroll - 1
  const railMask =
    fadeTop || fadeBottom
      ? `linear-gradient(to bottom, ${fadeTop ? 'transparent' : 'black'} 0%, black ${fadeTop ? RAIL_FADE_PX : 0}px, black calc(100% - ${fadeBottom ? RAIL_FADE_PX : 0}px), ${fadeBottom ? 'transparent' : 'black'} 100%)`
      : undefined

  return (
    <div
      ref={wrapperRef}
      className={classNames(
        // Keep the tick hit strip clear of the shared overlay scrollbar.
        'group absolute top-2.5 right-4 bottom-8 z-20 select-none',
        !visible && 'pointer-events-none'
      )}
      // inert keeps the hidden rail out of the Tab order and the accessibility
      // tree — an invisible layer must not take keyboard focus.
      inert={!visible}
      role="navigation"
      aria-label={t('chat.navigation.anchor.label')}
      style={{ width: hitStripWidth, bottom: bottomInset > 0 ? `calc(2rem + ${bottomInset}px)` : undefined }}
      onMouseMove={handleMouseMove}
      onMouseLeave={clearPointerState}>
      <div
        ref={railScrollRef}
        onScroll={handleScroll}
        onKeyDown={handleKeyDown}
        className={classNames(
          // The scroll viewport is inset by the fixed edge margins (top/bottom),
          // so those margins sit OUTSIDE the scroll and never move while the strip
          // scrolls. Ticks fill the viewport (centred when few) and scroll only
          // once they overflow it. It never auto-follows the conversation.
          'absolute inset-x-0 flex flex-col items-end overflow-y-auto transition-opacity duration-150 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden'
        )}
        style={{
          top: RAIL_MIN_EDGE_MARGIN_PX,
          bottom: RAIL_MIN_EDGE_MARGIN_PX,
          // Resting ticks stay visible at every width; hover lifts the dimming.
          opacity: visible ? (isHovering ? 1 : 0.7) : 0,
          maskImage: railMask,
          WebkitMaskImage: railMask
        }}>
        <div
          className="flex w-full flex-col items-end"
          style={{ paddingTop: geometry.padTop, paddingBottom: geometry.padBottom }}>
          {turns.map((turn, index) => {
            const isActive = index === activeTurnIndex
            const isFocused = index === focusedIndex
            // The active turn is marked by color only — every tick keeps the same
            // length at rest; length changes belong to the hover wave.
            const width = isHovering
              ? isFocused
                ? TICK_PEAK_WIDTH
                : TICK_BASE_WIDTH + waveBonus(index)
              : TICK_BASE_WIDTH
            const emphasized = focusedIndex !== null ? isFocused : isActive
            return (
              <button
                key={turn.anchorId}
                type="button"
                data-message-anchor-tick
                data-active={isActive}
                aria-label={t('chat.navigation.anchor.jump_to_turn', { number: index + 1 })}
                aria-current={isActive ? 'true' : undefined}
                // Preflight already zeroes button padding/background/border, so
                // the layout classes alone keep the visuals unchanged.
                className="flex w-full shrink-0 cursor-pointer items-center justify-end rounded-sm focus-visible:outline-hidden"
                style={{ height: RAIL_TICK_PITCH_PX }}
                onFocus={() => setKeyboardAnchorId(turn.anchorId)}
                onBlur={() => setKeyboardAnchorId((current) => (current === turn.anchorId ? null : current))}
                onClick={() => scrollToMessageId?.(turn.anchorId)}>
                <div
                  className={classNames(
                    'rounded-full',
                    tickTransitionClassName,
                    isFocused ? 'h-0.5' : 'h-[1.5px]',
                    emphasized ? 'bg-foreground' : 'bg-border-strong'
                  )}
                  style={{ width }}
                />
              </button>
            )
          })}
        </div>
      </div>
      {focusedTurn && (
        <MessageAnchorPreviewCard
          turn={focusedTurn}
          top={cardTop}
          historyPartsByMessageId={historyPartsByMessageId}
          liveMessageIdSet={liveMessageIdSet}
        />
      )}
    </div>
  )
})

interface AnchorPreviewProps {
  historyPartsByMessageId: MessagePartRows
  liveMessageIdSet: ReadonlySet<string>
}

interface MessageAnchorPreviewCardProps extends AnchorPreviewProps {
  turn: AnchorTurn
  top: number
}

const USER_PREVIEW_CLASS = 'line-clamp-1 text-sm font-medium break-all text-foreground'

const MessageAnchorPreviewCard: FC<MessageAnchorPreviewCardProps> = ({ turn, top, ...preview }) => {
  const { t } = useTranslation()
  return (
    <div
      className="pointer-events-none absolute right-full z-30 flex w-max max-w-80 -translate-y-1/2 flex-col gap-1 rounded-xl border-[0.5px] border-border bg-popover p-3 text-popover-foreground shadow-lg transition-[top] duration-150 ease-[cubic-bezier(0.25,1,0.5,1)] empty:hidden"
      style={{ top }}>
      {turn.reportRun ? (
        <div className={USER_PREVIEW_CLASS}>
          {t('agent.session_delivery.scheduled_run.label')} {scheduledRunReportTaskName(turn.reportRun)}
        </div>
      ) : (
        <AnchorPreviewLine {...preview} messageId={turn.userMessageId} className={USER_PREVIEW_CLASS} />
      )}
      <AnchorPreviewLine
        {...preview}
        messageId={turn.assistantMessageId}
        className="line-clamp-2 text-sm leading-5 break-all text-muted-foreground"
      />
    </div>
  )
}

interface AnchorPreviewLineProps extends AnchorPreviewProps {
  messageId?: string
  className: string
}

const AnchorPreviewLine: FC<AnchorPreviewLineProps> = ({
  messageId,
  historyPartsByMessageId,
  liveMessageIdSet,
  className
}) => {
  if (!messageId) return null
  if (liveMessageIdSet.has(messageId)) return <LiveMessagePreview messageId={messageId} className={className} />
  return (
    <MessagePreview
      parts={messagePartsAt(historyPartsByMessageId, messageId) ?? EMPTY_MESSAGE_PARTS}
      className={className}
    />
  )
}

const LiveMessagePreview: FC<{ messageId: string; className: string }> = ({ messageId, className }) => {
  const parts = useMessageParts(messageId)
  return <MessagePreview parts={parts} className={className} />
}

const MessagePreview = memo(function MessagePreview({
  parts,
  className
}: {
  parts: CherryMessagePart[]
  className: string
}) {
  const preview = getTextPreview(parts)
  if (!preview) return null
  return <div className={className}>{preview}</div>
})

function getTextPreview(parts: CherryMessagePart[]): string {
  let preview = ''

  for (const part of parts) {
    if (part.type !== 'text') continue

    const text = part.text
    if (!/\S/.test(text)) continue

    if (preview.length > 0) {
      preview += '\n\n'
      if (preview.length >= PREVIEW_MAX_CHARS) return preview.slice(0, PREVIEW_MAX_CHARS)
    }

    preview += text.slice(0, PREVIEW_MAX_CHARS - preview.length)
    if (preview.length >= PREVIEW_MAX_CHARS) return preview
  }

  return preview
}

export default MessageAnchorLine
