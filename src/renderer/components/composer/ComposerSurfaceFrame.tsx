import { type ReactNode, use, type ComponentProps, useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'

import useMacTransparentWindow from '@renderer/hooks/useMacTransparentWindow'
import { useIsMinimalHome } from '@renderer/hooks/useMinimalMode'
import { cn } from '@renderer/utils/style'

import { DecisionToolbarTargetContext, useComposerLayerActive } from './ComposerContext'
import { getComposerEditorMinHeight } from './composerSizing'

export function ComposerTextInput({
  fontSize,
  className,
  ...props
}: ComponentProps<'textarea'> & { fontSize: number }) {
  return (
    <textarea
      dir="auto"
      rows={1}
      data-ui="part:composer-input"
      className={cn(
        'box-border block field-sizing-content w-full min-w-0 resize-none bg-transparent text-foreground outline-none',
        className
      )}
      style={{
        minHeight: getComposerEditorMinHeight(fontSize),
        padding: '6px 15px 0',
        fontSize,
        textAlign: 'start',
        lineHeight: 1.4
      }}
      {...props}
    />
  )
}

export function ComposerTools({
  left,
  accessory,
  children
}: {
  left: ReactNode
  accessory: ReactNode
  children: ReactNode
}) {
  const target = use(DecisionToolbarTargetContext)
  if (!target) return children
  return createPortal(
    <>
      <div data-composer-fit-group="" className="flex min-w-0 flex-1 items-center overflow-hidden">
        {left}
      </div>
      <div data-composer-fit-group="" className="flex min-w-0 shrink items-center overflow-hidden">
        {accessory}
      </div>
    </>,
    target
  )
}

type ComposerSurfaceFrameProps = Omit<ComponentProps<'div'>, 'ref'> & { embedded?: boolean }

const ICON_ONLY_ATTRIBUTE = 'data-composer-model-icon-only'
const MIN_INLINE_EDITOR_WIDTH = 96

function observeModelPickerFit(frame: HTMLElement, actions: HTMLElement) {
  let animationFrame = 0
  const fitGroups = () => actions.querySelectorAll<HTMLElement>('[data-composer-fit-group]')

  function measure() {
    if (!frame.clientWidth || !actions.querySelector('[data-composer-model-picker]')) return

    // Probe the expanded model button only when collapsed so wide toolbars avoid write-then-read thrashing.
    if (frame.hasAttribute(ICON_ONLY_ATTRIBUTE)) frame.removeAttribute(ICON_ONLY_ATTRIBUTE)
    const editor = actions.closest('[data-composer-compact-row]')?.querySelector('[data-composer-editor-frame]')
    const clipsControls = [actions, ...fitGroups()].some((group) => group.scrollWidth > group.clientWidth + 1)
    const shouldCollapse = clipsControls || (!!editor && editor.clientWidth < MIN_INLINE_EDITOR_WIDTH)
    if (shouldCollapse) frame.setAttribute(ICON_ONLY_ATTRIBUTE, '')
  }

  function scheduleMeasurement() {
    if (animationFrame) return
    animationFrame = requestAnimationFrame(() => {
      animationFrame = 0
      measure()
    })
  }

  const resizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(scheduleMeasurement)
  function observeFitGroups() {
    resizeObserver?.disconnect()
    resizeObserver?.observe(frame)
    resizeObserver?.observe(actions)
    for (const group of fitGroups()) resizeObserver?.observe(group)
  }
  const mutationObserver = new MutationObserver((records) => {
    if (records.some((record) => record.target === actions)) observeFitGroups()
    scheduleMeasurement()
  })
  mutationObserver.observe(actions, { childList: true, characterData: true, subtree: true })
  observeFitGroups()
  // Defer initial and Activity-reappear probes to rAF so layout commits never force synchronous reflows.
  scheduleMeasurement()

  return () => {
    cancelAnimationFrame(animationFrame)
    resizeObserver?.disconnect()
    mutationObserver.disconnect()
  }
}

export function ComposerSurfaceFrame({ embedded, className, ...props }: ComposerSurfaceFrameProps) {
  const active = useComposerLayerActive()
  const minimalHome = useIsMinimalHome()
  const transparent = useMacTransparentWindow() && !embedded && !minimalHome
  const frameRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const frame = frameRef.current
    const actions = frame?.querySelector<HTMLElement>('[data-composer-actions]')
    if (!frame || !actions) return
    return observeModelPickerFit(frame, actions)
  }, [])

  return (
    <div
      {...props}
      ref={frameRef}
      id={active ? 'inputbar' : undefined}
      data-ui="chat.composer"
      data-composer-inputbar=""
      data-composer-transparent={transparent || undefined}
      className={cn(
        'inputbar-container group/composer relative',
        !embedded && (minimalHome ? 'rounded-[20px] border-[0.5px] border-border' : 'rounded-2xl border border-border'),
        !embedded && (transparent ? 'bg-transparent backdrop-blur-lg' : 'bg-composer-surface'),
        className
      )}
    />
  )
}
