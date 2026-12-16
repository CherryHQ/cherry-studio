import { lazy, type ReactElement, Suspense, useCallback, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { loggerService } from '@logger'
import {
  ResourceCreateWizard,
  type ResourceCreateWizardValues
} from '@renderer/components/resourceCatalog/dialogs/create'
import type { SelectorShellMountStrategy, SelectorShellProps } from '@renderer/components/SelectorShell'
import { useMutation, useQuery } from '@renderer/data/hooks/useDataApi'
import { useGroups } from '@renderer/hooks/useGroups'
import { usePins } from '@renderer/hooks/usePins'
import { toast } from '@renderer/services/toast'
import type { ResourceEditDialogTarget } from '@renderer/types/resourceCatalog'
import { projectAssistantGroupTree } from '@renderer/utils/chat/assistantGroupTree'
import { buildCreateAssistantDto } from '@shared/ai/assistantCreateDto'
import type { Assistant } from '@shared/data/types/assistant'
import { isNonChatModel } from '@shared/utils/model'

import {
  ResourceSelectorShell,
  type ResourceSelectorShellGroup,
  type ResourceSelectorShellItem
} from './ResourceSelectorShell'

const logger = loggerService.withContext('AssistantSelector')
const ResourceEditDialogHost = lazy(() =>
  import('@renderer/components/resourceCatalog/dialogs/edit').then((module) => ({
    default: module.ResourceEditDialogHost
  }))
)

/**
 * Row shape the selector operates on — derived from the Assistant DTO. `selectionType: 'item'`
 * returns values of this shape (not the raw Assistant) so the selector never leaks DB columns the
 * caller didn't ask about. Group IDs drive filtering while group names are display-only.
 */
export type AssistantSelectorItem = ResourceSelectorShellItem

type SharedProps = {
  trigger: ReactElement
  additionalItems?: readonly AssistantSelectorItem[]
  open?: boolean
  onOpenChange?: (open: boolean) => void
  onDialogCloseAutoFocus?: () => void
  autoSelectOnCreate?: boolean
  side?: SelectorShellProps['side']
  align?: SelectorShellProps['align']
  sideOffset?: SelectorShellProps['sideOffset']
  mountStrategy?: SelectorShellMountStrategy
}

export type AssistantSelectorSingleIdProps = SharedProps & {
  multi: false
  selectionType?: 'id'
  value: string | null
  onChange: (value: string | null) => void
}

export type AssistantSelectorSingleItemProps = SharedProps & {
  multi: false
  selectionType: 'item'
  value: AssistantSelectorItem | null
  onChange: (value: AssistantSelectorItem | null) => void
}

export type AssistantSelectorMultiIdProps = SharedProps & {
  multi: true
  selectionType?: 'id'
  value: string[]
  onChange: (value: string[]) => void
}

export type AssistantSelectorMultiItemProps = SharedProps & {
  multi: true
  selectionType: 'item'
  value: AssistantSelectorItem[]
  onChange: (value: AssistantSelectorItem[]) => void
}

export type AssistantSelectorProps =
  | AssistantSelectorSingleIdProps
  | AssistantSelectorSingleItemProps
  | AssistantSelectorMultiIdProps
  | AssistantSelectorMultiItemProps

export function AssistantSelector(props: AssistantSelectorProps) {
  const {
    trigger,
    additionalItems,
    open,
    onOpenChange,
    onDialogCloseAutoFocus,
    autoSelectOnCreate,
    side,
    align,
    sideOffset,
    mountStrategy
  } = props
  const { t } = useTranslation()
  const [internalOpen, setInternalOpen] = useState(false)
  const [createDialogOpen, setCreateDialogOpen] = useState(false)
  const [editDialogTarget, setEditDialogTarget] = useState<ResourceEditDialogTarget | null>(null)
  const createdAssistantRef = useRef<Assistant | null>(null)
  const selectorOpen = open ?? internalOpen
  const handleSelectorOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (open === undefined) {
        setInternalOpen(nextOpen)
      }
      onOpenChange?.(nextOpen)
    },
    [onOpenChange, open]
  )

  // `limit: 500` matches ListAssistantsQuerySchema's max; realistic libraries sit well under it.
  // If a user ever exceeds this we should move to usePaginatedQuery + scroll-load inside the popover.
  const { data, isLoading, refetch } = useQuery('/assistants', {
    enabled: selectorOpen,
    query: { limit: 500 }
  })
  const { groups, isLoading: isGroupsLoading } = useGroups('assistant', { enabled: selectorOpen })
  const { trigger: createAssistant, isLoading: isCreatingAssistant } = useMutation('POST', '/assistants', {
    refresh: ['/assistants']
  })
  const {
    isLoading: isPinnedLoading,
    isRefreshing: isPinsRefreshing,
    isMutating: isPinsMutating,
    pinnedIds,
    refetch: refetchPins,
    togglePin
  } = usePins('assistant', { enabled: selectorOpen })
  const isPinActionDisabled = isPinnedLoading || isPinsRefreshing || isPinsMutating

  const groupById = useMemo(() => new Map(groups.map((group) => [group.id, group] as const)), [groups])
  const items: AssistantSelectorItem[] = useMemo(
    () => [
      ...(data?.items ?? []).map((assistant) => ({
        id: assistant.id,
        name: assistant.name,
        emoji: assistant.emoji,
        avatarSrc: assistant.avatarSrc,
        description: assistant.description,
        groupId: assistant.groupId ?? undefined,
        groupName: assistant.groupId ? groupById.get(assistant.groupId)?.name : undefined
      })),
      ...(additionalItems ?? [])
    ],
    [additionalItems, data?.items, groupById]
  )

  const selectorGroups = useMemo<ResourceSelectorShellGroup[]>(() => {
    // Match the legacy tag selector: filter chips come from the listed items,
    // so standalone groups with no assistants are not actionable filters.
    const referencedGroupIds = new Set(items.map((item) => item.groupId).filter((id): id is string => Boolean(id)))
    return projectAssistantGroupTree(groups).flatMap(({ group, path }) =>
      referencedGroupIds.has(group.id) ? [{ id: group.id, name: path }] : []
    )
  }, [groups, items])

  const handleTogglePin = useCallback(
    async (id: string) => {
      if (isPinActionDisabled) return
      try {
        await togglePin(id)
      } catch (error) {
        logger.error('Failed to toggle assistant pin', error as Error, { id })
        toast.error(t('common.error'))
      }
    },
    [isPinActionDisabled, togglePin, t]
  )

  const handleEditItem = useCallback(
    (item: AssistantSelectorItem) => {
      if (!data?.items.some((candidate) => candidate.id === item.id)) return
      setEditDialogTarget({ kind: 'assistant', id: item.id })
    },
    [data?.items]
  )

  const handleEditDialogOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        setEditDialogTarget(null)
        onDialogCloseAutoFocus?.()
      }
    },
    [onDialogCloseAutoFocus]
  )

  const autoSelectsCreated = autoSelectOnCreate && props.multi !== true
  // Closing the wizard after a create closes the picker when it already picked the new Assistant.
  const handleCreateDialogOpenChange = useCallback(
    (nextOpen: boolean) => {
      setCreateDialogOpen(nextOpen)
      if (nextOpen) return
      onDialogCloseAutoFocus?.()
      if (!createdAssistantRef.current) return
      createdAssistantRef.current = null
      handleSelectorOpenChange(!autoSelectsCreated)
    },
    [autoSelectsCreated, handleSelectorOpenChange, onDialogCloseAutoFocus]
  )

  const handleSubmitCreate = useCallback(
    async (values: ResourceCreateWizardValues) => {
      let created: Assistant
      try {
        created = await createAssistant({
          body: buildCreateAssistantDto(values)
        })
      } catch (error) {
        logger.error('Failed to create assistant from selector', error as Error)
        throw error
      }

      createdAssistantRef.current = created
      try {
        await refetch()
      } catch (error) {
        logger.warn('Failed to refresh assistants after selector create', { error })
        toast.error(t('selector.create_dialog.refresh_failed'))
      }
      if (autoSelectsCreated) {
        if (props.selectionType === 'item') {
          props.onChange({
            id: created.id,
            name: created.name,
            emoji: created.emoji,
            description: created.description
          })
        } else {
          props.onChange(created.id)
        }
      }
      return created.id
    },
    [autoSelectsCreated, createAssistant, props, refetch, t]
  )

  const createDialog = (
    <ResourceCreateWizard
      kind="assistant"
      open={createDialogOpen}
      isSubmitting={isCreatingAssistant}
      onOpenChange={handleCreateDialogOpenChange}
      onSubmit={handleSubmitCreate}
      modelFilter={(candidate) => !isNonChatModel(candidate)}
    />
  )

  const editDialog = editDialogTarget ? (
    <Suspense fallback={null}>
      <ResourceEditDialogHost target={editDialogTarget} onOpenChange={handleEditDialogOpenChange} />
    </Suspense>
  ) : null

  const shared = {
    trigger,
    open: selectorOpen,
    onOpenChange: handleSelectorOpenChange,
    side,
    align,
    sideOffset,
    mountStrategy,
    onOpen: refetchPins,
    items,
    groups: selectorGroups,
    loading: isLoading || isGroupsLoading || isPinnedLoading,
    pinnedIds,
    onTogglePin: handleTogglePin,
    isPinActionDisabled,
    onEditItem: handleEditItem,
    onCreateNew: () => setCreateDialogOpen(true),
    labels: {
      searchPlaceholder: t('selector.assistant.search_placeholder'),
      pin: t('selector.common.pin'),
      unpin: t('selector.common.unpin'),
      edit: t('assistants.edit.title'),
      createNew: t('selector.assistant.create_new'),
      emptyText: t('selector.assistant.empty_text'),
      pinnedTitle: t('selector.common.pinned_title'),
      groupFilter: t('selector.assistant.group_filter')
    }
  }

  const multiToggleLabel = t('selector.assistant.multi_label')
  const multiToggleHint = t('selector.assistant.multi_hint')

  // Branch on each discriminated combination so TS can pass value/onChange to ResourceSelectorShell
  // without widening.
  if (props.multi === true && props.selectionType === 'item') {
    return (
      <>
        <ResourceSelectorShell
          {...shared}
          multi
          selectionType="item"
          value={props.value}
          onChange={props.onChange}
          multiToggleLabel={multiToggleLabel}
          multiToggleHint={multiToggleHint}
        />
        {createDialog}
        {editDialog}
      </>
    )
  }
  if (props.multi === true) {
    return (
      <>
        <ResourceSelectorShell
          {...shared}
          multi
          value={props.value}
          onChange={props.onChange}
          multiToggleLabel={multiToggleLabel}
          multiToggleHint={multiToggleHint}
        />
        {createDialog}
        {editDialog}
      </>
    )
  }
  if (props.selectionType === 'item') {
    return (
      <>
        <ResourceSelectorShell {...shared} selectionType="item" value={props.value} onChange={props.onChange} />
        {createDialog}
        {editDialog}
      </>
    )
  }
  return (
    <>
      <ResourceSelectorShell {...shared} value={props.value} onChange={props.onChange} />
      {createDialog}
      {editDialog}
    </>
  )
}
