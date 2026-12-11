import { Search, X } from 'lucide-react'
import {
  type ComponentPropsWithoutRef,
  isValidElement,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
  FloatingSurface,
  Input,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Switch,
  Tooltip,
  usePortalContainer
} from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { useExitPresence } from '@renderer/hooks/useExitPresence'

type PopoverContentProps = ComponentPropsWithoutRef<typeof PopoverContent>
/**
 * Use `lazy-keep` only for high-frequency popovers where remounting list state is noticeably costly.
 * Low-frequency selectors should keep the default `destroy` behavior.
 */
export type SelectorShellMountStrategy = 'destroy' | 'lazy-keep'
const DEFAULT_COLLISION_PADDING = 12
export const DEFAULT_SELECTOR_CONTENT_HEIGHT = 344
const SELECTOR_CONTENT_POSITION_CLASS = 'animation-selector-shell-content'
const SELECTOR_PANEL_ANIMATION_CLASS = 'animation-selector-shell-panel'
const SELECTOR_EXIT_DURATION_MS = 120

export type SelectorShellLayout = {
  availableListHeight?: number
  portalContainer?: PopoverContentProps['portalContainer'] | null
  contentElement?: HTMLDivElement | null
}

export type SelectorShellSearch = {
  value: string
  onChange: (value: string) => void
  placeholder: string
  inputRef?: RefObject<HTMLInputElement | null>
  ariaControls?: string
  activeDescendant?: string
  dataTestId?: string
  autoFocus?: boolean
  spellCheck?: boolean
  onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void
}

type SelectorShellMultiSelectBase = {
  label: ReactNode
  hint?: ReactNode
  tooltip?: ReactNode
  checked: boolean
  disabled?: boolean
  onCheckedChange: (checked: boolean) => void
  dataTestId?: string
  rowTestId?: string
}

export type SelectorShellMultiSelect =
  | (SelectorShellMultiSelectBase & {
      ariaLabel?: string
      placement?: 'row'
    })
  | (SelectorShellMultiSelectBase & {
      ariaLabel: string
      placement: 'search-badge'
    })

export type SelectorShellBottomCommandAction = {
  type?: 'command'
  icon?: ReactNode
  label: ReactNode
  onClick: () => void
  disabled?: boolean
}

export type SelectorShellBottomSelectableAction = {
  type: 'selectable'
  icon?: ReactNode
  label: ReactNode
  onClick: () => void
  disabled?: boolean
  selected: boolean
}

export type SelectorShellBottomAction = SelectorShellBottomCommandAction | SelectorShellBottomSelectableAction

export type SelectorShellProps = {
  trigger: ReactNode
  open: boolean
  onOpenChange: (open: boolean) => void
  search?: SelectorShellSearch
  searchEnd?: ReactNode
  headerEnd?: ReactNode
  filterContent?: ReactNode
  multiSelect?: SelectorShellMultiSelect
  presentation?: 'popover' | 'dialog'
  dialogLabel?: string
  footerEnd?: ReactNode
  footerContent?: ReactNode
  sideContent?: ReactNode | ((layout: Pick<SelectorShellLayout, 'contentElement'>) => ReactNode)
  bottomAction?: SelectorShellBottomAction | SelectorShellBottomAction[]
  children: ReactNode | ((layout: SelectorShellLayout) => ReactNode)
  contentClassName?: string
  width?: number | string
  side?: PopoverContentProps['side']
  align?: PopoverContentProps['align']
  sideOffset?: PopoverContentProps['sideOffset']
  contentHeight?: number | string
  maxContentHeight?: number | string
  portalContainer?: PopoverContentProps['portalContainer']
  mountStrategy?: SelectorShellMountStrategy
  contentProps?: Omit<
    PopoverContentProps,
    'children' | 'className' | 'side' | 'align' | 'sideOffset' | 'portalContainer'
  >
  'data-testid'?: string
}

function parsePixelValue(value: string | null | undefined) {
  if (!value) return undefined

  const match = value.trim().match(/^(-?\d+(?:\.\d+)?)px$/)
  if (!match) return undefined

  const parsed = Number.parseFloat(match[1])
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

function parseCssSize(value: number | string | undefined) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : undefined
  }

  return parsePixelValue(value)
}

function getAvailablePopoverHeight(element: HTMLElement, contentHeight?: number | string) {
  const styles = window.getComputedStyle(element)
  const parentStyles = element.parentElement ? window.getComputedStyle(element.parentElement) : null
  const heightCandidates = [
    parsePixelValue(styles.getPropertyValue('--radix-popover-content-available-height')),
    parsePixelValue(styles.getPropertyValue('--radix-popper-available-height')),
    parsePixelValue(parentStyles?.getPropertyValue('--radix-popper-available-height')),
    parsePixelValue(styles.maxHeight),
    parseCssSize(contentHeight)
  ].filter((height): height is number => height !== undefined)

  return heightCandidates.length > 0 ? Math.min(...heightCandidates) : undefined
}

function createLocalPortalContainer() {
  if (typeof document === 'undefined') {
    return null
  }

  const element = document.createElement('div')
  element.dataset.selectorShellPortal = 'true'
  element.style.display = 'contents'
  return element
}

function toCssSize(value: number | string | undefined) {
  return typeof value === 'number' ? `${value}px` : value
}

/**
 * SelectorShell uses a positioning shell plus a visible panel.
 *
 * The outer `PopoverContent` owns Radix placement, collision sizing, and viewport
 * measurement; the inner panel owns the visible surface, padding, clipping, and
 * enter/exit transform animation. Any new ref setter for elements that affect
 * `availableListHeight` must keep the corresponding ref in the measurement
 * calculation and the ResizeObserver element list.
 */
export function SelectorShell({
  trigger,
  open,
  onOpenChange,
  search,
  searchEnd,
  headerEnd,
  filterContent,
  multiSelect,
  bottomAction,
  presentation = 'popover',
  dialogLabel,
  footerEnd,
  footerContent,
  sideContent,
  children,
  contentClassName,
  width,
  side = 'bottom',
  align = 'start',
  sideOffset = 4,
  contentHeight,
  maxContentHeight,
  portalContainer,
  mountStrategy = 'destroy',
  contentProps,
  'data-testid': dataTestId
}: SelectorShellProps) {
  const { t } = useTranslation()
  const { isPresent } = useExitPresence(open ? true : null, SELECTOR_EXIT_DURATION_MS)
  const triggerNode = isValidElement(trigger) ? trigger : <span>{trigger}</span>
  const {
    forceMount,
    hidden,
    onInteractOutside,
    onOpenAutoFocus,
    onKeyDown,
    style,
    collisionPadding = DEFAULT_COLLISION_PADDING,
    ...restContentProps
  } = contentProps ?? {}
  const isDialog = presentation === 'dialog'
  const presentationRef = useRef(presentation)
  presentationRef.current = presentation
  const [dialogElement, setDialogElement] = useState<HTMLDivElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  const [contentElement, setContentElementState] = useState<HTMLDivElement | null>(null)
  const searchRef = useRef<HTMLDivElement | null>(null)
  const filterRef = useRef<HTMLDivElement | null>(null)
  const multiSelectRef = useRef<HTMLDivElement | null>(null)
  // The visible panel owns padding after the positioning/animation split, so measurement must include it.
  const panelRef = useRef<HTMLDivElement | null>(null)
  const listBodyRef = useRef<HTMLDivElement | null>(null)
  const footerContentRef = useRef<HTMLDivElement | null>(null)
  const bottomActionRef = useRef<HTMLDivElement | null>(null)
  const internalSearchInputRef = useRef<HTMLInputElement | null>(null)
  const localPortalRootRef = useRef<HTMLDivElement | null>(null)
  const measureFrameRef = useRef<number | null>(null)
  const [localPortalContainer] = useState(createLocalPortalContainer)
  const [availableListHeight, setAvailableListHeight] = useState<number | undefined>(undefined)
  const [hasOpened, setHasOpened] = useState(open)
  const openedAtRef = useRef(0)
  const pagePortalContainer = usePortalContainer()
  const hasSearch = Boolean(search)
  const hasFilterContent = Boolean(filterContent)
  const renderMultiSelectAsSearchBadge = Boolean(search && multiSelect?.placement === 'search-badge')
  const renderMultiSelectRow = Boolean(multiSelect && !renderMultiSelectAsSearchBadge)
  const resolvedBottomActions = Array.isArray(bottomAction) ? bottomAction : bottomAction ? [bottomAction] : []
  const hasFooterContent = Boolean(footerContent)
  const hasBottomAction = resolvedBottomActions.length > 0 || Boolean(footerEnd)

  const measureAvailableListHeight = useCallback(() => {
    const contentElement = contentRef.current
    if (!contentElement) {
      setAvailableListHeight(undefined)
      return
    }

    const availablePopoverHeight = getAvailablePopoverHeight(contentElement, contentHeight)
    if (!availablePopoverHeight) {
      setAvailableListHeight(undefined)
      return
    }

    const contentStyles = window.getComputedStyle(contentElement)
    const panelStyles = panelRef.current ? window.getComputedStyle(panelRef.current) : null
    const verticalPadding =
      (parsePixelValue(contentStyles.paddingTop) ?? 0) +
      (parsePixelValue(contentStyles.paddingBottom) ?? 0) +
      (parsePixelValue(panelStyles?.paddingTop) ?? 0) +
      (parsePixelValue(panelStyles?.paddingBottom) ?? 0)
    const chromeHeight = [
      searchRef.current,
      filterRef.current,
      multiSelectRef.current,
      footerContentRef.current,
      bottomActionRef.current
    ].reduce((height, element) => height + (element?.getBoundingClientRect().height ?? 0), 0)
    const nextListHeight = Math.max(0, Math.floor(availablePopoverHeight - chromeHeight - verticalPadding))

    setAvailableListHeight((previousHeight) => (previousHeight === nextListHeight ? previousHeight : nextListHeight))
  }, [contentHeight])

  const scheduleMeasureAvailableListHeight = useCallback(() => {
    if (!open) {
      return
    }

    if (measureFrameRef.current !== null) {
      window.cancelAnimationFrame(measureFrameRef.current)
    }

    measureFrameRef.current = window.requestAnimationFrame(() => {
      measureFrameRef.current = null
      measureAvailableListHeight()
    })
  }, [measureAvailableListHeight, open])

  const setContentElement = useCallback(
    (element: HTMLDivElement | null) => {
      contentRef.current = element
      setContentElementState(element)
      setDialogElement(isDialog ? element : null)
      scheduleMeasureAvailableListHeight()
    },
    [isDialog, scheduleMeasureAvailableListHeight]
  )

  const setSearchElement = useCallback(
    (element: HTMLDivElement | null) => {
      searchRef.current = element
      scheduleMeasureAvailableListHeight()
    },
    [scheduleMeasureAvailableListHeight]
  )

  const setSearchInputElement = useCallback(
    (element: HTMLInputElement | null) => {
      internalSearchInputRef.current = element
      if (search?.inputRef) {
        search.inputRef.current = element
      }
    },
    [search?.inputRef]
  )

  const setFilterElement = useCallback(
    (element: HTMLDivElement | null) => {
      filterRef.current = element
      scheduleMeasureAvailableListHeight()
    },
    [scheduleMeasureAvailableListHeight]
  )

  const setMultiSelectElement = useCallback(
    (element: HTMLDivElement | null) => {
      multiSelectRef.current = element
      scheduleMeasureAvailableListHeight()
    },
    [scheduleMeasureAvailableListHeight]
  )

  const setPanelElement = useCallback(
    (element: HTMLDivElement | null) => {
      panelRef.current = element
      scheduleMeasureAvailableListHeight()
    },
    [scheduleMeasureAvailableListHeight]
  )

  const setListBodyElement = useCallback(
    (element: HTMLDivElement | null) => {
      listBodyRef.current = element
      scheduleMeasureAvailableListHeight()
    },
    [scheduleMeasureAvailableListHeight]
  )

  const setBottomActionElement = useCallback(
    (element: HTMLDivElement | null) => {
      bottomActionRef.current = element
      scheduleMeasureAvailableListHeight()
    },
    [scheduleMeasureAvailableListHeight]
  )

  const setFooterContentElement = useCallback(
    (element: HTMLDivElement | null) => {
      footerContentRef.current = element
      scheduleMeasureAvailableListHeight()
    },
    [scheduleMeasureAvailableListHeight]
  )

  const setLocalPortalRootElement = useCallback((element: HTMLDivElement | null) => {
    localPortalRootRef.current = element
  }, [])

  useLayoutEffect(() => {
    const root = localPortalRootRef.current
    if (!root || !localPortalContainer || portalContainer || pagePortalContainer) {
      return undefined
    }

    root.appendChild(localPortalContainer)
    return () => {
      if (localPortalContainer.parentElement === root) {
        root.removeChild(localPortalContainer)
      }
    }
  }, [localPortalContainer, pagePortalContainer, portalContainer])

  useLayoutEffect(() => {
    if (open) {
      setHasOpened(true)
    }

    if (!open) {
      setAvailableListHeight(undefined)
      return undefined
    }

    measureAvailableListHeight()

    if (typeof ResizeObserver === 'undefined') {
      return undefined
    }

    const observer = new ResizeObserver(measureAvailableListHeight)
    // Keep every element that can change availableListHeight in this observer list.
    const observedElements = [
      contentRef.current,
      panelRef.current,
      searchRef.current,
      filterRef.current,
      multiSelectRef.current,
      listBodyRef.current,
      footerContentRef.current,
      bottomActionRef.current
    ].filter((element): element is HTMLDivElement => Boolean(element))

    observedElements.forEach((element) => observer.observe(element))
    window.addEventListener('resize', measureAvailableListHeight)

    return () => {
      if (measureFrameRef.current !== null) {
        window.cancelAnimationFrame(measureFrameRef.current)
        measureFrameRef.current = null
      }
      observer.disconnect()
      window.removeEventListener('resize', measureAvailableListHeight)
    }
  }, [
    contentHeight,
    hasBottomAction,
    hasFilterContent,
    hasFooterContent,
    hasSearch,
    maxContentHeight,
    measureAvailableListHeight,
    open,
    presentation,
    renderMultiSelectRow
  ])

  useLayoutEffect(() => {
    return () => {
      if (measureFrameRef.current !== null) {
        window.cancelAnimationFrame(measureFrameRef.current)
        measureFrameRef.current = null
      }
    }
  }, [])

  useLayoutEffect(() => {
    if (open) openedAtRef.current = performance.now()
  }, [open])

  const shouldRenderContent = mountStrategy === 'lazy-keep' ? open || hasOpened : true
  const shouldForceMount = mountStrategy === 'lazy-keep' || forceMount ? true : undefined
  const resolvedPortalContainer =
    (isDialog ? dialogElement : null) ?? portalContainer ?? pagePortalContainer ?? localPortalContainer ?? undefined
  const layout = useMemo(
    () => ({ availableListHeight, portalContainer: resolvedPortalContainer ?? null, contentElement }),
    [availableListHeight, resolvedPortalContainer, contentElement]
  )
  const canRenderContent = shouldRenderContent && resolvedPortalContainer !== undefined
  const body = canRenderContent ? (typeof children === 'function' ? children(layout) : children) : null

  const panel = (
    <FloatingSurface
      ref={setPanelElement}
      className={cn(
        'flex h-full max-h-[inherit] w-full flex-col overflow-hidden pt-1',
        !isDialog && SELECTOR_PANEL_ANIMATION_CLASS
      )}
      data-selector-shell-panel="true">
      {search ? (
        <div
          ref={setSearchElement}
          className="flex h-9 items-center gap-2 border-border-subtle border-b px-3"
          data-selector-shell-chrome="search">
          <div className="relative min-w-0 flex-1">
            <Search className="-translate-y-1/2 pointer-events-none absolute top-1/2 left-0 size-3.5 text-muted-foreground" />
            <Input
              type="text"
              ref={setSearchInputElement}
              value={search.value}
              autoFocus={search.autoFocus ?? true}
              spellCheck={search.spellCheck ?? false}
              placeholder={search.placeholder}
              aria-activedescendant={search.activeDescendant}
              aria-controls={search.ariaControls}
              className={cn(
                'h-7 rounded-none border-0 bg-transparent! py-0 pr-6 pl-5 text-xs leading-7 shadow-none transition-none md:text-xs dark:bg-transparent!',
                'focus-visible:border-transparent focus-visible:ring-0',
                'placeholder:text-muted-foreground'
              )}
              data-testid={search.dataTestId}
              onChange={(event) => search.onChange(event.target.value)}
              onKeyDown={search.onKeyDown}
            />
            {search.value ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t('common.clear')}
                className="-translate-y-1/2 absolute top-1/2 right-0 size-[22px] rounded-md p-0 text-muted-foreground hover:bg-accent/40 hover:text-foreground"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  search.onChange('')
                  internalSearchInputRef.current?.focus()
                }}>
                <X className="size-2.5" aria-hidden="true" />
              </Button>
            ) : null}
          </div>
          {searchEnd || (renderMultiSelectAsSearchBadge && multiSelect) || headerEnd ? (
            <div className="flex shrink-0 items-center gap-1.5">
              {searchEnd}
              {renderMultiSelectAsSearchBadge && multiSelect ? (
                <Tooltip content={multiSelect.tooltip} delay={1500}>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={multiSelect.disabled}
                    aria-pressed={multiSelect.checked}
                    aria-label={multiSelect.ariaLabel}
                    data-testid={multiSelect.dataTestId}
                    className={cn(
                      'h-6 min-h-6 shrink-0 rounded-md px-2 text-xs',
                      multiSelect.checked
                        ? 'bg-accent text-accent-foreground hover:bg-accent'
                        : 'bg-secondary/60 hover:bg-secondary'
                    )}
                    onClick={() => multiSelect.onCheckedChange(!multiSelect.checked)}>
                    {multiSelect.label}
                  </Button>
                </Tooltip>
              ) : null}
              {headerEnd}
            </div>
          ) : null}
        </div>
      ) : null}

      {hasFilterContent ? (
        <div
          ref={setFilterElement}
          className="flex items-center justify-between gap-2 border-border-subtle border-b px-3 py-2 animate-in fade-in-0 slide-in-from-top-1 duration-150"
          data-selector-shell-chrome="filter">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">{filterContent}</div>
        </div>
      ) : null}

      {renderMultiSelectRow && multiSelect ? (
        <div
          ref={setMultiSelectElement}
          className="flex items-center justify-between gap-3 border-border border-b px-3 py-2"
          data-selector-shell-chrome="multi-select"
          data-testid={multiSelect.rowTestId}>
          <div className="flex min-w-0 flex-1 items-center gap-1 text-[10px] text-muted-foreground">
            <span className="truncate">{multiSelect.label}</span>
            {multiSelect.hint ? <span className="truncate text-muted-foreground">{multiSelect.hint}</span> : null}
          </div>
          <Switch
            checked={multiSelect.checked}
            disabled={multiSelect.disabled}
            size="sm"
            data-testid={multiSelect.dataTestId}
            onCheckedChange={multiSelect.onCheckedChange}
          />
        </div>
      ) : null}

      <div ref={setListBodyElement} className="min-h-0 flex-1 overflow-hidden" data-selector-shell-body="true">
        {body}
      </div>
      {hasFooterContent ? (
        <div
          ref={setFooterContentElement}
          className="relative z-1 shrink-0"
          data-selector-shell-chrome="footer-content">
          {footerContent}
        </div>
      ) : null}
      {hasBottomAction ? (
        <div
          ref={setBottomActionElement}
          className="relative z-1 flex shrink-0 items-end border-border-subtle border-t bg-popover"
          data-selector-shell-chrome="bottom-action">
          <div className="min-w-0 flex-1 p-1">
            {resolvedBottomActions.map((action, index) => {
              const selected = action.type === 'selectable' && action.selected

              return (
                <button
                  key={index}
                  type="button"
                  disabled={action.disabled}
                  aria-pressed={action.type === 'selectable' ? selected : undefined}
                  onClick={action.onClick}
                  className={cn(
                    'relative flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-[color] disabled:cursor-not-allowed disabled:opacity-50',
                    selected
                      ? 'bg-accent/70 text-accent-foreground'
                      : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground'
                  )}>
                  {selected ? (
                    <span
                      aria-hidden="true"
                      className="-translate-y-1/2 absolute top-1/2 left-0 block h-[60%] w-0.75 rounded-full bg-muted-foreground/60"
                    />
                  ) : null}
                  {action.icon}
                  <span className="min-w-0 flex-1 truncate">{action.label}</span>
                </button>
              )
            })}
          </div>
          {footerEnd ? <div className="shrink-0 p-1">{footerEnd}</div> : null}
        </div>
      ) : null}
    </FloatingSurface>
  )

  const resolvedSideContent = typeof sideContent === 'function' ? sideContent({ contentElement }) : sideContent

  return (
    <div ref={setLocalPortalRootElement} className="contents" data-selector-shell-root="true">
      {isDialog ? (
        <Dialog open={open} onOpenChange={onOpenChange}>
          <DialogTrigger asChild>{triggerNode}</DialogTrigger>
          <DialogContent
            ref={setContentElement}
            surface="bare"
            showCloseButton={false}
            aria-describedby={undefined}
            className={cn('block overflow-visible', contentClassName)}
            style={{
              width: toCssSize(width),
              maxWidth: 'calc(100vw - 32px)',
              top: 'calc(50% + var(--navbar-height, 44px) / 2)',
              height: toCssSize(contentHeight),
              maxHeight: 'calc(100dvh - var(--navbar-height, 44px) - 32px)'
            }}
            onOpenAutoFocus={(event) => {
              if (search && search.autoFocus !== false) {
                event.preventDefault()
                internalSearchInputRef.current?.focus()
              }
              onOpenAutoFocus?.(event)
            }}
            onCloseAutoFocus={(event) => {
              if (presentationRef.current !== 'dialog') event.preventDefault()
            }}
            onKeyDown={onKeyDown}
            data-selector-shell-content="true"
            data-testid={dataTestId}>
            <DialogTitle className="sr-only">{dialogLabel}</DialogTitle>
            {panel}
            {resolvedSideContent}
          </DialogContent>
        </Dialog>
      ) : (
        <Popover open={open} onOpenChange={onOpenChange}>
          <PopoverTrigger asChild>{triggerNode}</PopoverTrigger>
          {canRenderContent ? (
            <PopoverContent
              surface="bare"
              side={side}
              align={align}
              sideOffset={sideOffset}
              collisionPadding={collisionPadding}
              portalContainer={resolvedPortalContainer}
              forceMount={shouldForceMount}
              hidden={mountStrategy === 'lazy-keep' && !isPresent ? true : hidden}
              inert={mountStrategy === 'lazy-keep' && !open ? true : undefined}
              {...restContentProps}
              style={{
                width: toCssSize(width),
                maxWidth: 'var(--radix-popover-content-available-width)',
                height: toCssSize(contentHeight),
                maxHeight: toCssSize(maxContentHeight),
                ...style
              }}
              onInteractOutside={(event) => {
                const originalEvent = event.detail?.originalEvent
                const originalTarget = (originalEvent?.target ?? event.target) as Element | null
                if (originalTarget?.closest?.('[data-entity-context-menu-root], [data-selector-shell-submenu]')) {
                  event.preventDefault()
                }
                // Kept-mounted content defers dismissal to the click, so a press that opened it from outside must not close it.
                if (originalEvent && originalEvent.timeStamp < openedAtRef.current) {
                  event.preventDefault()
                }
                onInteractOutside?.(event)
              }}
              onOpenAutoFocus={(event) => {
                if (search && search.autoFocus !== false) {
                  event.preventDefault()
                  internalSearchInputRef.current?.focus()
                }
                onOpenAutoFocus?.(event)
              }}
              onCloseAutoFocus={(event) => {
                if (presentationRef.current !== 'popover') event.preventDefault()
                else restContentProps.onCloseAutoFocus?.(event)
              }}
              onKeyDown={onKeyDown}
              className={cn(
                'max-h-[var(--radix-popover-content-available-height)] w-90 overflow-visible',
                'motion-reduce:data-[state=closed]:hidden',
                SELECTOR_CONTENT_POSITION_CLASS,
                contentClassName
              )}
              data-selector-shell-content="true"
              ref={setContentElement}
              data-testid={dataTestId}>
              {panel}
              {resolvedSideContent}
            </PopoverContent>
          ) : null}
        </Popover>
      )}
    </div>
  )
}
