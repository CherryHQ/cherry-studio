import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { usePersistCache } from '@data/hooks/useCache'
import { useMandatoryGateOpen } from '@renderer/components/MandatoryGateProvider'

import { findVisibleTarget, hasBlockingDialogOpen } from './dom'
import { SpotlightCoachmark } from './SpotlightCoachmark'
import type { SpotlightOnboardingGuide } from './types'

type SlotEligibility = 'pending' | 'eligible' | 'ineligible' | 'retry'

interface SlotState {
  seen: boolean
  eligibility: SlotEligibility
}

const EMPTY_GUIDES: readonly SpotlightOnboardingGuide[] = []
const EMPTY_TARGETS: Record<string, HTMLElement | null> = {}

interface OnboardingGuideSlotProps {
  guide: SpotlightOnboardingGuide
  hasTarget: boolean
  onStateChange: (id: string, state: SlotState | null) => void
  onRegisterMarkSeen: (id: string, markSeen: () => void) => () => void
}

function OnboardingGuideSlot({ guide, hasTarget, onStateChange, onRegisterMarkSeen }: OnboardingGuideSlotProps) {
  const [seen, setSeen] = usePersistCache(guide.seenKey)
  const [dismissed, setDismissed] = useState(false)
  const [eligibility, setEligibility] = useState<SlotEligibility>(() =>
    guide.checkEligibility ? 'pending' : 'eligible'
  )

  const dismissedRef = useRef(false)
  const setSeenRef = useRef(setSeen)
  useEffect(() => {
    setSeenRef.current = setSeen
  }, [setSeen])

  const markSeen = useCallback(() => {
    if (dismissedRef.current) return
    dismissedRef.current = true
    setDismissed(true)
    setSeenRef.current(true)
  }, [])

  useEffect(() => onRegisterMarkSeen(guide.id, markSeen), [guide.id, markSeen, onRegisterMarkSeen])

  const effectiveSeen = seen || dismissed

  // Probe persisted eligibility only while the guide is unseen and its target is visible.
  useEffect(() => {
    if (effectiveSeen || !hasTarget || eligibility !== 'pending' || !guide.checkEligibility) return

    let cancelled = false

    void Promise.resolve()
      .then(() => guide.checkEligibility!())
      .then(
        (result) => {
          if (cancelled) return
          if (result === 'eligible') {
            setEligibility('eligible')
            return
          }
          if (result === 'ineligible') {
            setEligibility('ineligible')
            markSeen()
            return
          }
          setEligibility('retry')
        },
        () => {
          if (cancelled) return
          setEligibility('retry')
        }
      )

    return () => {
      cancelled = true
    }
  }, [effectiveSeen, eligibility, guide, hasTarget, markSeen])

  useLayoutEffect(() => {
    onStateChange(guide.id, { seen: effectiveSeen, eligibility })
  }, [eligibility, effectiveSeen, guide.id, onStateChange])

  useLayoutEffect(
    () => () => {
      onStateChange(guide.id, null)
    },
    [guide.id, onStateChange]
  )

  return null
}

export interface OnboardingGuideHostProps {
  guides: readonly SpotlightOnboardingGuide[]
}

/**
 * Window-level leaf host managing one-time Spotlight onboarding guides.
 * Arbitrates by priority so at most one guide appears at a time and defers behind
 * mandatory gates or open dialogs without modifying layout shells.
 */
export function OnboardingGuideHost({ guides }: OnboardingGuideHostProps) {
  const { t } = useTranslation()
  const mandatoryGateOpen = useMandatoryGateOpen()

  const sortedGuides = useMemo(() => [...guides].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0)), [guides])

  const [slotStates, setSlotStates] = useState<Record<string, SlotState>>({})
  const [targetsById, setTargetsById] = useState<Record<string, HTMLElement | null>>(EMPTY_TARGETS)
  const [blockingDialogOpen, setBlockingDialogOpen] = useState(false)

  const markSeenByIdRef = useRef(new Map<string, () => void>())

  const handleRegisterMarkSeen = useCallback((id: string, markSeen: () => void) => {
    markSeenByIdRef.current.set(id, markSeen)
    return () => {
      if (markSeenByIdRef.current.get(id) === markSeen) {
        markSeenByIdRef.current.delete(id)
      }
    }
  }, [])

  const handleSlotStateChange = useCallback((id: string, nextState: SlotState | null) => {
    setSlotStates((prev) => {
      const current = prev[id]
      if (nextState === null) {
        if (!(id in prev)) return prev
        const copy = { ...prev }
        delete copy[id]
        return copy
      }
      if (current && current.seen === nextState.seen && current.eligibility === nextState.eligibility) {
        return prev
      }
      return { ...prev, [id]: nextState }
    })
  }, [])

  const unseenKey = sortedGuides
    .filter((guide) => slotStates[guide.id]?.seen === false)
    .map((guide) => guide.id)
    .join('\0')

  const unseenGuides = useMemo(() => {
    if (!unseenKey) return EMPTY_GUIDES
    const unseenIds = new Set(unseenKey.split('\0'))
    return sortedGuides.filter((guide) => unseenIds.has(guide.id))
  }, [sortedGuides, unseenKey])

  // Watch DOM target visibility and competing dialogs only while unseen guides remain.
  useEffect(() => {
    if (typeof document === 'undefined') return

    if (unseenGuides.length === 0) {
      setTargetsById((prev) => (Object.keys(prev).length === 0 ? prev : EMPTY_TARGETS))
      setBlockingDialogOpen(false)
      return
    }

    const syncDomState = () => {
      setBlockingDialogOpen(hasBlockingDialogOpen())
      setTargetsById((prev) => {
        const next: Record<string, HTMLElement | null> = {}
        let changed = Object.keys(prev).length !== unseenGuides.length
        for (const guide of unseenGuides) {
          const target = findVisibleTarget(guide.targetSelector)
          next[guide.id] = target
          if (prev[guide.id] !== target) {
            changed = true
          }
        }
        return changed ? next : prev
      })
    }

    syncDomState()

    const observer = new MutationObserver(syncDomState)
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        'data-ui',
        'data-onboarding-target',
        'data-state',
        'hidden',
        'aria-hidden',
        'role',
        'aria-modal',
        'style'
      ]
    })

    return () => observer.disconnect()
  }, [unseenGuides])

  const activeGuide =
    !mandatoryGateOpen && !blockingDialogOpen
      ? sortedGuides.find((guide) => {
          const slot = slotStates[guide.id]
          return slot && !slot.seen && slot.eligibility === 'eligible' && targetsById[guide.id] != null
        })
      : undefined
  const activeTarget = activeGuide ? (targetsById[activeGuide.id] ?? null) : null

  const handleDismissActive = useCallback(() => {
    if (!activeGuide) return
    markSeenByIdRef.current.get(activeGuide.id)?.()
  }, [activeGuide])

  return (
    <>
      {sortedGuides.map((guide) => (
        <OnboardingGuideSlot
          key={guide.id}
          guide={guide}
          hasTarget={targetsById[guide.id] != null}
          onStateChange={handleSlotStateChange}
          onRegisterMarkSeen={handleRegisterMarkSeen}
        />
      ))}
      {activeGuide && activeTarget ? (
        <SpotlightCoachmark
          key={activeGuide.id}
          guideId={activeGuide.id}
          target={activeTarget}
          title={t(activeGuide.titleKey)}
          description={t(activeGuide.descriptionKey)}
          actionLabel={t(activeGuide.actionKey)}
          onDismiss={handleDismissActive}
          onAction={activeGuide.onAction}
          placement={activeGuide.placement}
          cutoutTestId={activeGuide.cutoutTestId}
        />
      ) : null}
    </>
  )
}
