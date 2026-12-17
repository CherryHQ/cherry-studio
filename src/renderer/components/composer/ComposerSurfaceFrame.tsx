import { type ComponentProps, useLayoutEffect, useRef } from 'react'

import useMacTransparentWindow from '@renderer/hooks/useMacTransparentWindow'
import { useMinimalMode } from '@renderer/hooks/useMinimalMode'
import { cn } from '@renderer/utils/style'

type ComposerSurfaceFrameProps = Omit<ComponentProps<'div'>, 'ref'> & { embedded?: boolean }

const ICON_ONLY_ATTRIBUTE = 'data-composer-model-icon-only'
const MIN_INLINE_EDITOR_WIDTH = 96

function observeModelPickerFit(frame: HTMLElement, actions: HTMLElement) {
  let animationFrame = 0
  const fitGroups = () => actions.querySelectorAll<HTMLElement>('[data-composer-fit-group]')

  function measure() {
    if (!frame.clientWidth || !actions.querySelector('[data-composer-model-picker]')) return

    // Probe the expanded model button so the label can return when toolbar space is freed.
    frame.removeAttribute(ICON_ONLY_ATTRIBUTE)
    const editor = actions.closest('[data-composer-compact-row]')?.querySelector('[data-composer-editor-frame]')
    const clipsControls = [actions, ...fitGroups()].some((group) => group.scrollWidth > group.clientWidth + 1)
    frame.toggleAttribute(
      ICON_ONLY_ATTRIBUTE,
      clipsControls || (!!editor && editor.clientWidth < MIN_INLINE_EDITOR_WIDTH)
    )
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
  measure()

  return () => {
    cancelAnimationFrame(animationFrame)
    resizeObserver?.disconnect()
    mutationObserver.disconnect()
  }
}

export function ComposerSurfaceFrame({ embedded, className, ...props }: ComposerSurfaceFrameProps) {
  const minimalHome = useMinimalMode()?.isHome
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
      id="inputbar"
      data-ui="chat.composer"
      data-composer-inputbar=""
      data-composer-transparent={transparent || undefined}
      className={cn(
        'inputbar-container group/composer relative',
        !embedded && 'rounded-[20px] border-[0.5px] border-border',
        !embedded && !minimalHome && 'shadow-sm',
        !embedded && (transparent ? 'bg-transparent backdrop-blur-lg' : 'bg-composer-surface'),
        className
      )}
    />
  )
}
