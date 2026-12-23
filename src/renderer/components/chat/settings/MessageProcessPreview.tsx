import { ChevronRight, FileText, Lightbulb, Pause, Play, Terminal } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import type { FC } from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { SegmentedControl, type SegmentedControlOption, Tooltip } from '@cherrystudio/ui'
import { PlaceholderShimmerText } from '@renderer/components/chat/messages/blocks/PlaceholderShimmerText'
import { cn } from '@renderer/utils/style'

export type MessageProcessPreviewView = 'live' | 'completed' | 'thought'

interface MessageProcessPreviewProps {
  thoughtAutoCollapse: boolean
  keepIntermediateAssistantText: boolean
  expandLiveProcess: boolean
  view: MessageProcessPreviewView
  onViewChange: (view: 'live' | 'completed') => void
}

const COMPACT_STEP_INTERVAL_MS = 2600
const DISCLOSURE_EASE: [number, number, number, number] = [0.2, 0, 0, 1]

const MessageProcessPreview: FC<MessageProcessPreviewProps> = ({
  thoughtAutoCollapse,
  keepIntermediateAssistantText,
  expandLiveProcess,
  view,
  onViewChange
}) => {
  const { t } = useTranslation()
  const reducedMotion = useReducedMotion()
  const containerRef = useRef<HTMLDivElement>(null)
  const [compactStepIndex, setCompactStepIndex] = useState(2)
  const [isPaused, setIsPaused] = useState(false)
  const [isHovered, setIsHovered] = useState(false)
  const [isInView, setIsInView] = useState(() => typeof IntersectionObserver === 'undefined')
  const [isDocumentVisible, setIsDocumentVisible] = useState(() =>
    typeof document === 'undefined' ? true : !document.hidden
  )
  const activeTab: 'live' | 'completed' = view === 'completed' ? 'completed' : 'live'

  const tabOptions = useMemo<readonly SegmentedControlOption<'live' | 'completed'>[]>(
    () => [
      { value: 'live', label: t('settings.messages.process_preview.tab_live') },
      { value: 'completed', label: t('settings.messages.process_preview.tab_completed') }
    ],
    [t]
  )

  // Pause timers and CSS shimmer whenever scrolled offscreen or the window is hidden.
  useEffect(() => {
    const node = containerRef.current
    if (!node || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      (entries) => {
        setIsInView(entries.some((entry) => entry.isIntersecting))
      },
      { threshold: 0.05 }
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (typeof document === 'undefined') return
    const handleVisibilityChange = () => setIsDocumentVisible(!document.hidden)
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange)
  }, [])

  const isLiveAnimationActive = !reducedMotion && !isPaused && isInView && isDocumentVisible && view !== 'completed'
  const shouldCycleCompactSteps = isLiveAnimationActive && !isHovered && view === 'live' && !expandLiveProcess

  // Gently cycle through the 3 sample steps in compact live mode so users feel the constant-height latest-row swap.
  useEffect(() => {
    if (!shouldCycleCompactSteps) return
    const timer = window.setInterval(() => {
      setCompactStepIndex((current) => (current + 1) % 3)
    }, COMPACT_STEP_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [shouldCycleCompactSteps])

  const processingLabel = t('message.processing').replace(/(?:\.{3}|…)\s*$/u, '')
  const processedLabel = t('message.tools.processed')
  const thinkingLabel = t('stream.thinking')
  const thoughtLabel = t('common.reasoning_content')

  const compactElapsedKeys = [
    'settings.messages.process_preview.elapsed_short',
    'settings.messages.process_preview.elapsed_mid',
    'settings.messages.process_preview.elapsed_live'
  ] as const
  const activeCompactIndex = reducedMotion ? 2 : compactStepIndex
  const liveHeaderLabel = !expandLiveProcess && activeCompactIndex === 0 ? thinkingLabel : processingLabel
  const liveElapsedText = expandLiveProcess
    ? t('settings.messages.process_preview.elapsed_live')
    : t(compactElapsedKeys[activeCompactIndex])

  const expandTransition = reducedMotion ? { duration: 0 } : { duration: 0.18, ease: DISCLOSURE_EASE }
  const rowTransition = reducedMotion ? { duration: 0 } : { duration: 0.2, ease: DISCLOSURE_EASE }
  const pauseActionLabel = isPaused
    ? t('settings.messages.process_preview.resume')
    : t('settings.messages.process_preview.pause')

  const renderStatusLabel = (label: string) =>
    isLiveAnimationActive ? <PlaceholderShimmerText>{label}</PlaceholderShimmerText> : <span>{label}</span>

  const renderCompactLatestStep = (step: number) => {
    if (step === 0) {
      return (
        <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <Lightbulb aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
          <span className="shrink-0">{thinkingLabel}</span>
          <span className="min-w-0 flex-1 truncate text-foreground-tertiary">
            {t('settings.messages.process_preview.thought_snippet')}
          </span>
          <ChevronRight aria-hidden="true" className="ml-auto size-3 shrink-0 opacity-60" />
        </div>
      )
    }
    if (step === 1) {
      return (
        <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <FileText aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
          <span className="shrink-0">{t('settings.messages.process_preview.step_read')}</span>
          <span className="truncate font-medium text-link">config.ts</span>
        </div>
      )
    }
    return (
      <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        <Terminal aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
        <span className="shrink-0">{t('settings.messages.process_preview.step_run')}</span>
        <code className="truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">pnpm test</code>
        <ChevronRight aria-hidden="true" className="ml-auto size-3 shrink-0 opacity-60" />
      </div>
    )
  }

  return (
    <div
      ref={containerRef}
      data-testid="message-process-preview"
      data-preview-view={view}
      data-animation-active={String(isLiveAnimationActive)}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      className="relative my-3 w-full overflow-hidden rounded-xl bg-background-subtle px-5 py-4 text-[13px] leading-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          {view === 'thought' ? (
            <motion.div
              key="thought"
              initial={reducedMotion ? false : { opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              transition={rowTransition}
              className="flex flex-col gap-2">
              <div className="flex items-center gap-1 text-xs text-muted-foreground">
                {renderStatusLabel(thinkingLabel)}
                <span className="tabular-nums">· {t('settings.messages.process_preview.elapsed_short')}</span>
                <ChevronRight
                  aria-hidden="true"
                  className={cn(
                    'size-3.5 shrink-0 opacity-60 motion-safe:transition-transform motion-safe:duration-180',
                    !thoughtAutoCollapse && 'rotate-90'
                  )}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                  <Lightbulb aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
                  <span className="shrink-0">{thinkingLabel}</span>
                  {thoughtAutoCollapse && (
                    <span className="min-w-0 flex-1 truncate text-foreground-tertiary">
                      {t('settings.messages.process_preview.thought_snippet')}
                    </span>
                  )}
                  <ChevronRight
                    aria-hidden="true"
                    className={cn(
                      'ml-auto size-3 shrink-0 opacity-60 motion-safe:transition-transform motion-safe:duration-180',
                      !thoughtAutoCollapse && 'rotate-90'
                    )}
                  />
                </div>
                <AnimatePresence initial={false}>
                  {!thoughtAutoCollapse && (
                    <motion.div
                      key="thought-body"
                      data-testid="preview-thought-body"
                      initial={reducedMotion ? false : { opacity: 0, height: 0 }}
                      animate={{ opacity: 1, height: 'auto' }}
                      exit={reducedMotion ? undefined : { opacity: 0, height: 0 }}
                      transition={expandTransition}
                      className="overflow-hidden">
                      <div className="rounded-lg bg-muted/80 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
                        {t('settings.messages.process_preview.thought_body')}
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            </motion.div>
          ) : view === 'live' ? (
            <motion.div
              key="live"
              initial={reducedMotion ? false : { opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              transition={rowTransition}
              className="flex flex-col gap-2">
              <AnimatePresence initial={false}>
                {keepIntermediateAssistantText && (
                  <motion.div
                    key="live-intermediate"
                    initial={reducedMotion ? false : { opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: 'auto' }}
                    exit={reducedMotion ? undefined : { opacity: 0, height: 0 }}
                    transition={expandTransition}
                    className="flex flex-col gap-1.5 overflow-hidden">
                    <div className="flex items-center gap-1 text-xs text-muted-foreground">
                      <span>{processedLabel}</span>
                      <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 opacity-60" />
                    </div>
                    <div data-testid="preview-intermediate-text" className="text-foreground">
                      {t('settings.messages.process_preview.intermediate_text')}
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>

              <div className="flex items-center gap-1 text-xs text-muted-foreground">
                {renderStatusLabel(liveHeaderLabel)}
                <span className="tabular-nums">· {liveElapsedText}</span>
                <ChevronRight
                  aria-hidden="true"
                  className={cn(
                    'size-3.5 shrink-0 opacity-60 motion-safe:transition-transform motion-safe:duration-180',
                    expandLiveProcess && 'rotate-90'
                  )}
                />
              </div>

              <AnimatePresence initial={false}>
                {expandLiveProcess ? (
                  <motion.div
                    key="expanded-list"
                    data-testid="preview-live-expanded"
                    initial={reducedMotion ? false : { opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: 'auto' }}
                    exit={reducedMotion ? undefined : { opacity: 0, height: 0 }}
                    transition={expandTransition}
                    className="flex flex-col gap-2 overflow-hidden">
                    <div className="flex flex-col gap-1.5">
                      <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                        <Lightbulb aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
                        <span className="shrink-0">{thoughtLabel}</span>
                        {thoughtAutoCollapse && (
                          <span className="min-w-0 flex-1 truncate text-foreground-tertiary">
                            {t('settings.messages.process_preview.thought_snippet')}
                          </span>
                        )}
                        <ChevronRight
                          aria-hidden="true"
                          className={cn(
                            'ml-auto size-3 shrink-0 opacity-60 motion-safe:transition-transform motion-safe:duration-180',
                            !thoughtAutoCollapse && 'rotate-90'
                          )}
                        />
                      </div>
                      <AnimatePresence initial={false}>
                        {!thoughtAutoCollapse && (
                          <motion.div
                            key="live-thought-body"
                            data-testid="preview-thought-body"
                            initial={reducedMotion ? false : { opacity: 0, height: 0 }}
                            animate={{ opacity: 1, height: 'auto' }}
                            exit={reducedMotion ? undefined : { opacity: 0, height: 0 }}
                            transition={expandTransition}
                            className="overflow-hidden">
                            <div className="rounded-lg bg-muted/80 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
                              {t('settings.messages.process_preview.thought_body')}
                            </div>
                          </motion.div>
                        )}
                      </AnimatePresence>
                    </div>

                    <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                      <FileText aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
                      <span className="shrink-0">{t('settings.messages.process_preview.step_read')}</span>
                      <span className="truncate font-medium text-link">config.ts</span>
                    </div>

                    <div className="flex flex-col gap-1.5">
                      <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                        <Terminal aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
                        <span className="shrink-0">{t('settings.messages.process_preview.step_run')}</span>
                        <code className="truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                          pnpm test
                        </code>
                        <ChevronRight aria-hidden="true" className="ml-auto size-3 shrink-0 opacity-60" />
                      </div>
                      <div
                        data-testid="preview-live-shell-output"
                        className="rounded-lg bg-muted/80 px-3 py-1.5 font-mono text-[11px] leading-4 text-muted-foreground">
                        ✓ 24 passed (1.8s)
                      </div>
                    </div>
                  </motion.div>
                ) : (
                  <motion.div
                    key="compact-latest"
                    data-testid="preview-live-latest-only"
                    initial={reducedMotion ? false : { opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={reducedMotion ? undefined : { opacity: 0 }}
                    transition={rowTransition}
                    className="min-h-5 overflow-hidden">
                    <AnimatePresence mode="wait" initial={false}>
                      <motion.div
                        key={activeCompactIndex}
                        initial={reducedMotion ? false : { opacity: 0, y: 6 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={reducedMotion ? undefined : { opacity: 0, y: -6 }}
                        transition={rowTransition}>
                        {renderCompactLatestStep(activeCompactIndex)}
                      </motion.div>
                    </AnimatePresence>
                  </motion.div>
                )}
              </AnimatePresence>
            </motion.div>
          ) : (
            <motion.div
              key="completed"
              initial={reducedMotion ? false : { opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              transition={rowTransition}
              className="flex flex-col gap-2">
              <AnimatePresence initial={false}>
                {keepIntermediateAssistantText && (
                  <motion.div
                    key="completed-intermediate"
                    initial={reducedMotion ? false : { opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: 'auto' }}
                    exit={reducedMotion ? undefined : { opacity: 0, height: 0 }}
                    transition={expandTransition}
                    className="flex flex-col gap-1.5 overflow-hidden">
                    <div className="flex items-center gap-1 text-xs text-muted-foreground">
                      <span>{processedLabel}</span>
                      <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 opacity-60" />
                    </div>
                    <div data-testid="preview-intermediate-text" className="text-foreground">
                      {t('settings.messages.process_preview.intermediate_text')}
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>

              <div
                data-testid={
                  keepIntermediateAssistantText ? 'preview-completed-split' : 'preview-completed-consolidated'
                }
                className="flex items-center gap-1 text-xs text-muted-foreground">
                <span>
                  {processedLabel} · {t('settings.messages.process_preview.elapsed_done')}
                </span>
                <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 opacity-60" />
              </div>
              <div className="text-foreground">{t('settings.messages.process_preview.final_answer')}</div>
            </motion.div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {view !== 'completed' && !reducedMotion && (
            <Tooltip content={pauseActionLabel}>
              <button
                type="button"
                aria-label={pauseActionLabel}
                aria-pressed={isPaused}
                onClick={() => setIsPaused((paused) => !paused)}
                className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
                {isPaused ? (
                  <Play aria-hidden="true" className="size-3.5" />
                ) : (
                  <Pause aria-hidden="true" className="size-3.5" />
                )}
              </button>
            </Tooltip>
          )}
          <SegmentedControl<'live' | 'completed'>
            size="sm"
            aria-label={t('settings.messages.process_preview.section_title')}
            value={activeTab}
            options={tabOptions}
            onValueChange={onViewChange}
          />
        </div>
      </div>
    </div>
  )
}

export default MessageProcessPreview
