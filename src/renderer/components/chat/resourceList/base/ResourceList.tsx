import { SearchIcon, SquareMinus } from 'lucide-react'
import type { ComponentProps, ReactNode, Ref } from 'react'
import { createContext, use, useCallback, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, EmptyState as UiEmptyState, Input, MenuItem, Skeleton, Tooltip } from '@cherrystudio/ui'
import { CommandFocusScope, CommandHint } from '@renderer/components/command'
import { cn } from '@renderer/utils/style'
import type { CommandId } from '@shared/utils/command'

import {
  getResourceListOptionDomId,
  type ResourceListContextValue,
  type ResourceListItemBase,
  useResourceList,
  useResourceListActions,
  useResourceListControlsState,
  useResourceListGroupState,
  useResourceListItemAccessors,
  useResourceListMeta,
  useResourceListRowState,
  useResourceListView
} from './ResourceListContext'
import { GroupHeader, GroupShowMore } from './ResourceListGroups'
import {
  RESOURCE_LIST_ACTIVE_ROW_CLASS,
  RESOURCE_LIST_DEFAULT_ROW_LAYOUT,
  RESOURCE_LIST_DESCENDANT_FOCUS_ROW_CLASS,
  RESOURCE_LIST_INTERACTIVE_ROW_CLASS,
  RESOURCE_LIST_LABEL_CLASS,
  RESOURCE_LIST_PRESENTATION_CLASS_NAMES,
  RESOURCE_LIST_ROW_STATE_FOREGROUND_CLASS,
  RESOURCE_LIST_SELECTED_ROW_CLASS,
  RESOURCE_LIST_TITLE_FADE_CLASS,
  RESOURCE_LIST_VISUAL_ROW_CLASS,
  type ResourceListPresentation
} from './resourceListLayout'
import { ResourceListLeadingSlot, type ResourceListLeadingSlotProps } from './ResourceListLeadingSlot'
import { ResourceListProvider } from './ResourceListProvider'
import { VirtualDraggableItems, VirtualItems } from './ResourceListVirtual'
import { ResourceListArchive } from './useResourceListArchive'
import { ResourceListPermanentDelete } from './useResourceListPermanentDelete'

export type {
  ResourceListActionMap,
  ResourceListContextValue,
  ResourceListDragCapabilities,
  ResourceListFilterOption,
  ResourceListGroup,
  ResourceListGroupHeaderClickBehavior,
  ResourceListGroupHeaderKind,
  ResourceListGroupSeed,
  ResourceListItemAccessors,
  ResourceListItemBase,
  ResourceListMeta,
  ResourceListReorderPayload,
  ResourceListRevealRequest,
  ResourceListSection,
  ResourceListSortOption,
  ResourceListState,
  ResourceListStatus,
  ResourceListVariantContext,
  ResourceListView,
  ResourceListViewGroup,
  ResourceListViewSection
} from './ResourceListContext'
export type { ResourceListGroupReorderPayload, ResourceListItemReorderPayload } from './ResourceListContext'
export type { ResourceListPresentation } from './resourceListLayout'

type FrameProps = ComponentProps<'div'> & {
  presentation?: ResourceListPresentation
  active?: boolean
  ref?: Ref<HTMLDivElement>
}

const ResourceListPresentationContext = createContext<ResourceListPresentation>('left-panel')

function useResourceListPresentation() {
  return use(ResourceListPresentationContext)
}

function Frame({ className, presentation = 'left-panel', active = true, ref, ...props }: FrameProps) {
  const rootRef = useRef<HTMLDivElement>(null)
  const setRef = useCallback(
    (node: HTMLDivElement | null) => {
      rootRef.current = node
      if (typeof ref === 'function') return ref(node)
      if (ref) ref.current = node
    },
    [ref]
  )
  const meta = useResourceListMeta()
  const presentationClassNames = RESOURCE_LIST_PRESENTATION_CLASS_NAMES[presentation]

  return (
    <CommandFocusScope
      rootRef={rootRef}
      active={
        active && !props.hidden && !props.inert && props['aria-hidden'] !== true && props['aria-hidden'] !== 'true'
      }
      context={{ 'resource.focused': true }}>
      <ResourceListPresentationContext value={presentation}>
        <div
          ref={setRef}
          data-resource-list-presentation={presentation}
          data-resource-list-variant={meta.variant}
          className={cn(
            'flex min-h-0 flex-1 flex-col overflow-hidden py-1.5 text-foreground',
            presentationClassNames.frame,
            className
          )}
          {...props}
        />
      </ResourceListPresentationContext>
    </CommandFocusScope>
  )
}

type SearchProps = Omit<ComponentProps<typeof Input>, 'value' | 'onChange'> & {
  icon?: ReactNode
  wrapperClassName?: string
  ref?: Ref<HTMLInputElement>
}

function Search({ className, icon, wrapperClassName, ref, ...props }: SearchProps) {
  const actions = useResourceListActions()
  const state = useResourceListControlsState()
  const presentation = useResourceListPresentation()
  const presentationClassNames = RESOURCE_LIST_PRESENTATION_CLASS_NAMES[presentation]
  const searchIcon = icon === undefined ? <SearchIcon size={12} /> : icon

  return (
    <div className={cn(presentationClassNames.searchWrapper, wrapperClassName)}>
      <div className="relative">
        {searchIcon && (
          <span className="pointer-events-none absolute top-1/2 left-2 flex -translate-y-1/2 text-foreground-tertiary">
            {searchIcon}
          </span>
        )}
        <Input
          ref={ref}
          value={state.query}
          onChange={(event) => actions.setQuery(event.target.value)}
          className={cn(
            'border border-border-subtle bg-background-subtle pr-2 text-foreground shadow-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:bg-background focus-visible:ring-0',
            presentationClassNames.searchInput,
            searchIcon ? presentationClassNames.searchIconPadding : 'pl-2',
            className
          )}
          {...props}
        />
      </div>
    </div>
  )
}

type HeaderProps = ComponentProps<'div'> & {
  actions?: ReactNode
  count?: ReactNode
  icon?: ReactNode
  ref?: Ref<HTMLDivElement>
  title?: ReactNode
}

function Header({ actions, children, className, count, icon, ref, title, ...props }: HeaderProps) {
  const presentation = useResourceListPresentation()
  const presentationClassNames = RESOURCE_LIST_PRESENTATION_CLASS_NAMES[presentation]

  return (
    <div
      ref={ref}
      className={cn('flex shrink-0 flex-col gap-1 px-1.5', presentationClassNames.header, className)}
      {...props}>
      {(title || actions) && (
        <div className="flex h-5 items-center gap-1.5">
          {icon && (
            <span className="flex size-3.5 shrink-0 items-center justify-center text-foreground-tertiary">{icon}</span>
          )}
          <div className="flex min-w-0 flex-1 items-baseline gap-1">
            {title && <span className="truncate text-[12px] leading-4 font-medium text-muted-foreground">{title}</span>}
            {count !== undefined && (
              <span className="shrink-0 text-[12px] leading-4 font-medium text-foreground-tertiary tabular-nums">
                {count}
              </span>
            )}
          </div>
          {actions && (
            <div className="flex shrink-0 items-center gap-1.5 text-muted-foreground empty:hidden">{actions}</div>
          )}
        </div>
      )}
      {children}
    </div>
  )
}

type HeaderActionButtonProps = ComponentProps<typeof Button> & {
  ref?: Ref<HTMLButtonElement>
}

type HeaderItemProps = Omit<ComponentProps<typeof Button>, 'children' | 'command'> & {
  actions?: ReactNode
  /** When set, the button reveals this command's keyboard shortcut inline on hover. */
  command?: CommandId
  icon?: ReactNode
  label: ReactNode
  ref?: Ref<HTMLButtonElement>
}

function HeaderItem({ actions, className, command, icon, label, ref, variant = 'ghost', ...props }: HeaderItemProps) {
  return (
    <div className="flex min-h-8 items-center gap-1">
      <Button
        ref={ref}
        variant={variant}
        className={cn(
          'group min-h-8 min-w-0 justify-start gap-1.5 rounded-lg text-sm shadow-none transition-colors duration-150 hover:bg-accent/60 focus-visible:bg-accent/60 [&_svg]:size-4 [&_svg]:shrink-0',
          icon ? 'px-1.5 py-0.5' : 'px-2.5 py-1',
          command ? 'w-full shrink' : 'flex-1',
          className
        )}
        {...props}>
        {icon && <ItemLeadingSlot>{icon}</ItemLeadingSlot>}
        <span className={cn('min-w-0 flex-1 truncate text-left text-foreground', RESOURCE_LIST_LABEL_CLASS)}>
          {label}
        </span>
        {command && <CommandHint command={command} className="text-xs font-normal text-muted-foreground" />}
      </Button>
      {actions && <div className="flex shrink-0 items-center gap-1 text-muted-foreground empty:hidden">{actions}</div>}
    </div>
  )
}

function HeaderActionButton({
  className,
  ref,
  size = 'icon-navbar',
  variant = 'ghost',
  ...props
}: HeaderActionButtonProps) {
  return (
    <Button
      ref={ref}
      size={size}
      variant={variant}
      className={cn(
        'leading-none text-muted-foreground! hover:bg-muted hover:text-foreground! focus-visible:bg-muted focus-visible:text-foreground! data-[state=open]:bg-muted data-[state=open]:text-foreground! [&_.lucide:not(.lucide-custom)]:text-current! [&_svg]:block [&>svg]:size-4!',
        className
      )}
      {...props}
    />
  )
}

function GroupHeaderActionButton({
  className,
  ref,
  size = null,
  variant = 'ghost',
  ...props
}: HeaderActionButtonProps) {
  return (
    <Button
      ref={ref}
      size={size}
      variant={variant}
      className={cn(
        'inline-flex size-6 min-h-6 min-w-6 shrink-0 items-center justify-center gap-0 rounded-md p-0 leading-none text-muted-foreground! shadow-none hover:bg-muted hover:text-foreground! focus-visible:bg-muted focus-visible:text-foreground! data-[state=open]:bg-muted data-[state=open]:text-foreground! [&_.lucide:not(.lucide-custom)]:text-current! [&_svg]:block [&_svg]:size-3.5! [&_svg]:shrink-0',
        className
      )}
      {...props}
    />
  )
}

type SectionToggleMenuItemProps = Omit<ComponentProps<typeof MenuItem>, 'label' | 'icon'> & {
  collapseIcon?: ReactNode
  collapseLabel: string
  expandIcon?: ReactNode
  expandLabel: string
  sectionIds: readonly string[]
}

function SectionToggleMenuItem({
  collapseIcon,
  collapseLabel,
  disabled,
  expandIcon,
  expandLabel,
  onClick,
  sectionIds,
  ...props
}: SectionToggleMenuItemProps) {
  const actions = useResourceListActions()
  const view = useResourceListView()
  const sectionIdSet = new Set(sectionIds)
  const sections = view.sections.filter((candidate) => sectionIdSet.has(candidate.section.id))
  const groups = sections.flatMap((section) => section.groups)
  const groupIds = groups.map((group) => group.group.id)
  const expandGroupIds = [...sections.map((section) => section.section.id), ...groupIds]
  const expandedGroupIds = groups.filter((group) => !group.collapsed).map((group) => group.group.id)
  const hasExpandedGroup = expandedGroupIds.length > 0
  const isDisabled = disabled || groupIds.length === 0

  return (
    <MenuItem
      icon={hasExpandedGroup ? collapseIcon : expandIcon}
      label={hasExpandedGroup ? collapseLabel : expandLabel}
      disabled={isDisabled}
      onClick={(event) => {
        onClick?.(event)
        if (event.defaultPrevented || isDisabled) return

        if (hasExpandedGroup) {
          actions.collapseGroups(expandedGroupIds)
        } else {
          actions.expandGroups(expandGroupIds)
        }
      }}
      {...props}
    />
  )
}

type SectionCollapseActionButtonProps = Omit<HeaderActionButtonProps, 'children'> & {
  alwaysVisible?: boolean
  label: string
  sectionId: string
}

function SectionCollapseActionButton({
  alwaysVisible,
  disabled,
  label,
  onClick,
  sectionId,
  type = 'button',
  ...props
}: SectionCollapseActionButtonProps) {
  const actions = useResourceListActions()
  const view = useResourceListView()
  const section = view.sections.find((candidate) => candidate.section.id === sectionId)
  const groupIds = section?.groups.filter((group) => !group.collapsed).map((group) => group.group.id) ?? []
  const isDisabled = disabled || groupIds.length === 0

  return (
    <Tooltip title={label} delay={500}>
      <GroupHeaderActionButton
        type={type}
        aria-label={props['aria-label'] ?? label}
        disabled={isDisabled}
        onClick={(event) => {
          event.stopPropagation()
          onClick?.(event)
          if (event.defaultPrevented || isDisabled) return
          actions.collapseGroups(groupIds)
        }}
        {...props}>
        <SquareMinus className="block" />
      </GroupHeaderActionButton>
    </Tooltip>
  )
}

type FilterBarProps = ComponentProps<'div'> & {
  ref?: Ref<HTMLDivElement>
}

function FilterBar({ className, ref, ...props }: FilterBarProps) {
  const actions = useResourceListActions()
  const meta = useResourceListMeta()
  const state = useResourceListControlsState()

  if (meta.filterOptions.length === 0 && meta.sortOptions.length === 0) {
    return null
  }

  return (
    <div ref={ref} className={cn('flex flex-wrap items-center gap-1.5 p-2', className)} {...props}>
      {meta.filterOptions.map((option) => {
        const active = state.filters.includes(option.id)
        return (
          <Button
            key={option.id}
            type="button"
            size="sm"
            variant={active ? 'secondary' : 'ghost'}
            data-active={active || undefined}
            onClick={() => actions.toggleFilter(option.id)}>
            {option.label}
          </Button>
        )
      })}
      {meta.sortOptions.map((option) => {
        const active = state.sort === option.id
        return (
          <Button
            key={option.id}
            type="button"
            size="sm"
            variant={active ? 'secondary' : 'ghost'}
            data-active={active || undefined}
            onClick={() => actions.setSort(active ? null : option.id)}>
            {option.label}
          </Button>
        )
      })}
    </div>
  )
}

type ItemProps<T extends ResourceListItemBase> = ComponentProps<'div'> & {
  item: T
  ref?: Ref<HTMLDivElement>
  tooltip?: ReactNode
}

function Item<T extends ResourceListItemBase>({
  item,
  children,
  className,
  ref,
  id: elementId,
  onClick,
  onKeyDown,
  onMouseEnter,
  onMouseLeave,
  tabIndex,
  tooltip,
  ...props
}: ItemProps<T>) {
  const actions = useResourceListActions()
  const { getItemId } = useResourceListItemAccessors<T>()
  const id = getItemId(item)
  const rowState = useResourceListRowState(id)
  const content = (
    <div
      ref={ref}
      id={elementId ?? getResourceListOptionDomId(id)}
      role="option"
      aria-selected={rowState.selected}
      data-active-descendant={rowState.active && !rowState.selected ? true : undefined}
      data-selected={rowState.selected || undefined}
      data-reveal-focus={rowState.revealFocused || undefined}
      data-dragging={rowState.dragging || undefined}
      tabIndex={tabIndex ?? -1}
      className={cn(
        'group relative flex w-full cursor-pointer items-center gap-1.5 px-2.5 text-foreground transition-[color] duration-150 has-[[data-resource-list-leading-slot=true]]:px-1.5',
        RESOURCE_LIST_LABEL_CLASS,
        RESOURCE_LIST_VISUAL_ROW_CLASS,
        RESOURCE_LIST_INTERACTIVE_ROW_CLASS,
        !rowState.active && !rowState.selected && RESOURCE_LIST_DESCENDANT_FOCUS_ROW_CLASS,
        rowState.active && !rowState.selected && RESOURCE_LIST_ACTIVE_ROW_CLASS,
        rowState.selected && RESOURCE_LIST_SELECTED_ROW_CLASS,
        // Focus stays on the listbox (aria-activedescendant), so the active option draws the halo for it.
        rowState.active && 'in-[[role=listbox]:focus-visible]:outline-3',
        rowState.revealFocused && 'animation-resource-list-reveal-focus',
        className
      )}
      onClick={(event) => {
        actions.selectItem(id)
        onClick?.(event)
      }}
      onKeyDown={(event) => {
        onKeyDown?.(event)
        if (
          event.defaultPrevented ||
          event.target !== event.currentTarget ||
          event.altKey ||
          event.ctrlKey ||
          event.metaKey ||
          event.shiftKey
        ) {
          return
        }

        if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
          event.preventDefault()
          event.currentTarget.click()
        }
      }}
      onMouseEnter={(event) => {
        onMouseEnter?.(event)
      }}
      onMouseLeave={(event) => {
        onMouseLeave?.(event)
      }}
      {...props}>
      {children}
    </div>
  )

  if (!tooltip) return content

  return (
    <Tooltip content={tooltip} placement="right" sideOffset={4} delay={500} fullWidthTrigger>
      {content}
    </Tooltip>
  )
}

type RenameFieldProps<T extends ResourceListItemBase> = Omit<
  ComponentProps<typeof Input>,
  'defaultValue' | 'onKeyDown' | 'onBlur'
> & {
  item: T
  ref?: Ref<HTMLInputElement>
}

function RenameField<T extends ResourceListItemBase>({
  item,
  className,
  ref,
  onPointerDown,
  ...props
}: RenameFieldProps<T>) {
  const actions = useResourceListActions()
  const { getItemId, getItemLabel } = useResourceListItemAccessors<T>()
  const id = getItemId(item)
  const rowState = useResourceListRowState(id)
  const didCommitRef = useRef(false)
  const listboxRef = useRef<HTMLElement | null>(null)
  const setInputRef = useCallback(
    (node: HTMLInputElement | null) => {
      if (node) {
        listboxRef.current = node.closest<HTMLElement>('[role="listbox"]')
      }
      if (typeof ref === 'function') {
        ref(node)
      } else if (ref) {
        ;(ref as { current: HTMLInputElement | null }).current = node
      }
    },
    [ref]
  )

  useEffect(() => {
    if (!rowState.renaming) {
      didCommitRef.current = false
    }
  }, [rowState.renaming])

  // Safety net for ends the keydown path does not see (blur to a non-focusable
  // target, external cancel/commit): the input unmounts while focused and
  // drops focus to <body>. Hand it back to the listbox only when focus truly
  // landed on <body>, so a deliberate Tab/click target keeps focus.
  const wasRenamingRef = useRef(rowState.renaming)
  useEffect(() => {
    const wasRenaming = wasRenamingRef.current
    wasRenamingRef.current = rowState.renaming
    if (!wasRenaming || rowState.renaming) return
    const listbox = listboxRef.current
    if (!listbox) return
    const frame = requestAnimationFrame(() => {
      if (document.activeElement === document.body && listbox.isConnected) {
        listbox.focus({ preventScroll: true })
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [rowState.renaming])

  const commitRename = (name: string) => {
    if (didCommitRef.current) return
    didCommitRef.current = true
    actions.commitRename(id, name)
  }

  const restoreListboxFocus = useCallback((input: HTMLInputElement) => {
    // The input unmounts on commit/cancel, dropping focus to <body>.
    // Return it to the listbox (the single Tab stop) on the next frame, but
    // only when focus was actually dropped (or is still on the finishing
    // input) — never steal a target the user deliberately moved to.
    const listbox = input.closest<HTMLElement>('[role="listbox"]')
    if (!listbox) return
    requestAnimationFrame(() => {
      if (!listbox.isConnected) return
      const active = document.activeElement
      if (active && active !== document.body && active !== input && active !== listbox) return
      listbox.focus({ preventScroll: true })
    })
  }, [])

  if (!rowState.renaming) return null

  return (
    <Input
      ref={setInputRef}
      defaultValue={getItemLabel(item)}
      className={cn(
        // The input inherits the row's semantic foreground: callers may start renaming without first
        // selecting the row, while selected rows still carry the paired product foreground.
        // `md:text-sm` on the shared Input wins over a plain `text-[13px]`, so the responsive variant
        // has to be restated — otherwise the title grows a size the moment editing starts.
        'h-6 flex-1 border-none bg-transparent px-0 text-inherit shadow-none focus-visible:ring-0 focus-visible:outline-none md:text-[13px]',
        RESOURCE_LIST_LABEL_CLASS,
        'font-medium',
        className
      )}
      onBlur={(event) => commitRename(event.currentTarget.value)}
      onPointerDown={(event) => {
        onPointerDown?.(event)
        event.stopPropagation()
      }}
      onKeyDown={(event) => {
        // IME candidate confirmation still emits keydown; committing there would save the raw pinyin
        // buffer instead of the composed text. `keyCode === 229` is the legacy fallback.
        // Stop propagation even while composing: a composing Space/Enter would otherwise
        // bubble to the sortable keyboard sensor and start a keyboard drag, leaving a
        // stuck DragOverlay that blocks the list (#18700). Never commit/cancel mid-composition.
        // oxlint-disable-next-line no-deprecated
        if (event.nativeEvent.isComposing || event.keyCode === 229) {
          event.stopPropagation()
          return
        }
        if (event.key === 'Enter') {
          event.preventDefault()
          event.stopPropagation()
          restoreListboxFocus(event.currentTarget)
          commitRename(event.currentTarget.value)
        }
        if (event.key === ' ' || event.key === 'Spacebar') {
          event.stopPropagation()
        }
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          didCommitRef.current = true
          restoreListboxFocus(event.currentTarget)
          actions.cancelRename()
        }
      }}
      {...props}
    />
  )
}

type ItemTitleProps = ComponentProps<'span'> & {
  fade?: boolean
  ref?: Ref<HTMLSpanElement>
}

function ItemTitle({ className, fade = false, ref, ...props }: ItemTitleProps) {
  return (
    <span
      ref={ref}
      className={cn(
        'min-w-0 flex-1 truncate text-left text-foreground group-data-[selected=true]:font-medium',
        RESOURCE_LIST_ROW_STATE_FOREGROUND_CLASS,
        RESOURCE_LIST_LABEL_CLASS,
        fade && RESOURCE_LIST_TITLE_FADE_CLASS,
        className
      )}
      {...props}
    />
  )
}

type ItemLeadingSlotProps = Omit<ResourceListLeadingSlotProps, 'variant'>

function ItemLeadingSlot(props: ItemLeadingSlotProps) {
  return <ResourceListLeadingSlot variant="item" {...props} />
}

type ItemActionProps = ComponentProps<'button'> & {
  ref?: Ref<HTMLButtonElement>
}

function ItemAction({ className, ref, type = 'button', ...props }: ItemActionProps) {
  return (
    <button
      ref={ref}
      type={type}
      className={cn(
        'pointer-events-none flex size-5 shrink-0 items-center justify-center rounded-lg text-muted-foreground opacity-0 transition-[color,background-color,opacity] duration-150 [&_svg]:size-3.5 [&_svg]:shrink-0',
        'hover:bg-accent hover:text-accent-foreground!',
        'focus-visible:pointer-events-auto focus-visible:bg-accent focus-visible:text-accent-foreground! focus-visible:opacity-100',
        RESOURCE_LIST_ROW_STATE_FOREGROUND_CLASS,
        'group-hover:pointer-events-auto group-hover:opacity-100 aria-pressed:pointer-events-auto aria-pressed:opacity-100 data-[deleting=true]:pointer-events-auto data-[deleting=true]:opacity-100 no-hover:pointer-events-auto no-hover:opacity-100',
        className
      )}
      {...props}
    />
  )
}

type ItemActionsProps = ComponentProps<'div'> & {
  active?: boolean
  pinned?: boolean
  ref?: Ref<HTMLDivElement>
}

function ItemActions({ active, children, className, pinned, ref, ...props }: ItemActionsProps) {
  return (
    <div
      ref={ref}
      data-active={active || undefined}
      data-pinned={pinned || undefined}
      data-resource-list-item-actions="true"
      className={cn(
        'pointer-events-none -mr-1 -ml-1.5 grid shrink-0 grid-cols-[0fr] opacity-0 transition-[grid-template-columns,opacity] duration-150 group-has-[[data-resource-list-leading-slot=true]]:mr-0 motion-reduce:transition-none',
        // Keep the title anchor stable when the pointer enters its portaled preview.
        'group-has-[[data-slot=hover-card-trigger][data-state=open]]:grid-cols-[1fr]',
        'group-hover:pointer-events-auto group-hover:grid-cols-[1fr] group-hover:opacity-100 focus-within:pointer-events-auto focus-within:grid-cols-[1fr] focus-within:opacity-100 data-[active=true]:pointer-events-auto data-[active=true]:grid-cols-[1fr] data-[active=true]:opacity-100 data-[pinned=true]:pointer-events-auto data-[pinned=true]:grid-cols-[1fr] data-[pinned=true]:opacity-100 no-hover:pointer-events-auto no-hover:grid-cols-[1fr] no-hover:opacity-100',
        className
      )}
      {...props}>
      {/* The cancelled 3px padding keeps focus halos inside the clip the reveal animation needs. */}
      <div className="-m-[3px] flex min-w-0 items-center overflow-hidden p-[3px]">{children}</div>
    </div>
  )
}

const ITEM_TRAILING_SLOT_LAYER_CLASS =
  'pointer-events-none absolute inset-0 flex items-center justify-center transition-opacity duration-150 empty:hidden no-hover:static no-hover:inset-auto no-hover:opacity-100!'

const ITEM_TRAILING_SLOT_HOVER_BASE_LAYER_CLASS =
  'absolute inset-0 flex items-center justify-center transition-opacity duration-150 empty:hidden no-hover:static no-hover:inset-auto no-hover:opacity-100!'

const ITEM_TRAILING_SLOT_BASE_YIELD_CLASS =
  'group-hover:opacity-0 group-has-[[data-slot=hover-card-trigger][data-state=open]]:opacity-0 group-has-[[data-resource-list-item-actions]:focus-within]:opacity-0 group-has-[[data-resource-list-item-actions][data-active=true]]:opacity-0'

const ITEM_TRAILING_SLOT_ACTIONS_VISIBILITY_CLASS =
  'pointer-events-none opacity-0 transition-opacity duration-150 group-hover:pointer-events-auto group-hover:opacity-100 group-has-[[data-slot=hover-card-trigger][data-state=open]]:pointer-events-auto group-has-[[data-slot=hover-card-trigger][data-state=open]]:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100 data-[active=true]:pointer-events-auto data-[active=true]:opacity-100 data-[pinned=true]:pointer-events-auto data-[pinned=true]:opacity-100 no-hover:static no-hover:inset-auto no-hover:pointer-events-auto no-hover:opacity-100'

const ITEM_TRAILING_SLOT_ACTIONS_CLASS = cn(
  'absolute inset-0 flex items-center justify-center',
  ITEM_TRAILING_SLOT_ACTIONS_VISIBILITY_CLASS
)

const ITEM_TRAILING_SLOT_ACTIONS_BEFORE_CLASS =
  'pointer-events-none grid shrink-0 grid-cols-[0fr] opacity-0 transition-[grid-template-columns,opacity] duration-150 motion-reduce:transition-none group-hover:pointer-events-auto group-hover:grid-cols-[1fr] group-hover:opacity-100 group-has-[[data-slot=hover-card-trigger][data-state=open]]:pointer-events-auto group-has-[[data-slot=hover-card-trigger][data-state=open]]:grid-cols-[1fr] group-has-[[data-slot=hover-card-trigger][data-state=open]]:opacity-100 focus-within:pointer-events-auto focus-within:grid-cols-[1fr] focus-within:opacity-100 data-[active=true]:pointer-events-auto data-[active=true]:grid-cols-[1fr] data-[active=true]:opacity-100 data-[pinned=true]:pointer-events-auto data-[pinned=true]:grid-cols-[1fr] data-[pinned=true]:opacity-100 no-hover:pointer-events-auto no-hover:grid-cols-[1fr] no-hover:opacity-100'

type ItemTrailingSlotProps = Omit<ComponentProps<'span'>, 'children'> & {
  active?: boolean
  pinned?: boolean
  /** Keep the base layer visible and hoverable, expanding row actions in-flow before it when base content exists. */
  baseHoverPriority?: boolean
  /** Replaces the base content and row actions while a shortcut hint is held. */
  hint?: ReactNode
  /** Persistent at-rest content such as a status indicator or a fallback icon. */
  children?: ReactNode
  /** Row actions revealed on hover, focus, or active state. */
  actions?: ReactNode
  ref?: Ref<HTMLSpanElement>
}

function ItemTrailingSlot({
  active,
  pinned,
  baseHoverPriority = false,
  hint,
  children,
  actions,
  className,
  ref,
  ...props
}: ItemTrailingSlotProps) {
  const hasHint = hint != null
  const hasBase = children != null
  const hasActions = actions != null
  // A pinned rail stays expanded at rest, so its base content sits beside it instead of beneath it.
  const flowLayout = Boolean(pinned) && !hasHint
  // Only reserve a before-base rail when base content is actually present; otherwise actions fill the slot directly.
  const keepBaseOnHover = baseHoverPriority && hasBase && !flowLayout && !hasHint

  return (
    <span
      ref={ref}
      data-resource-list-trailing-slot="true"
      className={cn(
        'relative flex shrink-0 items-center justify-center',
        flowLayout
          ? 'gap-1'
          : keepBaseOnHover
            ? '-mr-1 group-has-[[data-resource-list-leading-slot=true]]:mr-0'
            : '-mr-1 size-5 group-has-[[data-resource-list-leading-slot=true]]:mr-0',
        !keepBaseOnHover && 'no-hover:h-auto no-hover:w-auto no-hover:gap-1',
        className
      )}
      {...props}>
      {hasHint ? (
        <span
          data-resource-list-trailing-slot-layer="hint"
          className={cn(ITEM_TRAILING_SLOT_LAYER_CLASS, 'no-hover:w-auto')}>
          {hint}
        </span>
      ) : keepBaseOnHover ? (
        <>
          {hasActions && (
            <span
              data-resource-list-trailing-slot-layer="actions"
              data-resource-list-item-actions="true"
              data-active={active || undefined}
              data-pinned={pinned || undefined}
              className={ITEM_TRAILING_SLOT_ACTIONS_BEFORE_CLASS}>
              {/* The cancelled 3px padding keeps focus halos inside the clip the reveal animation needs. */}
              <span className="-m-[3px] flex min-w-0 items-center overflow-hidden p-[3px]">
                <span className="mr-0.5 flex shrink-0 items-center justify-center">{actions}</span>
              </span>
            </span>
          )}
          <span
            data-resource-list-trailing-slot-layer="base"
            className="flex size-5 shrink-0 items-center justify-center empty:hidden">
            {children}
          </span>
        </>
      ) : (
        <>
          {hasBase && (
            <span
              data-resource-list-trailing-slot-layer="base"
              className={cn(
                baseHoverPriority ? ITEM_TRAILING_SLOT_HOVER_BASE_LAYER_CLASS : ITEM_TRAILING_SLOT_LAYER_CLASS,
                !baseHoverPriority && hasActions && ITEM_TRAILING_SLOT_BASE_YIELD_CLASS,
                flowLayout && 'static'
              )}>
              {children}
            </span>
          )}
          {hasActions && (
            <span
              data-resource-list-trailing-slot-layer="actions"
              data-resource-list-item-actions="true"
              data-active={active || undefined}
              data-pinned={pinned || undefined}
              className={cn(ITEM_TRAILING_SLOT_ACTIONS_CLASS, flowLayout && 'static')}>
              {actions}
            </span>
          )}
        </>
      )}
    </span>
  )
}

type BodyProps<T extends ResourceListItemBase> = {
  draggable?: boolean
  emptyFallback?: ReactNode
  errorFallback?: ReactNode
  listRef?: Ref<HTMLDivElement>
  renderItem: (item: T, context: ResourceListContextValue<T>) => ReactNode
  virtualClassName?: string
  /** Accessible name forwarded to the listbox scroller in both the plain and draggable paths. */
  ariaLabel?: string
}

function Body<T extends ResourceListItemBase>({
  draggable = false,
  emptyFallback,
  errorFallback,
  listRef,
  renderItem,
  virtualClassName,
  ariaLabel
}: BodyProps<T>) {
  const state = useResourceListControlsState()
  const view = useResourceListView<T>()
  const presentation = useResourceListPresentation()
  const resolvedVirtualClassName = cn(RESOURCE_LIST_PRESENTATION_CLASS_NAMES[presentation].body, virtualClassName)

  if (state.status === 'loading') {
    return <LoadingState />
  }

  if (state.status === 'error') {
    return errorFallback ?? <ErrorState />
  }

  if (view.items.length === 0 && view.groups.length === 0 && view.sections.length === 0) {
    return emptyFallback ?? <EmptyState />
  }

  if (draggable) {
    return (
      <VirtualDraggableItems
        ref={listRef}
        className={resolvedVirtualClassName}
        ariaLabel={ariaLabel}
        renderItem={renderItem}
      />
    )
  }

  return (
    <VirtualItems ref={listRef} className={resolvedVirtualClassName} ariaLabel={ariaLabel} renderItem={renderItem} />
  )
}

type EmptyStateProps = ComponentProps<typeof UiEmptyState>

function EmptyState(props: EmptyStateProps) {
  return <UiEmptyState compact {...props} />
}

type LoadingStateProps = ComponentProps<'div'> & {
  ref?: Ref<HTMLDivElement>
}

const RESOURCE_LIST_LOADING_GROUPS = [
  { id: 'primary', headerWidth: 'w-20', itemWidths: ['w-36', 'w-28', 'w-32'] },
  { id: 'secondary', headerWidth: 'w-16', itemWidths: ['w-32', 'w-24'] }
] as const

function LoadingState({ className, ref, ...props }: LoadingStateProps) {
  return (
    <div ref={ref} className={cn('flex flex-col px-2.5 py-1.5', className)} {...props}>
      {RESOURCE_LIST_LOADING_GROUPS.map((group) => (
        <div key={group.id} data-resource-list-loading-group="true" className="flex flex-col pb-1">
          <div
            data-resource-list-loading-group-header="true"
            className={cn('flex items-center gap-1.5 px-1.5 pt-2 pb-1', RESOURCE_LIST_DEFAULT_ROW_LAYOUT.className)}>
            <ResourceListLeadingSlot variant="loading">
              <Skeleton data-slot="skeleton" className="size-5 shrink-0 rounded-md" />
            </ResourceListLeadingSlot>
            <Skeleton data-slot="skeleton" className={cn('h-3 rounded-sm', group.headerWidth)} />
          </div>
          {group.itemWidths.map((width, index) => (
            <div
              key={`${group.id}-${index}`}
              data-resource-list-loading-item="true"
              className={cn(
                'mb-1.5 flex w-full items-center gap-1.5 px-1.5 last:mb-0',
                RESOURCE_LIST_VISUAL_ROW_CLASS
              )}>
              <ResourceListLeadingSlot variant="loading">
                <Skeleton data-slot="skeleton" className="size-5 shrink-0 rounded-md" />
              </ResourceListLeadingSlot>
              <Skeleton data-slot="skeleton" className={cn('h-3 rounded-sm', width)} />
              <Skeleton data-slot="skeleton" className="ml-auto size-5 shrink-0 rounded-md opacity-60" />
            </div>
          ))}
        </div>
      ))}
    </div>
  )
}

type ErrorStateProps = ComponentProps<'div'> & {
  message?: ReactNode
  ref?: Ref<HTMLDivElement>
}

function ErrorState({ className, message, ref, children, ...props }: ErrorStateProps) {
  const { t } = useTranslation()

  return (
    <div
      ref={ref}
      role="alert"
      className={cn(
        'm-2 rounded-md border border-error-border bg-error-subtle p-3 text-sm text-error-subtle-foreground',
        className
      )}
      {...props}>
      {message ?? children ?? t('error.boundary.default.message')}
    </div>
  )
}

const ResourceList = {
  Provider: ResourceListProvider,
  Frame,
  Header,
  HeaderActionButton,
  GroupHeaderActionButton,
  SectionCollapseActionButton,
  SectionToggleMenuItem,
  HeaderItem,
  Search,
  FilterBar,
  GroupHeader,
  GroupShowMore,
  Body,
  VirtualItems,
  VirtualDraggableItems,
  Item,
  ItemAction,
  ItemActions,
  ItemTrailingSlot,
  ItemLeadingSlot,
  ItemTitle,
  RenameField,
  EmptyState,
  LoadingState,
  ErrorState,
  Archive: ResourceListArchive,
  PermanentDelete: ResourceListPermanentDelete
}

export type { ResourceListArchiveProps } from './useResourceListArchive'
export { ResourceListArchive } from './useResourceListArchive'
export type { ResourceListPermanentDeleteProps } from './useResourceListPermanentDelete'
export { useResourceListPermanentDelete } from './useResourceListPermanentDelete'
export {
  ResourceList,
  useResourceList,
  useResourceListActions,
  useResourceListControlsState,
  useResourceListGroupState,
  useResourceListItemAccessors,
  useResourceListMeta,
  useResourceListRowState,
  useResourceListView
}
