/**
 * Chat-behavior runtime for the message virtualizer (orchestrator).
 *
 * Composes three focused hooks:
 *
 *   - `useViewportFollowState` — the sole product-level following/reading state.
 *   - `useAutoStickToBottom` — exact live-edge reconciliation while following.
 *   - `useSmoothScrollAnimation` — explicit reading navigation only.
 *
 * At any moment exactly one product mode decides how virtualizer adjustments
 * are reconciled:
 *
 *   - 'following' — every size change converges immediately on the live edge.
 *   - 'reading' — the viewport is frozen against a semantic message anchor.
 *
 * Returning to the live bottom re-enables bottom-follow. Manual top/key
 * navigation finishes in a user-owned reading position; scroll-to-bottom
 * explicitly returns ownership to the runtime.
 */

import {
  type CSSProperties,
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefObject,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import type { VListHandle } from 'virtua'

import { getDistanceToBottom, getRealBottom, isMoreThanOneViewportFromBottom } from './scrollGeometry'
import { clampForwardedWheelDelta, findOutermostVerticalScrollContainer } from './ScrollOwnershipContext'
import { useAutoStickToBottom } from './useAutoStickToBottom'
import { useScrollPositionMemory } from './useScrollPositionMemory'
import { useSmoothScrollAnimation } from './useSmoothScrollAnimation'
import { type FollowingReason, type ReadingReason, useViewportFollowState } from './useViewportFollowState'

export interface MessageVirtualListHandle {
  scrollToBottom(): void
  scrollToTop(behavior?: ScrollBehavior): void
  scrollToKey(key: string, align?: 'start' | 'center' | 'end', behavior?: 'instant'): void
  /** Base item for adjacent navigation: the latest item while following, otherwise the current explicit target. */
  getNavigationBaseKey(): string | null
  /** Smooth-scroll `element` to the requested viewport alignment, then freeze the viewport on it. */
  scrollToElement(element: HTMLElement, align?: 'start' | 'center'): void
  /** Center an exact text range immediately, then freeze the viewport on its rendered content. */
  scrollToRange(range: Range): void
  isFollowing(): boolean
  getScrollElement(): HTMLElement | null
  getDistanceToBottom(): number
}

export interface ChatVirtualizerRuntimeOptions<T> {
  items: T[]
  getItemKey(item: T, index: number): string
  renderItem(item: T, index: number): ReactNode
  onReachTop?(): void
  hasMoreTop: boolean
  handleRef?: Ref<MessageVirtualListHandle>
  topReachOverscanItems: number
  /** Real content rendered before the virtualizer; passed to virtua as `startMargin`. */
  topPadding?: number
  /**
   * Topic id used to remember and restore this list's scroll position
   * across remounts (topic / agent-session switches). Omit to disable.
   */
  topicId?: string
  /** Padding reserved below the last message; used to restore to the bottom. */
  bottomPadding: number
  /** Stable item keys that must survive virtualization while they own live UI state. */
  keepMountedKeys?: readonly string[]
}

interface ScrollerEventHandlers {
  onWheel(event: WheelEvent): void
  /** Wired into virtua's `onScroll(offset)` callback. */
  onScroll(offset: number): void
  onScrollEnd(): void
  /** Wired into virtua's `onResize()` callback so freeze slack updates before paint. */
  onResize(): void
}

/** Data item enriched with stable identity for virtua and DOM navigation. */
export interface WrappedItem<T> {
  key: string
  value: T
  originalIndex: number
}

interface FreezeAnchor {
  /** Stable virtual item identity; resolved back to the current index after prepends. */
  itemKey: string
  /** Pixel position inside the item, used when the DOM anchor was replaced. */
  offsetInItem: number
  /** Visible semantic element (clicked control / element at viewport top), when available. */
  element: HTMLElement | null
  /** Element top relative to the scroller viewport at capture time. */
  elementViewportTop: number | null
}

interface ExplicitNavigationBase {
  instant?: boolean
  key: string
  topicId?: string
}

export interface ChatVirtualizerRuntime<T> {
  scrollerRef: RefObject<HTMLDivElement | null>
  /**
   * Ref for the inner content wrapper observed by ResizeObserver — catches
   * DOM size changes (item growth from streaming text and new items added).
   */
  contentRef: RefObject<HTMLDivElement | null>
  /** Temporary bottom slack used to preserve scrollTop when frozen content shrinks. */
  freezeSpacerRef: RefObject<HTMLDivElement | null>
  vlistHandleRef: RefObject<VListHandle | null>
  /** Wrapped items array to pass to virtua's `<Virtualizer data>`. */
  wrappedItems: WrappedItem<T>[]
  /** Render function for wrapped items. */
  wrappedRenderItem(item: WrappedItem<T>, index: number): ReactElement
  /** True only for the render where older items were prepended. */
  shift: boolean
  keepMounted: readonly number[]
  scrollerProps: ScrollerEventHandlers
  isScrollToBottomButtonVisible: boolean
  /** Enter reading mode for an explicit reading action and freeze its anchor. */
  takeUserControl(reason: ReadingReason, preferredAnchor?: Element | null): void
  scrollToBottom(behavior?: 'instant' | 'smooth'): void
  /** Navigate within the outer message scroller under the reading-mode owner. */
  scrollToElement(element: HTMLElement): void
  /** Mark a wheel that will reach this viewport through native boundary chaining. */
  notifyWheelIntent(deltaY: number): void
  /** Apply a wheel forwarded from an isolated child document under this runtime's ownership. */
  scrollByWheel(deltaY: number): boolean
  /**
   * Mark that a real user scroll input just happened. Wheel is wired through
   * `scrollerProps.onWheel`; the host calls this for pointer drags and
   * keyboard scroll commands.
   */
  markUserInput(direction?: ScrollDirection): void
  /** Keep native scrollbar ownership latched until the pointer is actually released. */
  beginScrollbarDrag(): void
  /** Finish a native scrollbar drag and anchor the viewport at its final position. */
  endScrollbarDrag(): void
  /** Arm a candidate middle-click autoscroll; freeze still holds until scroll confirms it. */
  armAutoscrollCandidate(): void
  /** Confirm a candidate via real outer-scroller movement; starts freeze suppression. */
  confirmAutoscroll(): void
  /** Dismiss any candidate or confirmed autoscroll and re-anchor the viewport. */
  dismissAutoscroll(): void
}

type ScrollDirection = 'up' | 'down' | 'none'
type PendingUserInput = { at: number; direction: ScrollDirection }
// scrollToKey animates smoothly for nearby targets but jumps instantly once the
// distance exceeds this many viewports — see the behavior choice in scrollToKey.
const LONG_JUMP_VIEWPORTS = 3
// A real scroll-intent signal (wheel, pointer drag, scroll key) seeds
// a gesture when its first scroll event arrives within this window. Once seeded,
// non-scrollbar gestures stay active until onScrollEnd, so trackpad momentum is
// not cut off by a timer. Native scrollbar drags use the pointer lifecycle below.
const USER_SCROLL_INPUT_WINDOW_MS = 250
// Middle-click autoscroll synthesizes scrollTop without wheel/pointer events.
// A middle press only arms a candidate; real outer-scroller movement must
// confirm it before freeze logic yields. Both candidate and confirmed states
// are time-bounded so a swallowed dismissal click cannot latch suppression.
const AUTOSCROLL_CANDIDATE_MS = 1500
// Must stay above virtua's 150ms scroll-end debounce: onScrollEnd settles the
// user-scroll gesture first, so this timer only has to release the autoscroll latch.
const AUTOSCROLL_IDLE_MS = 250
// While the user holds the viewport frozen, snap scrollTop back to the freeze
// anchor when a layout change drifts it by more than this. Kept above
// subpixel/rounding noise so an already-stable viewport never churns.
const FREEZE_REASSERT_TOLERANCE_PX = 2
const FREEZE_SEMANTIC_ANCHOR_SELECTOR =
  'button,[role="button"],a,input,textarea,select,h1,h2,h3,h4,h5,h6,.block-wrapper,[data-message-id],p,pre,li,table'

function getScrollDirection(delta: number): ScrollDirection {
  return delta < 0 ? 'up' : delta > 0 ? 'down' : 'none'
}

function keysMatchAt(container: readonly string[], candidate: readonly string[], offset: number): boolean {
  return candidate.every((key, index) => container[index + offset] === key)
}

interface ChatVirtualizerControllerDeps<T> {
  items: T[]
  getItemKey(item: T, index: number): string
  onReachTop?: () => void
  hasMoreTop: boolean
  topReachOverscanItems: number
  topPadding: number
  topicId?: string
  scrollerRef: RefObject<HTMLDivElement | null>
  contentRef: RefObject<HTMLDivElement | null>
  freezeSpacerRef: RefObject<HTMLDivElement | null>
  vlistHandleRef: RefObject<VListHandle | null>
  smoothScroll: ReturnType<typeof useSmoothScrollAnimation>
  viewportFollow: ReturnType<typeof useViewportFollowState>
  autoStick: ReturnType<typeof useAutoStickToBottom>
  saveScrollPosition: (immediate?: boolean) => void
  setIsScrollToBottomButtonVisible: (visible: boolean) => void
  explicitNavigationBaseRef: RefObject<ExplicitNavigationBase | null>
  bottomFollowInsetRef: RefObject<number>
}

class ChatVirtualizerController<T> {
  private readonly depsRef: RefObject<ChatVirtualizerControllerDeps<T>>
  private bottomScrollAnimating = false
  private isScrollToBottomButtonVisible = false
  // Viewport freeze anchor while the user drives. Stable item identity survives
  // history prepends; a visible DOM element preserves position through reflow
  // inside one large MessageGroup. The item-relative offset is the fallback when
  // that element is replaced or virtualized.
  private freezeAnchor: FreezeAnchor | null = null
  // Temporary bottom slack keeps the old scroll range available when a collapse
  // or late render makes content shorter while the user owns the viewport.
  private freezeSpacerHeight = 0
  private freezeBaselineScrollHeight: number | null = null
  // Pending input only starts a genuine scroll gesture when a matching scroll arrives.
  // Trackpad/keyboard motion then remains active until scrollend; a native drag has its own latch.
  private pendingUserInput: PendingUserInput | null = null
  private userScrollGesture = false
  private scrollbarDragActive = false
  private autoscrollActive = false
  private autoscrollCandidate = false
  private autoscrollCandidateTimer: ReturnType<typeof setTimeout> | null = null
  private autoscrollIdleTimer: ReturnType<typeof setTimeout> | null = null
  private autoscrollSuppressConfirm = false
  private autoscrollSuppressTimer: ReturnType<typeof setTimeout> | null = null
  private readNavigationActive = false
  private lastScrollOffset = 0
  private autoStickFrame: number | null = null

  readonly scrollerProps: ScrollerEventHandlers

  constructor(depsRef: RefObject<ChatVirtualizerControllerDeps<T>>) {
    this.depsRef = depsRef
    this.scrollerProps = {
      onWheel: (event) => this.notifyWheelIntent(event.deltaY),
      onScroll: () => this.onScroll(),
      onScrollEnd: () => this.onScrollEnd(),
      onResize: () => this.handleContentResize()
    }
  }

  private cancelBottomScroll(): void {
    const wasAnimating = this.bottomScrollAnimating
    this.bottomScrollAnimating = false
    /**
     * @quirk virtua-cancel-scroll-on-reading: Cancel Virtua's 150ms scrollToIndex retry loop via patched VirtualizerHandle.cancelScroll()
     * @why Virtua's scrollToIndex stays subscribed to UPDATE_SIZE_EVENT for 150ms (resetting on each resize) and scrollTo(scrollTop) starts a new 150ms loop instead of cancelling
     * @revisit When upstream virtua exposes VirtualizerHandle.cancelScroll()
     */
    this.depsRef.current.vlistHandleRef.current?.cancelScroll?.()
    if (!wasAnimating) return
    const scroller = this.depsRef.current.scrollerRef.current
    if (scroller) scroller.scrollTo?.({ top: scroller.scrollTop, behavior: 'instant' })
  }

  private clearAutoscrollSuppressTimer(): void {
    if (this.autoscrollSuppressTimer) {
      clearTimeout(this.autoscrollSuppressTimer)
      this.autoscrollSuppressTimer = null
    }
    this.autoscrollSuppressConfirm = false
  }

  private suppressNextAutoscrollConfirm(): void {
    this.autoscrollSuppressConfirm = true
    if (this.autoscrollSuppressTimer) {
      clearTimeout(this.autoscrollSuppressTimer)
    }
    this.autoscrollSuppressTimer = setTimeout(() => {
      this.autoscrollSuppressConfirm = false
      this.autoscrollSuppressTimer = null
    }, 50)
  }

  private isUserScrollIntentPending(direction: ScrollDirection = 'none'): boolean {
    if (this.autoscrollActive) return true
    const input = this.pendingUserInput
    if (!input) return false
    const directionMatches = input.direction === 'none' || direction === 'none' || input.direction === direction
    return performance.now() - input.at < USER_SCROLL_INPUT_WINDOW_MS && directionMatches
  }

  findDataIndexByKey = (key: string): number => {
    const { items, getItemKey } = this.depsRef.current
    for (let i = 0; i < items.length; i++) {
      if (getItemKey(items[i], i) === key) return i
    }
    return -1
  }

  getDataKeyAtIndex = (index: number): string | null => {
    const { items, getItemKey } = this.depsRef.current
    if (index < 0 || index >= items.length) return null
    return getItemKey(items[index], index)
  }

  private rememberNavigationBase(key: string, instant = false): void {
    const { scrollerRef, explicitNavigationBaseRef, topicId } = this.depsRef.current
    if (!scrollerRef.current || this.findDataIndexByKey(key) < 0) return
    explicitNavigationBaseRef.current = { key, topicId, instant }
  }

  getNavigationBaseKey = (): string | null => {
    const { viewportFollow, items, explicitNavigationBaseRef, topicId } = this.depsRef.current
    if (viewportFollow.isFollowing()) {
      return this.getDataKeyAtIndex(items.length - 1)
    }
    const base = explicitNavigationBaseRef.current
    if (!base) return null
    if (base.topicId !== topicId || this.findDataIndexByKey(base.key) < 0) {
      explicitNavigationBaseRef.current = null
      return null
    }
    return base.key
  }

  private setFreezeSpacerHeight(height: number): void {
    const next = Math.max(0, height)
    if (Math.abs(next - this.freezeSpacerHeight) <= FREEZE_REASSERT_TOLERANCE_PX) return
    this.freezeSpacerHeight = next
    this.depsRef.current.bottomFollowInsetRef.current = next
    if (this.depsRef.current.freezeSpacerRef.current) {
      this.depsRef.current.freezeSpacerRef.current.style.height = `${next}px`
    }
  }

  private getNaturalScrollHeight(): number {
    const el = this.depsRef.current.scrollerRef.current
    return el ? Math.max(el.clientHeight, el.scrollHeight - this.freezeSpacerHeight) : 0
  }

  private maintainFreezeScrollRange(): void {
    const naturalHeight = this.getNaturalScrollHeight()
    const baseline = this.freezeBaselineScrollHeight ?? naturalHeight
    this.freezeBaselineScrollHeight = baseline
    this.setFreezeSpacerHeight(Math.max(0, baseline - naturalHeight))
  }

  private clearFreeze(): void {
    this.freezeAnchor = null
    this.freezeBaselineScrollHeight = null
    this.pendingUserInput = null
    this.userScrollGesture = false
    this.setFreezeSpacerHeight(0)
  }

  private hideScrollToBottomButton(): void {
    if (!this.isScrollToBottomButtonVisible) return
    this.isScrollToBottomButtonVisible = false
    this.depsRef.current.setIsScrollToBottomButtonVisible(false)
  }

  stickToEffectiveBottom = (behavior: ScrollBehavior = 'instant'): void => {
    const { scrollerRef, vlistHandleRef, items, smoothScroll, bottomFollowInsetRef } = this.depsRef.current
    const el = scrollerRef.current
    const handle = vlistHandleRef.current
    if (!el || !handle || items.length === 0) return
    if (this.bottomScrollAnimating && behavior !== 'smooth') return
    smoothScroll.cancel()
    // Streaming updates follow the live edge through virtua's cached item offsets.
    // Measuring the scroller here would force style and layout on every mutation.
    const needsGeometry = behavior === 'smooth' || this.autoscrollCandidate || this.autoscrollActive
    if (needsGeometry) {
      const target = getRealBottom(el, bottomFollowInsetRef.current)
      const isAwayFromBottom = Math.abs(el.scrollTop - target) > FREEZE_REASSERT_TOLERANCE_PX
      if (isAwayFromBottom) {
        this.suppressNextAutoscrollConfirm()
      }
      // Virtua must own the scroll so pending measurements cannot discard
      // historical rows as though the user had scrolled past them.
      this.bottomScrollAnimating = behavior === 'smooth' && isAwayFromBottom
    } else {
      this.bottomScrollAnimating = false
    }
    /**
     * @quirk virtua-scroll-to-index-bottom: Follow bottom via VirtualizerHandle.scrollToIndex(lastIndex, { align: 'end' }) instead of setting DOM scrollTop
     * @why Writing DOM scrollTop directly overshoots unmeasured rows and causes Virtua to drop trailing buffer and unmount historical messages
     * @revisit Permanent Virtua programmatic scroll contract
     */
    handle.scrollToIndex(items.length - 1, { align: 'end', smooth: this.bottomScrollAnimating })
    if (
      this.bottomScrollAnimating &&
      Math.abs(getDistanceToBottom(el, bottomFollowInsetRef.current)) <= FREEZE_REASSERT_TOLERANCE_PX
    ) {
      this.bottomScrollAnimating = false
    }
    this.lastScrollOffset = el.scrollTop
    this.hideScrollToBottomButton()
  }

  cancelAutoStickFrame(): void {
    if (this.autoStickFrame === null) return
    cancelAnimationFrame(this.autoStickFrame)
    this.autoStickFrame = null
  }

  flushAutoStick(): void {
    this.cancelAutoStickFrame()
    this.depsRef.current.autoStick.onContentSizeChange()
  }

  requestAutoStick(): void {
    if (this.autoStickFrame !== null) return
    this.autoStickFrame = requestAnimationFrame(() => {
      this.autoStickFrame = null
      this.depsRef.current.autoStick.onContentSizeChange()
    })
  }

  private updateScrollToBottomButtonVisibility(): void {
    const { scrollerRef, bottomFollowInsetRef, setIsScrollToBottomButtonVisible } = this.depsRef.current
    const el = scrollerRef.current
    const nextVisible = el ? isMoreThanOneViewportFromBottom(el, bottomFollowInsetRef.current) : false
    if (this.isScrollToBottomButtonVisible === nextVisible) return
    this.isScrollToBottomButtonVisible = nextVisible
    setIsScrollToBottomButtonVisible(nextVisible)
  }

  private resolveSemanticAnchor(preferredAnchor?: Element | null) {
    const scroller = this.depsRef.current.scrollerRef.current
    if (!scroller) return null
    let candidate = preferredAnchor
    if (!candidate) {
      const rect = scroller.getBoundingClientRect()
      candidate = scroller.ownerDocument.elementFromPoint?.(rect.left + rect.width / 2, rect.top + 1) ?? null
    }
    const htmlCandidate = candidate instanceof HTMLElement ? candidate : candidate?.parentElement
    if (!htmlCandidate || !scroller.contains(htmlCandidate)) return null
    const itemElement = htmlCandidate.closest<HTMLElement>('[data-message-key]')
    const itemKey = itemElement?.dataset.messageKey
    if (!itemElement || !itemKey) return null
    const semanticCandidate = htmlCandidate.closest<HTMLElement>(FREEZE_SEMANTIC_ANCHOR_SELECTOR) ?? htmlCandidate
    if (!itemElement.contains(semanticCandidate)) return null
    return {
      element: findOutermostVerticalScrollContainer(semanticCandidate, itemElement) ?? semanticCandidate,
      itemKey
    }
  }

  private captureFreezeAnchor(preferredAnchor?: Element | null): void {
    const { scrollerRef, vlistHandleRef, items, topPadding } = this.depsRef.current
    const el = scrollerRef.current
    const handle = vlistHandleRef.current
    if (!el || !handle) return
    // A user message grows above its bottom toggle. Only top disclosures reveal a row below.
    const trigger = preferredAnchor?.hasAttribute('data-expands-down')
      ? preferredAnchor.querySelector<HTMLElement>('[aria-expanded]')
      : null
    const semantic = this.resolveSemanticAnchor(trigger ?? preferredAnchor)
    const visibleIndex = handle.findItemIndex(el.scrollTop)
    const fallbackIndex = Math.min(Math.max(visibleIndex, 0), items.length - 1)
    const semanticIndex = semantic ? this.findDataIndexByKey(semantic.itemKey) : -1
    const itemIndex = semanticIndex >= 0 ? semanticIndex : fallbackIndex
    const itemKey = this.getDataKeyAtIndex(itemIndex)
    if (!itemKey) {
      this.freezeAnchor = null
      return
    }
    const scrollerTop = el.getBoundingClientRect().top
    const element = semantic?.element ?? null
    // Reserve one row below a newly opened trigger. Never recenter a reader's viewport.
    let top = element ? element.getBoundingClientRect().top - scrollerTop : null
    if (top !== null && trigger?.getAttribute('aria-expanded') === 'false') {
      const available = el.clientHeight - trigger.getBoundingClientRect().height - 36
      top = Math.min(top, Math.max(0, available))
    }
    this.freezeAnchor = {
      itemKey,
      offsetInItem: el.scrollTop - (Math.max(0, topPadding) + handle.getItemOffset(itemIndex)),
      element,
      elementViewportTop: top
    }
  }

  private reassertFreeze(): void {
    const { scrollerRef, contentRef, vlistHandleRef, smoothScroll, topPadding } = this.depsRef.current
    const frozen = this.freezeAnchor
    const el = scrollerRef.current
    const content = contentRef.current
    const handle = vlistHandleRef.current
    if (!frozen || !el || !handle) return
    if (smoothScroll.isAnimating() || this.userScrollGesture || this.scrollbarDragActive || this.autoscrollActive)
      return

    const itemIndex = this.findDataIndexByKey(frozen.itemKey)
    if (itemIndex < 0) {
      this.freezeAnchor = null
      return
    }

    const elementItemKey = frozen.element?.closest<HTMLElement>('[data-message-key]')?.dataset.messageKey
    if (
      frozen.element &&
      frozen.elementViewportTop != null &&
      frozen.element.isConnected &&
      content?.contains(frozen.element) &&
      frozen.element.getClientRects().length > 0 &&
      elementItemKey === frozen.itemKey
    ) {
      const currentTop = frozen.element.getBoundingClientRect().top - el.getBoundingClientRect().top
      const drift = currentTop - frozen.elementViewportTop
      if (Math.abs(drift) > FREEZE_REASSERT_TOLERANCE_PX) {
        this.suppressNextAutoscrollConfirm()
        el.scrollTop += drift
      }
      return
    }

    const target = Math.max(0, topPadding) + handle.getItemOffset(itemIndex) + frozen.offsetInItem
    if (Math.abs(el.scrollTop - target) > FREEZE_REASSERT_TOLERANCE_PX) {
      this.suppressNextAutoscrollConfirm()
      el.scrollTop = target
    }
  }

  takeUserControl = (reason: ReadingReason, preferredAnchor?: Element | null): void => {
    const { smoothScroll, viewportFollow } = this.depsRef.current
    if (reason !== 'user-scrolled-up') {
      this.pendingUserInput = null
      this.userScrollGesture = false
    }
    this.readNavigationActive = false
    this.cancelBottomScroll()
    smoothScroll.cancel()
    const wasFollowing = viewportFollow.isFollowing()
    viewportFollow.enterReading(reason)
    if (wasFollowing || this.freezeBaselineScrollHeight === null) {
      this.setFreezeSpacerHeight(0)
      this.freezeBaselineScrollHeight = this.getNaturalScrollHeight()
    }
    this.captureFreezeAnchor(preferredAnchor)
    this.updateScrollToBottomButtonVisibility()
  }

  markUserInput = (direction: ScrollDirection = 'none'): void => {
    if (this.bottomScrollAnimating) this.takeUserControl('navigation')
    this.pendingUserInput = { at: performance.now(), direction }
  }

  beginScrollbarDrag = (): void => {
    this.scrollbarDragActive = true
    this.markUserInput()
  }

  private beginUserScrollGesture(): void {
    if (this.userScrollGesture) return
    this.depsRef.current.explicitNavigationBaseRef.current = null
    this.cancelBottomScroll()
    // Any slack belongs to the old resting position. Once the user moves the
    // native thumb, its live scroll range must be the only range in play.
    this.setFreezeSpacerHeight(0)
    this.freezeBaselineScrollHeight = this.getNaturalScrollHeight()
    this.userScrollGesture = true
  }

  private settleUserScrollGesture(): void {
    // Native wheel/key input can produce several scroll frames before settling.
    this.pendingUserInput = null
    if (this.depsRef.current.viewportFollow.isFollowing() || !this.userScrollGesture) {
      this.userScrollGesture = false
      return
    }
    // Rebase after virtua has measured the newly visited rows. Carrying the
    // pre-drag estimate forward creates phantom range when the thumb reverses.
    this.setFreezeSpacerHeight(0)
    this.freezeBaselineScrollHeight = this.getNaturalScrollHeight()
    this.captureFreezeAnchor()
    this.userScrollGesture = false
  }

  endScrollbarDrag = (): void => {
    if (!this.scrollbarDragActive) return
    this.scrollbarDragActive = false
    this.settleUserScrollGesture()
  }

  private clearAutoscrollCandidateTimer(): void {
    if (this.autoscrollCandidateTimer) {
      clearTimeout(this.autoscrollCandidateTimer)
      this.autoscrollCandidateTimer = null
    }
  }

  private clearAutoscrollIdleTimer(): void {
    if (this.autoscrollIdleTimer) {
      clearTimeout(this.autoscrollIdleTimer)
      this.autoscrollIdleTimer = null
    }
  }

  private endAutoscrollInternal(): void {
    if (!this.autoscrollActive) return
    this.autoscrollActive = false
    this.clearAutoscrollIdleTimer()
    this.clearAutoscrollSuppressTimer()
    this.pendingUserInput = null
    this.settleUserScrollGesture()
  }

  dismissAutoscroll = (): void => {
    const wasCandidate = this.autoscrollCandidate
    const wasActive = this.autoscrollActive
    if (!wasCandidate && !wasActive) return
    this.autoscrollCandidate = false
    this.clearAutoscrollCandidateTimer()
    this.clearAutoscrollSuppressTimer()
    if (wasActive) {
      this.endAutoscrollInternal()
    }
  }

  private beginAutoscroll(): void {
    this.autoscrollCandidate = false
    this.clearAutoscrollCandidateTimer()
    this.clearAutoscrollSuppressTimer()
    if (this.autoscrollActive) {
      this.clearAutoscrollIdleTimer()
    } else {
      this.autoscrollActive = true
    }
    this.markUserInput()
    this.clearAutoscrollIdleTimer()
    this.autoscrollIdleTimer = setTimeout(() => {
      this.autoscrollIdleTimer = null
      if (!this.autoscrollActive) return
      this.autoscrollActive = false
      this.autoscrollCandidate = true
      this.clearAutoscrollCandidateTimer()
      this.autoscrollCandidateTimer = setTimeout(() => {
        this.autoscrollCandidate = false
        this.autoscrollCandidateTimer = null
        this.clearAutoscrollSuppressTimer()
        this.pendingUserInput = null
        this.settleUserScrollGesture()
      }, AUTOSCROLL_CANDIDATE_MS)
      this.pendingUserInput = null
    }, AUTOSCROLL_IDLE_MS)
  }

  armAutoscrollCandidate = (): void => {
    if (this.autoscrollCandidate || this.autoscrollActive) {
      this.dismissAutoscroll()
      return
    }
    this.autoscrollCandidate = true
    this.clearAutoscrollCandidateTimer()
    this.autoscrollCandidateTimer = setTimeout(() => {
      this.autoscrollCandidate = false
      this.autoscrollCandidateTimer = null
    }, AUTOSCROLL_CANDIDATE_MS)
  }

  confirmAutoscroll = (): void => {
    if (this.autoscrollSuppressConfirm) return
    if (!this.autoscrollCandidate && !this.autoscrollActive) return
    this.beginAutoscroll()
  }

  clearAutoscrollTimers = (): void => {
    this.clearAutoscrollCandidateTimer()
    this.clearAutoscrollIdleTimer()
    this.clearAutoscrollSuppressTimer()
  }

  private enterFollowingMode(reason: FollowingReason): void {
    this.depsRef.current.explicitNavigationBaseRef.current = null
    this.depsRef.current.viewportFollow.enterFollowing(reason)
    this.clearFreeze()
  }

  private prepareReadingNavigation(): void {
    this.cancelBottomScroll()
    this.depsRef.current.viewportFollow.enterReading('navigation')
    this.clearFreeze()
  }

  enterReadingForRestore = (): void => {
    this.depsRef.current.viewportFollow.enterReading('restored-anchor')
    this.clearFreeze()
  }

  settleReadingRestore = (): void => {
    this.freezeBaselineScrollHeight = this.getNaturalScrollHeight()
    this.captureFreezeAnchor()
  }

  enterFollowingAfterRestore = (): void => {
    this.enterFollowingMode('restored-bottom')
  }

  handleContentResize = (): void => {
    const isReading = !this.depsRef.current.viewportFollow.isFollowing()
    const shouldHoldRestingViewport =
      isReading && !this.userScrollGesture && !this.scrollbarDragActive && !this.autoscrollActive
    if (shouldHoldRestingViewport) {
      // Restore range from the currently committed DOM before re-asserting
      // scrollTop. Disclosure collapse may already have let the browser clamp
      // the frozen viewport.
      this.maintainFreezeScrollRange()
    }
    this.flushAutoStick()
    if (shouldHoldRestingViewport) {
      // The single writer while the user drives: hold the frozen viewport
      // against whatever just resized (streaming growth, block toggles,
      // composer/viewport changes, async renders).
      this.maintainFreezeScrollRange()
      // A fresh keyboard/pointer intent means a native scroll is in flight
      // but the gesture latch is not set yet (onScroll hasn't fired).
      // Suppress the snap-back so the native scroll can land; onScroll will
      // call beginUserScrollGesture() once it observes the real offset.
      if (!this.isUserScrollIntentPending()) {
        this.reassertFreeze()
      }
    }
    if (!this.depsRef.current.viewportFollow.isFollowing()) this.updateScrollToBottomButtonVisibility()
  }

  notifyWheelIntent = (deltaY: number): void => {
    const dir = getScrollDirection(deltaY)
    if (this.readNavigationActive && dir !== 'none') {
      this.takeUserControl('navigation')
    }
    this.markUserInput(dir)
    if (this.depsRef.current.smoothScroll.isAnimating() && dir === 'up') {
      this.depsRef.current.smoothScroll.cancel()
    }
  }

  scrollByWheel = (deltaY: number): boolean => {
    const scroller = this.depsRef.current.scrollerRef.current
    if (!scroller) return false

    const boundedDeltaY = clampForwardedWheelDelta(deltaY)
    this.notifyWheelIntent(boundedDeltaY)
    scroller.scrollBy({ top: boundedDeltaY })
    return true
  }

  private maybeNotifyReachTop(offset: number): void {
    const { hasMoreTop, vlistHandleRef, topReachOverscanItems, onReachTop } = this.depsRef.current
    if (!hasMoreTop) return
    const handle = vlistHandleRef.current
    if (!handle) return
    const topmostIdx = handle.findItemIndex(offset)
    if (topmostIdx < topReachOverscanItems) {
      onReachTop?.()
    }
  }

  private onScroll(): void {
    const { scrollerRef, smoothScroll, bottomFollowInsetRef, viewportFollow, saveScrollPosition } = this.depsRef.current
    const el = scrollerRef.current
    if (!el) return
    const offset = el.scrollTop
    const delta = offset - this.lastScrollOffset
    // Only a genuine user scroll (recent wheel / pointer / keyboard) is treated as
    // intent. virtua's remeasure-compensation jumps and child `scrollIntoView`
    // calls also fire scroll events, with no preceding input.
    const currentPendingUserInput = this.pendingUserInput
    const direction = getScrollDirection(delta)
    const hasRecentUserScrollIntent = this.isUserScrollIntentPending(direction)
    if (
      currentPendingUserInput &&
      performance.now() - currentPendingUserInput.at < USER_SCROLL_INPUT_WINDOW_MS &&
      currentPendingUserInput.direction !== 'none' &&
      direction !== 'none' &&
      currentPendingUserInput.direction !== direction
    ) {
      this.pendingUserInput = null
    }
    const isUserInitiated =
      this.scrollbarDragActive || this.autoscrollActive || this.userScrollGesture || hasRecentUserScrollIntent
    if (hasRecentUserScrollIntent && currentPendingUserInput?.direction === 'none' && direction !== 'none') {
      currentPendingUserInput.direction = direction
    }
    if (this.bottomScrollAnimating && isUserInitiated && direction !== 'none') this.cancelBottomScroll()

    // Smooth scrolling is reserved for explicit reading navigation. Any real
    // directional user scroll cancels it; virtualizer compensation never does.
    // Wheel cancels in onWheel already — this covers scroll keys and native
    // scrollbar drags, in both directions: without it the next animation frame
    // would rewrite scrollTop and take the viewport away from the user.
    if (smoothScroll.isAnimating()) {
      if (!isUserInitiated || direction === 'none') {
        this.lastScrollOffset = offset
        this.updateScrollToBottomButtonVisibility()
        return
      }
      smoothScroll.cancel()
      this.readNavigationActive = false
      // Fall through: the user's scroll goes through the normal reading/bottom
      // reconciliation below (an End jump to the live bottom resumes following).
    }

    const distanceToBottom = getDistanceToBottom(el, bottomFollowInsetRef.current)
    const shouldReassertBottomAfterProgrammaticDrift =
      !isUserInitiated && viewportFollow.isFollowing() && Math.abs(distanceToBottom) > FREEZE_REASSERT_TOLERANCE_PX
    if (shouldReassertBottomAfterProgrammaticDrift) {
      // Virtua may compensate a just-measured bottom item in the opposite
      // direction of the user's final downward wheel. There is no resize for
      // auto-stick to observe, so restore the live edge from the scroll event
      // itself instead of leaving a persistent gap until the next line wraps.
      this.lastScrollOffset = offset
      this.stickToEffectiveBottom()
      return
    }

    this.lastScrollOffset = offset
    if (!viewportFollow.isFollowing()) {
      if (isUserInitiated) {
        this.beginUserScrollGesture()
        // A held native thumb remains explicit input after the initial signal is consumed.
        // The generic gesture latch also covers virtua compensation, so it is not sufficient.
        if (
          (hasRecentUserScrollIntent || this.scrollbarDragActive) &&
          direction !== 'up' &&
          distanceToBottom <= FREEZE_REASSERT_TOLERANCE_PX
        ) {
          this.enterFollowingMode('user-reached-bottom')
          this.stickToEffectiveBottom()
        }
      } else {
        // A content shrink can clamp scrollTop before this runtime's
        // ResizeObserver runs, and virtua may apply its own remeasure
        // compensation after that observer. Close both ordering windows at the
        // scroll boundary: restore any lost range, then re-assert the viewport
        // anchor synchronously before the browser paints the drift.
        this.maintainFreezeScrollRange()
        this.reassertFreeze()
        this.updateScrollToBottomButtonVisibility()
        saveScrollPosition()
        this.maybeNotifyReachTop(offset)
        return
      }
    } else if (isUserInitiated && direction === 'up') {
      this.beginUserScrollGesture()
      this.takeUserControl('user-scrolled-up')
    }
    this.updateScrollToBottomButtonVisibility()
    saveScrollPosition()
    this.maybeNotifyReachTop(offset)
  }

  private onScrollEnd(): void {
    const { viewportFollow, saveScrollPosition } = this.depsRef.current
    if (this.bottomScrollAnimating) {
      this.bottomScrollAnimating = false
      this.stickToEffectiveBottom()
    }
    // virtua synthesizes scroll-end after a short quiet period. A user can
    // still be holding the native thumb while pausing to reverse direction.
    if (!this.scrollbarDragActive) {
      this.settleUserScrollGesture()
      // A settled gesture already captured its resting anchor above. Only fill
      // in a missing anchor here — an existing one is often the semantic target
      // of a finished navigation and must not be replaced by whatever element
      // happens to sit at the viewport top.
      if (!viewportFollow.isFollowing() && !this.freezeAnchor) this.captureFreezeAnchor()
    }
    // Scrolling has settled — capture the exact resting position, bypassing the
    // throttle that paces the in-flight `onScroll` saves.
    saveScrollPosition(true)
  }

  // Reading navigations can only land within [0, realBottom]; both the scroll
  // itself and any distance measured against it must use this same bound.
  private clampToReachable(scroller: HTMLElement, target: number): number {
    return Math.min(getRealBottom(scroller, this.depsRef.current.bottomFollowInsetRef.current), Math.max(0, target))
  }

  private navigateForReading(
    getTarget: (scroller: HTMLElement) => number,
    behavior: ScrollBehavior,
    getPreferredAnchor?: () => Element | null
  ): void {
    const { scrollerRef, smoothScroll, vlistHandleRef } = this.depsRef.current
    const el = scrollerRef.current
    if (!el) return

    this.readNavigationActive = false
    smoothScroll.cancel()
    this.prepareReadingNavigation()

    const resolveTarget = () => {
      const current = this.depsRef.current.scrollerRef.current
      if (!current) return 0
      return this.clampToReachable(current, getTarget(current))
    }
    const finish = () => {
      if (!this.readNavigationActive) return
      this.readNavigationActive = false
      this.takeUserControl('navigation', getPreferredAnchor?.() ?? null)
    }

    // An initial locate can precede Virtua's handle. Resolve on the first frame without interpolating.
    if (behavior === 'smooth' || !vlistHandleRef.current) {
      this.readNavigationActive = true
      smoothScroll.scrollTo(resolveTarget, { frames: behavior === 'smooth' ? undefined : 1, onComplete: finish })
    } else {
      const target = resolveTarget()
      if (Math.abs(el.scrollTop - target) > FREEZE_REASSERT_TOLERANCE_PX) {
        this.suppressNextAutoscrollConfirm()
      }
      el.scrollTop = target
      this.takeUserControl('navigation', getPreferredAnchor?.() ?? null)
    }
  }

  scrollToBottom = (behavior: 'instant' | 'smooth' = 'smooth'): void => {
    this.readNavigationActive = false
    if (behavior === 'instant') this.cancelBottomScroll()
    this.enterFollowingMode('scroll-to-bottom')
    this.stickToEffectiveBottom(behavior)
  }

  scrollToTop = (behavior: ScrollBehavior = 'instant'): void => {
    const firstKey = this.getDataKeyAtIndex(0)
    if (firstKey) this.rememberNavigationBase(firstKey)
    this.navigateForReading(() => 0, behavior)
  }

  scrollToElement = (element: HTMLElement, align: 'start' | 'center' = 'start'): void => {
    const { explicitNavigationBaseRef, topicId } = this.depsRef.current
    const item = element.closest<HTMLElement>('[data-message-key]')
    const itemKey = item?.dataset.messageKey
    const base = explicitNavigationBaseRef.current
    const instant = base?.instant && base.key === itemKey && base.topicId === topicId
    if (itemKey) this.rememberNavigationBase(itemKey, instant)
    // Remeasurement can recycle the target before the animation reaches it.
    const rect = element.getBoundingClientRect()
    const offsetInItem = item ? rect.top - item.getBoundingClientRect().top : 0
    this.navigateForReading(
      (scroller) => {
        if (!element.isConnected) {
          const handle = this.depsRef.current.vlistHandleRef.current
          const index = itemKey ? this.findDataIndexByKey(itemKey) : -1
          if (!handle || index < 0) return scroller.scrollTop
          const start = Math.max(0, this.depsRef.current.topPadding) + handle.getItemOffset(index) + offsetInItem
          return align === 'center' ? start - (scroller.clientHeight - rect.height) / 2 : start
        }
        const elementRect = element.getBoundingClientRect()
        const scrollerRect = scroller.getBoundingClientRect()
        const start = scroller.scrollTop + elementRect.top - scrollerRect.top
        return align === 'center' ? start - (scroller.clientHeight - elementRect.height) / 2 : start
      },
      instant ? 'instant' : 'smooth',
      () => (element.isConnected ? element : null)
    )
  }

  scrollToRange = (range: Range): void => {
    const getRangeElement = () => {
      const container = range.commonAncestorContainer
      const element = container instanceof Element ? container : container.parentElement
      return element?.isConnected ? element : null
    }
    const scroller = this.depsRef.current.scrollerRef.current
    if (!scroller || !getRangeElement()) return
    const itemKey = getRangeElement()?.closest<HTMLElement>('[data-message-key]')?.dataset.messageKey
    if (itemKey) this.rememberNavigationBase(itemKey)

    this.navigateForReading(
      (currentScroller) => {
        if (!getRangeElement()) return currentScroller.scrollTop

        const rangeRect = range.getBoundingClientRect()
        const scrollerRect = currentScroller.getBoundingClientRect()
        return (
          currentScroller.scrollTop +
          rangeRect.top -
          scrollerRect.top -
          (currentScroller.clientHeight - rangeRect.height) / 2
        )
      },
      'instant',
      getRangeElement
    )
  }

  scrollToKey = (key: string, align: 'start' | 'center' | 'end' = 'start', requestedBehavior?: 'instant'): void => {
    if (this.findDataIndexByKey(key) < 0) return
    this.rememberNavigationBase(key, requestedBehavior === 'instant')
    const resolveTarget = (scroller: HTMLElement) => {
      const handle = this.depsRef.current.vlistHandleRef.current
      const idx = this.findDataIndexByKey(key)
      if (!handle || idx < 0) return scroller.scrollTop
      const start = Math.max(0, this.depsRef.current.topPadding) + handle.getItemOffset(idx)
      const size = handle.getItemSize(idx)
      if (align === 'center') return start - (scroller.clientHeight - size) / 2
      if (align === 'end') return start + size - scroller.clientHeight
      return start
    }
    // Smooth-scrolling a long jump forces the virtualizer to mount and
    // discard every heavy message the animation flies over, frame by
    // frame — janky over hundreds of turns. Past a few viewports the
    // in-between content is never read anyway, so jump instantly and only
    // mount the destination window. Measure the distance from the clamped
    // target — the same reachable bound navigateForReading scrolls to —
    // so an out-of-range raw offset cannot inflate a short real movement
    // into an instant jump.
    const scroller = this.depsRef.current.scrollerRef.current
    const behavior: ScrollBehavior =
      requestedBehavior === 'instant' ||
      (scroller &&
        Math.abs(this.clampToReachable(scroller, resolveTarget(scroller)) - scroller.scrollTop) >
          scroller.clientHeight * LONG_JUMP_VIEWPORTS)
        ? 'instant'
        : 'smooth'
    this.navigateForReading(resolveTarget, behavior, () => {
      const elements =
        this.depsRef.current.contentRef.current?.querySelectorAll<HTMLElement>('[data-message-key]') ?? []
      return Array.from(elements).find((element) => element.dataset.messageKey === key) ?? null
    })
  }
}

export function useChatVirtualizerRuntime<T>({
  items,
  getItemKey,
  renderItem,
  onReachTop,
  hasMoreTop,
  handleRef,
  topReachOverscanItems,
  topPadding = 0,
  topicId,
  bottomPadding,
  keepMountedKeys = []
}: ChatVirtualizerRuntimeOptions<T>): ChatVirtualizerRuntime<T> {
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  const freezeSpacerRef = useRef<HTMLDivElement | null>(null)
  const vlistHandleRef = useRef<VListHandle | null>(null)
  const smoothScroll = useSmoothScrollAnimation(scrollerRef)
  const [isScrollToBottomButtonVisible, setIsScrollToBottomButtonVisible] = useState(false)
  const viewportFollow = useViewportFollowState()
  const explicitNavigationBaseRef = useRef<ExplicitNavigationBase | null>(null)
  const bottomFollowInsetRef = useRef(0)

  const [controllerDepsRef] = useState<{ current: ChatVirtualizerControllerDeps<T> }>(() => ({
    current: {
      items,
      getItemKey,
      onReachTop,
      hasMoreTop,
      topReachOverscanItems,
      topPadding,
      topicId,
      scrollerRef,
      contentRef,
      freezeSpacerRef,
      vlistHandleRef,
      smoothScroll,
      viewportFollow,
      autoStick: { onContentSizeChange: () => undefined },
      saveScrollPosition: () => undefined,
      setIsScrollToBottomButtonVisible,
      explicitNavigationBaseRef,
      bottomFollowInsetRef
    }
  }))
  const [controller] = useState(() => new ChatVirtualizerController(controllerDepsRef))

  const autoStick = useAutoStickToBottom({
    isFollowing: viewportFollow.isFollowing,
    stickToBottom: controller.stickToEffectiveBottom
  })

  useEffect(() => controller.clearAutoscrollTimers, [controller])

  // ---- wrap items with stable DOM identity -----------------------------

  const dataKeys = useMemo(() => items.map((value, i) => getItemKey(value, i)), [items, getItemKey])
  useLayoutEffect(() => {
    const base = explicitNavigationBaseRef.current
    if (base && (base.topicId !== topicId || !dataKeys.includes(base.key))) {
      explicitNavigationBaseRef.current = null
    }
  }, [dataKeys, topicId])
  const previousDataKeysRef = useRef(dataKeys)
  const previousDataKeys = previousDataKeysRef.current
  const lengthDelta = dataKeys.length - previousDataKeys.length
  const addedAtStart =
    previousDataKeys.length > 0 && lengthDelta > 0 && keysMatchAt(dataKeys, previousDataKeys, lengthDelta)
  const removedFromStart =
    dataKeys.length > 0 && lengthDelta < 0 && keysMatchAt(previousDataKeys, dataKeys, -lengthDelta)
  const shift = addedAtStart || removedFromStart

  useEffect(() => {
    previousDataKeysRef.current = dataKeys
  }, [dataKeys])

  const wrappedItems = useMemo<WrappedItem<T>[]>(
    () =>
      items.map((value, i) => ({
        key: dataKeys[i],
        value,
        originalIndex: i
      })),
    [dataKeys, items]
  )

  const itemCount = items.length
  const wrappedRenderItem = useCallback(
    (item: WrappedItem<T>) => {
      // Keep the bottom inset inside the measured live item. Streaming growth
      // then expands the native scroll range before virtua refreshes its cache.
      const isLastItem = item.originalIndex === itemCount - 1
      return (
        <div
          key={item.key}
          data-message-index={item.originalIndex}
          data-message-key={item.key}
          style={{ width: '100%', paddingBottom: isLastItem ? bottomPadding : undefined }}>
          {renderItem(item.value, item.originalIndex)}
        </div>
      )
    },
    [bottomPadding, itemCount, renderItem]
  )

  // ---- per-topic scroll position memory -------------------------------

  const { save: saveScrollPosition } = useScrollPositionMemory({
    topicId,
    itemCount: items.length,
    bottomPadding,
    scrollerRef,
    vlistHandleRef,
    getDataKeyAtIndex: controller.getDataKeyAtIndex,
    findDataIndexByKey: controller.findDataIndexByKey,
    shouldRestore: () => viewportFollow.getState().reason === 'initializing',
    isFollowing: viewportFollow.isFollowing,
    enterFollowingAfterRestore: controller.enterFollowingAfterRestore,
    enterReadingForRestore: controller.enterReadingForRestore,
    settleReadingRestore: controller.settleReadingRestore,
    isAnimating: smoothScroll.isAnimating
  })

  useLayoutEffect(() => {
    controllerDepsRef.current = {
      items,
      getItemKey,
      onReachTop,
      hasMoreTop,
      topReachOverscanItems,
      topPadding,
      topicId,
      scrollerRef,
      contentRef,
      freezeSpacerRef,
      vlistHandleRef,
      smoothScroll,
      viewportFollow,
      autoStick,
      saveScrollPosition,
      setIsScrollToBottomButtonVisible,
      explicitNavigationBaseRef,
      bottomFollowInsetRef
    }
  }, [
    autoStick,
    controllerDepsRef,
    getItemKey,
    hasMoreTop,
    items,
    onReachTop,
    saveScrollPosition,
    smoothScroll,
    topPadding,
    topReachOverscanItems,
    topicId,
    viewportFollow
  ])

  // ---- ResizeObserver: viewport freeze + auto-stick --------------------

  useLayoutEffect(() => {
    const content = contentRef.current
    const scroller = scrollerRef.current
    if (!content || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(controller.handleContentResize)
    observer.observe(content)
    // Also observe the scroller — the composer can expand (long paste) and
    // shrink the viewport without changing content height. Without this, the
    // freeze range stays sized for the old viewport and turns into phantom scroll
    // room below the messages.
    if (scroller) observer.observe(scroller)
    return () => observer.disconnect()
  }, [controller])

  useLayoutEffect(() => {
    const content = contentRef.current
    if (!content || typeof MutationObserver === 'undefined') return

    // Text updates arrive many times per frame while streaming; coalesce them into
    // one live-edge reconciliation. Structural additions (new messages or blocks)
    // still reconcile before paint.
    const observer = new MutationObserver((records) => {
      const addedElement = records.some(
        (record) =>
          record.type === 'childList' && [...record.addedNodes].some((node) => node.nodeType === Node.ELEMENT_NODE)
      )
      if (addedElement) controller.flushAutoStick()
      else controller.requestAutoStick()
    })
    observer.observe(content, { childList: true, characterData: true, subtree: true })
    return () => {
      observer.disconnect()
      controller.cancelAutoStickFrame()
    }
  }, [controller])

  // ---- selection-survival keepMounted --------------------------------

  const [selectionIndex, setSelectionIndex] = useState<number | null>(null)

  useEffect(() => {
    const handler = (): void => {
      const sel = typeof document !== 'undefined' ? document.getSelection() : null
      if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
        setSelectionIndex(null)
        return
      }
      const anchorNode = sel.anchorNode
      if (!anchorNode) {
        setSelectionIndex(null)
        return
      }
      const baseEl = anchorNode instanceof Element ? anchorNode : anchorNode.parentElement
      const indexed = baseEl?.closest('[data-message-index]')
      const scroller = scrollerRef.current
      const ownerScroller = indexed?.closest('[data-message-virtual-list-scroller]')
      if (!indexed || !scroller || ownerScroller !== scroller) {
        setSelectionIndex(null)
        return
      }
      const idx = Number(indexed.getAttribute('data-message-index'))
      setSelectionIndex(Number.isInteger(idx) ? idx : null)
    }
    document.addEventListener('selectionchange', handler)
    return () => document.removeEventListener('selectionchange', handler)
  }, [])

  const keepMounted = useMemo<readonly number[]>(() => {
    const indices = new Set<number>()
    if (selectionIndex != null) indices.add(selectionIndex)
    for (const key of keepMountedKeys) {
      const index = items.findIndex((item, itemIndex) => getItemKey(item, itemIndex) === key)
      if (index >= 0) indices.add(index)
    }
    return [...indices].filter((index) => Number.isInteger(index) && index >= 0 && index < items.length)
  }, [getItemKey, items, keepMountedKeys, selectionIndex])

  // ---- imperative API -------------------------------------------------

  useImperativeHandle(
    handleRef,
    (): MessageVirtualListHandle => ({
      scrollToBottom: controller.scrollToBottom,
      scrollToTop: controller.scrollToTop,
      scrollToKey: controller.scrollToKey,
      getNavigationBaseKey: controller.getNavigationBaseKey,
      scrollToElement: controller.scrollToElement,
      scrollToRange: controller.scrollToRange,
      isFollowing: viewportFollow.isFollowing,
      getScrollElement: () => scrollerRef.current,
      getDistanceToBottom: () => {
        const scroller = scrollerRef.current
        return scroller ? getDistanceToBottom(scroller, bottomFollowInsetRef.current) : Infinity
      }
    }),
    [controller, viewportFollow.isFollowing]
  )

  return {
    scrollerRef,
    contentRef,
    freezeSpacerRef,
    vlistHandleRef,
    wrappedItems,
    wrappedRenderItem: wrappedRenderItem as ChatVirtualizerRuntime<T>['wrappedRenderItem'],
    shift,
    keepMounted,
    scrollerProps: controller.scrollerProps,
    isScrollToBottomButtonVisible,
    takeUserControl: controller.takeUserControl,
    scrollToBottom: controller.scrollToBottom,
    scrollToElement: controller.scrollToElement,
    notifyWheelIntent: controller.notifyWheelIntent,
    scrollByWheel: controller.scrollByWheel,
    markUserInput: controller.markUserInput,
    beginScrollbarDrag: controller.beginScrollbarDrag,
    endScrollbarDrag: controller.endScrollbarDrag,
    armAutoscrollCandidate: controller.armAutoscrollCandidate,
    confirmAutoscroll: controller.confirmAutoscroll,
    dismissAutoscroll: controller.dismissAutoscroll
  }
}

// Item-element wrapper kept here for reference / future tagging; currently
// the wrapped renderItem path adds `data-message-index` via the item's own
// children (renderItem caller). If selection-survival per-item attribute
// becomes desirable again, re-introduce by wrapping wrappedRenderItem.
export type ItemElement = (props: {
  index: number
  style: CSSProperties
  children: React.ReactNode
}) => React.ReactElement
