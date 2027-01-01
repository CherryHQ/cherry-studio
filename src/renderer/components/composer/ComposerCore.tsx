import type { ReactNode } from 'react'
import { useCallback, useLayoutEffect, useRef, useState } from 'react'

import {
  ComposerDockHeightContext,
  DecisionToolbarTargetContext,
  DecisionToolbarRefContext,
  ComposerLayerActiveProvider,
  useActiveComposerOverride,
  useComposerLayerActive
} from './ComposerContext'

type ComposerCoreProps = {
  dock?: ReactNode
  fallback: ReactNode
  className?: string
}

export default function ComposerCore({ fallback, className, dock }: ComposerCoreProps) {
  const activeOverride = useActiveComposerOverride()
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null)
  const [dockHeight, setDockHeight] = useState(0)
  const layerActive = useComposerLayerActive()
  const primaryLayerRef = useRef<HTMLDivElement>(null)
  const previousOverrideIdRef = useRef<string | null>(null)
  const primaryFocusTargetRef = useRef<HTMLElement | null>(null)
  const primaryHadFocusRef = useRef(false)
  const activeOverrideId = activeOverride?.id ?? null
  const primaryActive = !activeOverrideId

  const measureDock = useCallback((node: HTMLDivElement) => {
    const update = () => setDockHeight(node.offsetHeight)
    update()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
    observer?.observe(node)
    return () => {
      observer?.disconnect()
      setDockHeight(0)
    }
  }, [])

  useLayoutEffect(() => {
    const previousOverrideId = previousOverrideIdRef.current

    if (!previousOverrideId && activeOverrideId) {
      const activeElement = document.activeElement
      const focusedPrimaryElement =
        activeElement instanceof HTMLElement && primaryLayerRef.current?.contains(activeElement) ? activeElement : null

      if (focusedPrimaryElement || primaryHadFocusRef.current) {
        primaryFocusTargetRef.current = focusedPrimaryElement ?? primaryFocusTargetRef.current
        focusedPrimaryElement?.blur()
      } else {
        primaryFocusTargetRef.current = null
      }
      primaryHadFocusRef.current = false
    } else if (previousOverrideId && !activeOverrideId) {
      const focusTarget = primaryFocusTargetRef.current
      const activeElement = document.activeElement
      const canRestoreFocus = !activeElement || activeElement === document.body || !activeElement.isConnected

      if (focusTarget?.isConnected && canRestoreFocus) {
        focusTarget.focus({ preventScroll: true })
      }
      primaryFocusTargetRef.current = null
    }

    previousOverrideIdRef.current = activeOverrideId
  }, [activeOverrideId])

  return (
    <div
      data-composer-core=""
      data-composer-active-override={activeOverrideId ?? undefined}
      className="relative flex w-full flex-col">
      {dock && (
        <div ref={measureDock} data-composer-dock="" className="pointer-events-none relative z-0 w-full">
          {dock}
        </div>
      )}
      <div
        ref={primaryLayerRef}
        data-composer-primary-layer=""
        data-composer-active-layer={primaryActive ? '' : undefined}
        inert={!primaryActive}
        aria-hidden={primaryActive ? undefined : true}
        className={
          !primaryActive
            ? 'pointer-events-none invisible absolute inset-x-0 bottom-0 z-1 w-full'
            : 'relative z-1 w-full'
        }
        onFocusCapture={(event) => {
          if (!primaryActive) return
          primaryFocusTargetRef.current = event.target
          primaryHadFocusRef.current = true
        }}
        onBlurCapture={(event) => {
          if (!primaryActive) return
          if (!event.currentTarget.contains(event.relatedTarget)) {
            primaryHadFocusRef.current = false
          }
        }}>
        <ComposerLayerActiveProvider value={layerActive && primaryActive}>
          <DecisionToolbarTargetContext value={toolbar}>{fallback}</DecisionToolbarTargetContext>
        </ComposerLayerActiveProvider>
      </div>

      {activeOverride ? (
        <div
          key={activeOverride.id}
          data-composer-override-layer=""
          data-composer-active-layer=""
          className="relative z-1 w-full">
          <ComposerLayerActiveProvider value={layerActive}>
            <DecisionToolbarRefContext value={setToolbar}>
              <ComposerDockHeightContext value={dockHeight}>
                {activeOverride.render({ className })}
              </ComposerDockHeightContext>
            </DecisionToolbarRefContext>
          </ComposerLayerActiveProvider>
        </div>
      ) : null}
    </div>
  )
}
