import { GripVertical, RotateCcw } from 'lucide-react'
import type { ComponentProps, ReactNode } from 'react'
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Popover, PopoverAnchor, PopoverContent, ReorderableList, Switch, Tooltip } from '@cherrystudio/ui'
import {
  useComposerToolLauncherController,
  useComposerToolLauncherVersion
} from '@renderer/components/composer/ComposerToolRuntime'
import type { ComposerUnifiedPanelControl } from '@renderer/components/composer/quickPanel'
import { getComposerToolbarManifestsForScope } from '@renderer/components/composer/tools/toolbarManifests'
import type { ComposerToolScope } from '@renderer/components/composer/tools/types'
import type { QuickPanelInputAdapter } from '@renderer/components/QuickPanel'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'

import { COMPOSER_SEND_ACCESSORY_BUTTON_CLASS } from './ComposerControlScaffolding'

/** Variant-provided shortcut that is not backed by a launcher (e.g. agent skills). */
export interface ComposerToolbarCustomTool {
  id: string
  label: string
  icon: ReactNode
  disabled?: boolean
  /** When true, the pinned shortcut uses the same accent activation treatment as launcher tools. */
  active?: boolean
  /** Places the tool first in the default customize-menu order while keeping it reorderable. */
  customizePlacement?: 'leading'
  /** Defaults to true for category shortcuts that need the unified panel. */
  requiresPanel?: boolean
  /** Allows model-independent actions to remain usable before a model is configured. */
  availableWithoutModel?: boolean
  onSelect: (args: { inputAdapter?: QuickPanelInputAdapter; unifiedPanelControl?: ComposerUnifiedPanelControl }) => void
}

interface ShortcutCandidate {
  id: string
  label: ReactNode | string
  actionLabel: ReactNode | string
  icon: ReactNode
  customizePlacement?: 'leading'
  active: boolean
  disabled: boolean
  disabledReason?: ReactNode | string
  /** Hint shown even when clickable (e.g. Attachment "image not supported" in doc-only mode). */
  tooltip?: ReactNode | string
  /**
   * Popup announced via `aria-haspopup`: `'menu'` opens the unified panel, `'dialog'`
   * opens a modal (e.g. the attachment picker). Absent for plain toggle commands.
   */
  haspopup?: 'menu' | 'dialog'
  /** True only for genuine on/off toggles (command launchers); drives `aria-pressed`. */
  toggle: boolean
  /** Runtime state and action have been registered for the current model/context. */
  resolved: boolean
  /** Model-independent actions bypass the shared model-required guard. */
  availableWithoutModel?: boolean
  select: () => void
}

interface ComposerToolbarShortcutsProps {
  scope: ComposerToolScope
  pinnedIds: readonly string[]
  onPinnedIdsChange: (next: string[]) => void
  onResetPinnedIds: () => void
  /** True when the pinned list already equals the default — disables the reset control. */
  isDefault: boolean
  customTools?: readonly ComposerToolbarCustomTool[]
  hiddenIds?: readonly string[]
  customizeOpen: boolean
  onCustomizeOpenChange: (open: boolean) => void
  /** True only after model resolution has completed without an available model. */
  isModelUnavailable?: boolean
  inputAdapter?: QuickPanelInputAdapter
  unifiedPanelControl?: ComposerUnifiedPanelControl
}

interface CustomizeRow {
  id: string
  candidate?: ShortcutCandidate
}

interface CustomizeOrderState {
  preferredOrder: string[]
  syncedPinnedIds: readonly string[]
  pendingPinnedIds: readonly string[] | null
}

const CUSTOMIZE_ROW_CLASS =
  'group/row flex min-h-8 items-center gap-1.5 rounded-md py-1 ps-1.25 pe-2 transition-colors duration-100 ease-out hover:bg-accent'
const CUSTOMIZE_ROW_ICON_CLASS =
  'flex size-3.5 shrink-0 items-center justify-center text-muted-foreground [&>svg]:!size-3.5'
const TOOLBAR_ICON_CLASS = 'flex size-[18px] shrink-0 items-center justify-center [&>svg]:!size-[18px]'

type ComposerToolbarButtonProps = Pick<ShortcutCandidate, 'label' | 'icon' | 'select'> &
  Partial<
    Pick<
      ShortcutCandidate,
      'actionLabel' | 'active' | 'disabled' | 'disabledReason' | 'tooltip' | 'haspopup' | 'toggle' | 'resolved'
    >
  > & {
    blockedByMissingModel?: boolean
  }

export function ComposerToolbarButton({
  label,
  actionLabel = label,
  icon,
  select,
  active = false,
  disabled,
  disabledReason,
  tooltip = label,
  haspopup,
  toggle,
  resolved = true,
  blockedByMissingModel
}: ComposerToolbarButtonProps) {
  return (
    <Tooltip
      content={disabled && disabledReason ? disabledReason : tooltip}
      placement="top"
      isDisabled={blockedByMissingModel}>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className={cn(
          COMPOSER_SEND_ACCESSORY_BUTTON_CLASS,
          'disabled:pointer-events-none',
          !resolved && 'disabled:opacity-100',
          active && 'bg-accent'
        )}
        aria-label={typeof actionLabel === 'string' ? actionLabel : undefined}
        aria-haspopup={blockedByMissingModel ? undefined : haspopup}
        aria-pressed={!blockedByMissingModel && toggle && resolved ? active : undefined}
        disabled={!blockedByMissingModel && disabled}
        data-active={active || undefined}
        onClick={select}>
        <span data-slot="composer-toolbar-icon" className={TOOLBAR_ICON_CLASS}>
          {icon}
        </span>
      </Button>
    </Tooltip>
  )
}

const haveSameOrder = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((id, index) => id === right[index])

const reconcileCustomizeOrder = (
  preferredOrder: readonly string[],
  pinnedIds: readonly string[],
  candidateIds: readonly string[],
  leadingCandidateIds: readonly string[]
) => {
  const availableIds = new Set([...pinnedIds, ...candidateIds])
  const nextOrder: string[] = []
  const seenIds = new Set<string>()

  for (const id of [...preferredOrder, ...leadingCandidateIds, ...pinnedIds, ...candidateIds]) {
    if (availableIds.has(id) && !seenIds.has(id)) {
      seenIds.add(id)
      nextOrder.push(id)
    }
  }

  return nextOrder
}

/**
 * User-customizable persistent tool shortcut bar shared by the composer variants.
 * Renders known pinned ids immediately from the scope manifest, then overlays live
 * launcher state and actions when the model runtime registers. Unknown stale ids stay
 * in the preference untouched. The customize popover (opened from the "+" panel's
 * bottom-fixed item) keeps all candidates in one draggable list, with a switch toggling
 * whether each tool is pinned.
 */
export const ComposerToolbarShortcuts = ({
  scope,
  pinnedIds,
  onPinnedIdsChange,
  onResetPinnedIds,
  isDefault,
  customTools,
  hiddenIds,
  customizeOpen,
  onCustomizeOpenChange,
  isModelUnavailable,
  inputAdapter,
  unifiedPanelControl
}: ComposerToolbarShortcutsProps) => {
  const { t } = useTranslation()
  const { getLaunchers, dispatchLauncher } = useComposerToolLauncherController()
  const toolLaunchersVersion = useComposerToolLauncherVersion()
  const panelUnavailable = !unifiedPanelControl?.available
  const toolbarManifests = useMemo(() => getComposerToolbarManifestsForScope(scope, t), [scope, t])
  const toolbarManifestById = useMemo(
    () => new Map(toolbarManifests.map((manifest) => [manifest.id, manifest])),
    [toolbarManifests]
  )
  const toolbarLaunchers = useMemo(() => {
    void toolLaunchersVersion
    return getLaunchers('popover')
  }, [getLaunchers, toolLaunchersVersion])
  // Thinking and permission-mode icons convey live state. Keep the last resolved
  // icon through launcher handoffs instead of flashing the generic manifest icon.
  const lastResolvedIconById = useRef<Map<string, ReactNode>>(new Map())

  useLayoutEffect(() => {
    for (const launcher of toolbarLaunchers) {
      if (toolbarManifestById.has(launcher.id)) {
        lastResolvedIconById.current.set(launcher.id, launcher.icon)
      }
    }
  }, [toolbarLaunchers, toolbarManifestById])

  const candidates = useMemo<ShortcutCandidate[]>(() => {
    const manifestCandidates = toolbarManifests.map((manifest): ShortcutCandidate => {
      const opensPanel = manifest.kind === 'group' || manifest.kind === 'panel'
      return {
        id: manifest.id,
        label: manifest.label,
        actionLabel: manifest.label,
        icon: lastResolvedIconById.current.get(manifest.id) ?? manifest.icon,
        active: false,
        disabled: true,
        haspopup: opensPanel ? 'menu' : manifest.kind === 'dialog' ? 'dialog' : undefined,
        toggle: manifest.kind === 'command',
        resolved: false,
        availableWithoutModel: manifest.availableWithoutModel,
        select: () => undefined
      }
    })
    const launcherCandidates = toolbarLaunchers.map((launcher): ShortcutCandidate => {
      const manifest = toolbarManifestById.get(launcher.id)
      // group/panel launchers open the unified panel; dialog launchers open a modal
      // (attachment picker); command launchers are plain on/off toggles.
      const kind = manifest?.kind ?? launcher.kind
      const opensPanel = kind === 'group' || kind === 'panel'
      const label = manifest?.label ?? launcher.label
      return {
        id: launcher.id,
        label,
        actionLabel: manifest?.kind === 'command' ? launcher.label : label,
        icon: launcher.icon,
        active: Boolean(launcher.active),
        disabled: Boolean(launcher.disabled) || (opensPanel && panelUnavailable),
        disabledReason: launcher.disabledReason,
        tooltip: launcher.tooltip,
        haspopup: opensPanel ? 'menu' : kind === 'dialog' ? 'dialog' : undefined,
        toggle: kind === 'command',
        resolved: true,
        availableWithoutModel: manifest?.availableWithoutModel,
        select: opensPanel
          ? () =>
              unifiedPanelControl?.open({
                launcherId: launcher.id,
                searchText: typeof label === 'string' ? label : undefined
              })
          : () => dispatchLauncher(launcher, { source: 'popover', inputAdapter })
      }
    })
    const customCandidates = (customTools ?? []).map((tool): ShortcutCandidate => {
      const requiresPanel = tool.requiresPanel ?? true
      return {
        id: tool.id,
        label: tool.label,
        actionLabel: tool.label,
        icon: tool.icon,
        customizePlacement: tool.customizePlacement,
        active: Boolean(tool.active),
        disabled: Boolean(tool.disabled) || (requiresPanel && panelUnavailable),
        haspopup: requiresPanel ? 'menu' : undefined,
        toggle: false,
        resolved: true,
        availableWithoutModel: tool.availableWithoutModel,
        select: () => tool.onSelect({ inputAdapter, unifiedPanelControl })
      }
    })

    const candidateById = new Map<string, ShortcutCandidate>()
    const candidateOrder: string[] = []
    for (const candidate of [...manifestCandidates, ...customCandidates, ...launcherCandidates]) {
      if (!candidateById.has(candidate.id)) candidateOrder.push(candidate.id)
      candidateById.set(candidate.id, candidate)
    }
    return candidateOrder.filter((id) => !hiddenIds?.includes(id)).map((id) => candidateById.get(id)!)
  }, [
    customTools,
    hiddenIds,
    dispatchLauncher,
    inputAdapter,
    panelUnavailable,
    toolbarLaunchers,
    toolbarManifestById,
    toolbarManifests,
    unifiedPanelControl
  ])

  const candidateById = useMemo(() => new Map(candidates.map((candidate) => [candidate.id, candidate])), [candidates])

  // Unknown stale ids keep their row so reordering preserves them in the
  // preference; manifest-backed rows remain visible before runtime registration.
  const pinnedRows = useMemo<CustomizeRow[]>(
    () => pinnedIds.map((id) => ({ id, candidate: candidateById.get(id) })),
    [candidateById, pinnedIds]
  )
  const visiblePinnedRows = useMemo(() => pinnedRows.filter((row) => row.candidate), [pinnedRows])
  const pinnedIdSet = useMemo(() => new Set(pinnedIds), [pinnedIds])
  const candidateIds = useMemo(() => candidates.map((candidate) => candidate.id), [candidates])
  const leadingCandidateIds = useMemo(
    () => candidates.filter((candidate) => candidate.customizePlacement === 'leading').map((candidate) => candidate.id),
    [candidates]
  )
  const [customizeOrderState, setCustomizeOrderState] = useState<CustomizeOrderState>(() => ({
    preferredOrder: [],
    syncedPinnedIds: pinnedIds,
    pendingPinnedIds: null
  }))

  if (!haveSameOrder(customizeOrderState.syncedPinnedIds, pinnedIds)) {
    const isLocalPreferenceUpdate =
      customizeOrderState.pendingPinnedIds !== null && haveSameOrder(customizeOrderState.pendingPinnedIds, pinnedIds)

    // Adjust before rendering children so external updates and optimistic rollbacks
    // never commit a frame using the stale local full-list order.
    setCustomizeOrderState({
      preferredOrder: isLocalPreferenceUpdate ? customizeOrderState.preferredOrder : [],
      syncedPinnedIds: pinnedIds,
      pendingPinnedIds: null
    })
  }

  const customizeOrderIds = useMemo(
    () => reconcileCustomizeOrder(customizeOrderState.preferredOrder, pinnedIds, candidateIds, leadingCandidateIds),
    [candidateIds, customizeOrderState.preferredOrder, leadingCandidateIds, pinnedIds]
  )
  const customizeRows = useMemo<CustomizeRow[]>(
    () => customizeOrderIds.map((id) => ({ id, candidate: candidateById.get(id) })),
    [candidateById, customizeOrderIds]
  )
  const visibleCustomizeRows = useMemo(() => customizeRows.filter((row) => row.candidate), [customizeRows])

  const customizeLabel = t('chat.input.toolbar.customize')
  const customizeTitleId = useId()

  const requestPinnedIdsChange = (nextPinnedIds: string[]) => {
    setCustomizeOrderState((current) => ({ ...current, pendingPinnedIds: nextPinnedIds }))
    onPinnedIdsChange(nextPinnedIds)
  }

  const togglePinned = (id: string, checked: boolean) => {
    const nextPinnedIdSet = new Set(pinnedIds)
    if (checked) {
      nextPinnedIdSet.add(id)
    } else {
      nextPinnedIdSet.delete(id)
    }
    requestPinnedIdsChange(customizeOrderIds.filter((candidateId) => nextPinnedIdSet.has(candidateId)))
  }

  const reorderCustomizeRows = (nextRows: CustomizeRow[]) => {
    const nextOrderIds = nextRows.map((row) => row.id)
    setCustomizeOrderState((current) => ({ ...current, preferredOrder: nextOrderIds }))

    const nextPinnedIds = nextOrderIds.filter((id) => pinnedIdSet.has(id))
    if (nextPinnedIds.length !== pinnedIds.length || nextPinnedIds.some((id, index) => id !== pinnedIds[index])) {
      requestPinnedIdsChange(nextPinnedIds)
    }
  }

  const resetPinnedIds = () => {
    setCustomizeOrderState({ preferredOrder: [], syncedPinnedIds: pinnedIds, pendingPinnedIds: null })
    onResetPinnedIds()
  }
  const showModelRequiredToast = () => toast.error(t('code.model_required'))

  // Localized drag feedback so screen readers announce tool names, not internal ids (e.g. "web-search").
  const dragAccessibility = useMemo(() => {
    const nameOf = (id: string | number) => {
      const label = candidateById.get(String(id))?.label
      return typeof label === 'string' ? label : String(id)
    }
    return {
      screenReaderInstructions: { draggable: t('chat.input.toolbar.drag.instructions') },
      announcements: {
        onDragStart: ({ activeId }) => t('chat.input.toolbar.drag.picked_up', { name: nameOf(activeId) }),
        onDragOver: ({ activeId, overId }) =>
          overId !== null
            ? t('chat.input.toolbar.drag.over', { name: nameOf(activeId), over: nameOf(overId) })
            : undefined,
        onDragEnd: ({ activeId }) => t('chat.input.toolbar.drag.dropped', { name: nameOf(activeId) }),
        onDragCancel: ({ activeId }) => t('chat.input.toolbar.drag.cancelled', { name: nameOf(activeId) })
      }
    } satisfies ComponentProps<typeof ReorderableList<CustomizeRow>>['accessibility']
  }, [candidateById, t])

  return (
    <Popover open={customizeOpen} onOpenChange={onCustomizeOpenChange}>
      <PopoverAnchor asChild>
        <div className="flex min-h-8 shrink-0 items-center gap-1.5">
          {visiblePinnedRows.map(({ candidate }) => {
            const shortcut = candidate!
            const blockedByMissingModel = isModelUnavailable && !shortcut.availableWithoutModel
            return (
              <ComposerToolbarButton
                key={shortcut.id}
                {...shortcut}
                blockedByMissingModel={blockedByMissingModel}
                select={blockedByMissingModel ? showModelRequiredToast : shortcut.select}
              />
            )
          })}
        </div>
      </PopoverAnchor>
      {/* The "+" panel entry restores focus to the editor right after opening; ignore
          focus-outside so that restore doesn't instantly dismiss. Pointer-down outside
          still closes the popover. */}
      <PopoverContent
        side="top"
        sideOffset={8}
        align="start"
        className="w-58 max-w-[calc(100vw_-_24px)] p-1.5"
        aria-labelledby={customizeTitleId}
        onFocusOutside={(event) => event.preventDefault()}>
        <div id={customizeTitleId} className="px-2 py-1 text-xs font-medium text-muted-foreground">
          {customizeLabel}
        </div>
        <ReorderableList
          items={customizeRows}
          visibleItems={visibleCustomizeRows}
          getId={(row) => row.id}
          onReorder={reorderCustomizeRows}
          direction="vertical"
          gap={1}
          // The drag activator lives on the grip handle (below), not the whole row,
          // so the row stays non-interactive and the Switch keeps its own control boundary.
          dragHandle
          accessibility={dragAccessibility}
          itemStyle={{ cursor: 'default' }}
          renderItem={(row, _index, { dragging, dragHandleProps }) => {
            const candidate = row.candidate
            if (!candidate) return null
            const label = typeof candidate.label === 'string' ? candidate.label : undefined
            const switchId = `${customizeTitleId}-${row.id}`
            return (
              <div className={CUSTOMIZE_ROW_CLASS}>
                <button
                  type="button"
                  ref={dragHandleProps?.ref}
                  data-dragging={dragging ? 'true' : 'false'}
                  aria-label={t('chat.input.toolbar.drag_handle', { name: label ?? '' })}
                  // touch-none: let the PointerSensor own touch gestures so a scroll doesn't
                  // pointer-cancel the drag before the activation distance is met.
                  className="flex size-5 shrink-0 cursor-grab touch-none items-center justify-center rounded-sm text-foreground-tertiary transition-colors duration-100 ease-out group-hover/row:text-muted-foreground hover:text-foreground focus-visible:bg-accent focus-visible:text-foreground active:cursor-grabbing data-[dragging=true]:cursor-grabbing data-[dragging=true]:text-foreground">
                  <GripVertical className="size-3.5" />
                </button>
                <label htmlFor={switchId} className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 select-none">
                  <span className={CUSTOMIZE_ROW_ICON_CLASS}>{candidate.icon}</span>
                  <span className="min-w-0 flex-1 truncate text-[13px] leading-4.5">{candidate.label}</span>
                </label>
                <Switch
                  id={switchId}
                  size="xs"
                  checked={pinnedIdSet.has(row.id)}
                  data-tool-toggle-id={row.id}
                  aria-label={label}
                  onCheckedChange={(checked) => togglePinned(row.id, checked)}
                />
              </div>
            )
          }}
        />
        <div className="mx-1.5 my-1 h-px bg-border-subtle" />
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-8 w-full justify-start gap-2 rounded-md ps-2 pe-2.5 text-[13px] text-muted-foreground hover:text-foreground"
          disabled={isDefault}
          onClick={resetPinnedIds}>
          <RotateCcw className="size-3.5" />
          {t('chat.input.toolbar.restore_default')}
        </Button>
      </PopoverContent>
    </Popover>
  )
}
