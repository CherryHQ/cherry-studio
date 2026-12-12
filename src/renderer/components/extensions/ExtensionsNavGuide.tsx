import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'

import { Button, Popover, PopoverAnchor, PopoverContent } from '@cherrystudio/ui'
import { dataApiService } from '@data/DataApiService'
import { usePersistCache } from '@data/hooks/useCache'
import { preferenceService } from '@data/PreferenceService'
import { useMandatoryGateOpen } from '@renderer/components/MandatoryGateProvider'
import { ipcApi } from '@renderer/ipc'
import type { McpServer } from '@shared/data/types/mcpServer'
import type { PluginCatalogItem } from '@shared/ipc/schemas/plugin'
import { isBuiltinMcpServerName } from '@shared/utils/mcp'

const TARGET_SELECTOR = '[data-ui~="sidebar.extensions"]'
const GUIDE_POPOVER_ATTR = 'data-extensions-nav-guide'
const CUTOUT_PADDING = 4
const CARD_SIDE_OFFSET = 12
const EMPTY_RECT = {
  x: 0,
  y: 0,
  width: 0,
  height: 0,
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
  toJSON: () => ({})
} as DOMRect

export interface ExtensionsNavGuideEligibilityInput {
  mcpServers: readonly Pick<McpServer, 'name' | 'installSource'>[]
  skills: readonly { source: string }[]
  plugins: readonly Pick<PluginCatalogItem, 'builtin' | 'installState'>[]
  skillSources: readonly unknown[]
}

/**
 * Returns true when persisted user state shows existing non-builtin extensions
 * (MCP servers, skills, external plugins, or custom subscription sources),
 * distinguishing upgraded users from fresh installs.
 */
export function hasPersistedExtensionsForNavGuide({
  mcpServers,
  skills,
  plugins,
  skillSources
}: ExtensionsNavGuideEligibilityInput): boolean {
  if (mcpServers.some((server) => server.installSource !== 'builtin' && !isBuiltinMcpServerName(server.name))) {
    return true
  }
  if (skills.some((skill) => skill.source !== 'builtin')) return true
  if (plugins.some((plugin) => !plugin.builtin && plugin.installState !== 'uninstalled')) return true
  return skillSources.length > 0
}

function isElementHidden(element: Element): boolean {
  let current: Element | null = element
  while (current) {
    if (current.hasAttribute('hidden') || current.getAttribute('aria-hidden') === 'true') {
      return true
    }
    if (current instanceof HTMLElement) {
      if (current.style.display === 'none' || current.style.visibility === 'hidden') {
        return true
      }
      if (typeof getComputedStyle === 'function') {
        const computed = getComputedStyle(current)
        if (computed.display === 'none' || computed.visibility === 'hidden') {
          return true
        }
      }
    }
    current = current.parentElement
  }
  return false
}

function hasBlockingDialogOpen(): boolean {
  const candidates = document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"]')
  for (const candidate of candidates) {
    if (candidate.hasAttribute(GUIDE_POPOVER_ATTR)) continue
    if (candidate.getAttribute('data-state') === 'closed') continue
    if (isElementHidden(candidate)) continue
    return true
  }
  return false
}

function sameRect(a: DOMRect | null, b: DOMRect | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height
}

function measureVisibleRect(element: HTMLElement | null): DOMRect | null {
  if (!element) return null
  const next = element.getBoundingClientRect()
  if (next.width <= 0 || next.height <= 0) return null
  return next
}

function ExtensionsNavGuideActive({ onMarkSeen }: { onMarkSeen: () => void }) {
  const { t } = useTranslation()
  const mandatoryGateOpen = useMandatoryGateOpen()

  const [target, setTarget] = useState<HTMLElement | null>(() =>
    typeof document !== 'undefined' ? document.querySelector<HTMLElement>(TARGET_SELECTOR) : null
  )
  const [blockingDialogOpen, setBlockingDialogOpen] = useState<boolean>(() =>
    typeof document !== 'undefined' ? hasBlockingDialogOpen() : false
  )
  const [rect, setRect] = useState<DOMRect | null>(null)
  const [eligible, setEligible] = useState<'pending' | 'eligible' | 'ineligible'>('pending')
  const [dismissed, setDismissed] = useState(false)

  const dismissedRef = useRef(false)
  const onMarkSeenRef = useRef(onMarkSeen)
  useEffect(() => {
    onMarkSeenRef.current = onMarkSeen
  }, [onMarkSeen])

  const dismiss = useCallback(() => {
    if (dismissedRef.current) return
    dismissedRef.current = true
    setDismissed(true)
    onMarkSeenRef.current()
  }, [])

  // Track the Extensions sidebar shortcut element and any competing modal dialogs.
  useEffect(() => {
    if (typeof document === 'undefined') return

    const syncDomState = () => {
      const nextTarget = document.querySelector<HTMLElement>(TARGET_SELECTOR)
      setTarget((prev) => (prev === nextTarget ? prev : nextTarget))
      setBlockingDialogOpen(hasBlockingDialogOpen())
    }

    syncDomState()

    const observer = new MutationObserver(syncDomState)
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-ui', 'data-state', 'hidden', 'aria-hidden', 'role', 'aria-modal', 'style']
    })

    return () => observer.disconnect()
  }, [])

  // Probe persisted extension state once after the sidebar target exists.
  const hasTarget = target !== null
  useEffect(() => {
    if (!hasTarget || eligible !== 'pending') return

    let cancelled = false

    void Promise.allSettled([
      dataApiService.get('/mcp-servers'),
      dataApiService.get('/skills'),
      ipcApi.request('plugin.catalog'),
      preferenceService.get('ui.marketplace.skill_sources')
    ]).then(([mcpResult, skillsResult, pluginsResult, sourcesResult]) => {
      if (cancelled) return

      const allFulfilled =
        mcpResult.status === 'fulfilled' &&
        skillsResult.status === 'fulfilled' &&
        pluginsResult.status === 'fulfilled' &&
        sourcesResult.status === 'fulfilled'

      const isUpgradedUser = hasPersistedExtensionsForNavGuide({
        mcpServers: mcpResult.status === 'fulfilled' ? (mcpResult.value?.items ?? []) : [],
        skills: skillsResult.status === 'fulfilled' && Array.isArray(skillsResult.value) ? skillsResult.value : [],
        plugins: pluginsResult.status === 'fulfilled' && Array.isArray(pluginsResult.value) ? pluginsResult.value : [],
        skillSources:
          sourcesResult.status === 'fulfilled' && Array.isArray(sourcesResult.value) ? sourcesResult.value : []
      })

      if (isUpgradedUser) {
        setEligible('eligible')
        return
      }

      setEligible('ineligible')
      // Only permanently mark fresh installs as seen when every probe succeeded.
      if (allFulfilled) {
        onMarkSeenRef.current()
      }
    })

    return () => {
      cancelled = true
    }
  }, [eligible, hasTarget])

  // Keep cutout and popover bounds aligned with sidebar layout/scroll changes.
  useEffect(() => {
    if (!target) {
      setRect(null)
      return
    }

    const updateRect = () => {
      const next = measureVisibleRect(target)
      setRect((prev) => (sameRect(prev, next) ? prev : next))
    }

    updateRect()

    const resizeObserver = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateRect) : null
    resizeObserver?.observe(target)
    window.addEventListener('resize', updateRect)
    window.addEventListener('scroll', updateRect, true)

    return () => {
      resizeObserver?.disconnect()
      window.removeEventListener('resize', updateRect)
      window.removeEventListener('scroll', updateRect, true)
    }
  }, [target])

  const isVisible =
    !dismissed &&
    eligible === 'eligible' &&
    !mandatoryGateOpen &&
    !blockingDialogOpen &&
    target !== null &&
    rect !== null

  // Allow clicking or keyboard-activating the spotlighted sidebar entry to both open it and dismiss.
  useEffect(() => {
    if (!isVisible || !target) return
    target.addEventListener('click', dismiss)
    return () => {
      target.removeEventListener('click', dismiss)
    }
  }, [dismiss, isVisible, target])

  const virtualRef = useMemo(
    () => ({
      current: {
        getBoundingClientRect: () => rect ?? EMPTY_RECT
      }
    }),
    [rect]
  )

  if (!isVisible) return null

  return (
    <>
      {createPortal(
        <div
          aria-hidden="true"
          data-testid="extensions-nav-guide-cutout"
          className="pointer-events-none fixed z-[79] rounded-full shadow-[0_0_0_9999px_rgb(0_0_0/0.5)] fade-in-0 animate-in duration-300 motion-reduce:animate-none"
          style={{
            left: rect.left - CUTOUT_PADDING,
            top: rect.top - CUTOUT_PADDING,
            width: rect.width + CUTOUT_PADDING * 2,
            height: rect.height + CUTOUT_PADDING * 2
          }}
        />,
        document.body
      )}
      <Popover
        open
        onOpenChange={(open) => {
          if (!open) dismiss()
        }}>
        <PopoverAnchor virtualRef={virtualRef} />
        <PopoverContent
          data-extensions-nav-guide="true"
          side="bottom"
          align="start"
          alignOffset={-CUTOUT_PADDING}
          sideOffset={CARD_SIDE_OFFSET}
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
          // Ignore programmatic focus shifts (e.g. composer autofocus on mount); outside clicks still dismiss via pointerdown.
          onFocusOutside={(event) => event.preventDefault()}
          className="w-76 overflow-hidden p-0">
          <div className="px-3.5 pt-2.5 pb-3">
            <div className="text-sm leading-5 font-semibold">{t('extensions.nav_guide.title')}</div>
            <p className="mt-0.5 text-xs leading-5 text-muted-foreground">{t('extensions.nav_guide.description')}</p>
            <div className="mt-1.5 flex items-center justify-end">
              <Button type="button" variant="emphasis" size="sm" onClick={dismiss}>
                {t('extensions.nav_guide.action')}
              </Button>
            </div>
          </div>
        </PopoverContent>
      </Popover>
    </>
  )
}

/**
 * One-time Spotlight coachmark introducing upgraded users to the Extensions entry
 * in the primary sidebar shortcut list.
 */
export function ExtensionsNavGuide() {
  const [seen, setSeen] = usePersistCache('ui.extensions.nav_guide_seen')

  const handleMarkSeen = useCallback(() => {
    setSeen(true)
  }, [setSeen])

  if (seen) return null
  return <ExtensionsNavGuideActive onMarkSeen={handleMarkSeen} />
}
