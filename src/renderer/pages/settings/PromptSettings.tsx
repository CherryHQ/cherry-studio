import { GripVertical, MoreHorizontal, Plus, Trash2 } from 'lucide-react'
import { useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Alert,
  Badge,
  Button,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  ReorderableList,
  ScrollArea,
  Skeleton,
  type SortableDragHandleProps
} from '@cherrystudio/ui'
import { useDataChange, useQuery } from '@data/hooks/useDataApi'
import { useReorder } from '@data/hooks/useReorder'
import { AvatarGlyph } from '@renderer/components/Avatar/AssistantAvatarImage'
import CollapsibleSearchBar from '@renderer/components/CollapsibleSearchBar'
import { PromptEditDialog } from '@renderer/components/resourceCatalog/dialogs/edit'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingsContentBody,
  SettingsPageHeader
} from '@renderer/components/SettingsPrimitives'
import {
  agentAdapter,
  assistantAdapter,
  usePromptMutations,
  usePromptMutationsById
} from '@renderer/hooks/resourceCatalog'
import { toast } from '@renderer/services/toast'
import { getAgentAvatarFromConfiguration } from '@renderer/utils/agent'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import { cn } from '@renderer/utils/style'
import { DataApiError, ErrorCode } from '@shared/data/api/errors'
import type { Prompt, PromptBindingRelation, PromptBindingTarget, PromptVisibility } from '@shared/data/types/prompt'

import { type PromptTargetOption, PromptTargetPopover } from './PromptTargetPopover'
import { settingsFlatDividerClassName, settingsFlatGroupClassName } from './settingsStyles'

type PromptDialogState = { prompt: Prompt | null } | null
type PromptFormValue = { title: string; content: string; visibility: PromptVisibility }
type PendingVisibilityChange = { payload: PromptFormValue; bindings: PromptBindingTarget[] }

const PROMPT_BINDINGS_SWR_OPTIONS = { keepPreviousData: false } as const

function getPromptSummary(prompt: Prompt) {
  return prompt.content.replace(/\s+/g, ' ').trim()
}

export function PromptSettings() {
  const { t } = useTranslation()
  const [search, setSearch] = useState('')
  const [promptDialog, setPromptDialog] = useState<PromptDialogState>(null)
  const [deleteTarget, setDeleteTarget] = useState<Prompt | null>(null)
  const [pendingVisibilityChange, setPendingVisibilityChange] = useState<PendingVisibilityChange | null>(null)
  const [savingPrompt, setSavingPrompt] = useState(false)
  const [deletingPrompt, setDeletingPrompt] = useState(false)
  const { data, error, isLoading, refetch } = useQuery('/prompts', {})
  const prompts = useMemo(() => data ?? [], [data])
  const {
    data: bindingsData,
    error: bindingsError,
    isLoading: isLoadingAllBindings,
    refetch: refetchAllBindings
  } = useQuery('/prompt-bindings', {})
  const bindings = useMemo<PromptBindingRelation[]>(() => bindingsData ?? [], [bindingsData])
  const bindingsByPrompt = useMemo(() => {
    const groupedBindings = new Map<string, PromptBindingRelation[]>()
    for (const binding of bindings) {
      const promptBindings = groupedBindings.get(binding.promptId) ?? []
      promptBindings.push(binding)
      groupedBindings.set(binding.promptId, promptBindings)
    }
    return groupedBindings
  }, [bindings])
  const hasRestrictedPrompts = prompts.some((prompt) => prompt.visibility === 'restricted')
  const {
    data: assistantData,
    error: assistantsError,
    isLoading: isLoadingAssistants,
    refetch: refetchAssistants
  } = assistantAdapter.useList({ enabled: hasRestrictedPrompts })
  const {
    data: agentData,
    error: agentsError,
    isLoading: isLoadingAgents,
    refetch: refetchAgents
  } = agentAdapter.useList({ enabled: hasRestrictedPrompts })
  const targetOptions = useMemo<PromptTargetOption[]>(
    () => [
      ...assistantData.map((assistant) => ({
        value: `assistant:${assistant.id}`,
        label: assistant.name,
        group: t('common.assistant_other'),
        target: { type: 'assistant' as const, id: assistant.id },
        icon: <AvatarGlyph emoji={assistant.emoji || '💬'} size={24} />
      })),
      ...agentData.map((agent) => ({
        value: `agent:${agent.id}`,
        label: agent.name,
        group: t('common.agent_other'),
        target: { type: 'agent' as const, id: agent.id },
        icon: (
          <AvatarGlyph emoji={getAgentAvatarFromConfiguration(agent.configuration, undefined, agent.id)} size={24} />
        )
      }))
    ],
    [agentData, assistantData, t]
  )
  const normalizedSearch = search.trim().toLowerCase()
  const visiblePrompts = useMemo(() => {
    if (!normalizedSearch) return prompts
    return prompts.filter(
      (prompt) =>
        prompt.title.toLowerCase().includes(normalizedSearch) || prompt.content.toLowerCase().includes(normalizedSearch)
    )
  }, [normalizedSearch, prompts])

  const promptDialogPrompt = promptDialog?.prompt ?? null
  const activePrompt = promptDialogPrompt ?? deleteTarget
  const bindingQueryTarget =
    deleteTarget ?? (promptDialogPrompt?.visibility === 'restricted' ? promptDialogPrompt : null)
  const {
    data: activeBindings,
    isLoading: isLoadingBindings,
    refetch: refetchActiveBindings
  } = useQuery('/prompts/:id/bindings', {
    enabled: Boolean(bindingQueryTarget),
    params: { id: bindingQueryTarget?.id ?? '' },
    swrOptions: PROMPT_BINDINGS_SWR_OPTIONS
  })
  const activeBindingCount = activeBindings?.length
  const { createPrompt } = usePromptMutations()
  const { updatePrompt, deletePrompt } = usePromptMutationsById(activePrompt?.id ?? '')
  const { applyReorderedList, isPending: isReordering } = useReorder('/prompts')
  useDataChange('/prompts', () => void refetch())
  useDataChange('/prompt-bindings', () => void refetchAllBindings())
  useDataChange(['/assistants', '/agents'], () => {
    refetchAssistants()
    refetchAgents()
  })
  useDataChange('/prompts/:id/bindings', () => {
    if (deleteTarget) void refetchActiveBindings()
  })

  const handleSavePrompt = useCallback(
    async (payload: PromptFormValue) => {
      setSavingPrompt(true)
      try {
        if (promptDialogPrompt) {
          if (promptDialogPrompt.visibility === 'restricted' && payload.visibility === 'global') {
            const refreshedBindings = await refetchActiveBindings()
            if (!Array.isArray(refreshedBindings)) throw new Error('Unable to load prompt bindings')
            if (refreshedBindings.length > 0) {
              setPendingVisibilityChange({ payload, bindings: refreshedBindings })
              return
            }
            await updatePrompt({ ...payload, expectedBindings: refreshedBindings })
          } else {
            await updatePrompt(payload)
          }
        } else {
          await createPrompt(payload)
        }
        setPromptDialog(null)
      } catch (err) {
        if (
          err instanceof DataApiError &&
          err.code === ErrorCode.CONCURRENT_MODIFICATION &&
          promptDialogPrompt?.visibility === 'restricted' &&
          payload.visibility === 'global'
        ) {
          const refreshedBindings = await refetchActiveBindings()
          if (Array.isArray(refreshedBindings)) {
            setPendingVisibilityChange({ payload, bindings: refreshedBindings })
            return
          }
        }
        toast.error(
          formatErrorMessageWithPrefix(
            err,
            t(promptDialogPrompt ? 'settings.prompts.errors.updateFailed' : 'settings.prompts.errors.createFailed')
          )
        )
        throw err
      } finally {
        setSavingPrompt(false)
      }
    },
    [createPrompt, promptDialogPrompt, refetchActiveBindings, t, updatePrompt]
  )

  const handleConfirmVisibilityChange = useCallback(async () => {
    if (!pendingVisibilityChange) return

    setSavingPrompt(true)
    try {
      await updatePrompt({
        ...pendingVisibilityChange.payload,
        expectedBindings: pendingVisibilityChange.bindings
      })
      setPendingVisibilityChange(null)
      setPromptDialog(null)
    } catch (err) {
      if (err instanceof DataApiError && err.code === ErrorCode.CONCURRENT_MODIFICATION) {
        const refreshedBindings = await refetchActiveBindings()
        if (Array.isArray(refreshedBindings)) {
          setPendingVisibilityChange((current) => (current ? { ...current, bindings: refreshedBindings } : current))
        }
      }
      toast.error(formatErrorMessageWithPrefix(err, t('settings.prompts.errors.updateFailed')))
      throw err
    } finally {
      setSavingPrompt(false)
    }
  }, [pendingVisibilityChange, refetchActiveBindings, t, updatePrompt])

  const handleConfirmDelete = useCallback(async () => {
    if (!deleteTarget) return

    setDeletingPrompt(true)
    try {
      await deletePrompt()
      setDeleteTarget(null)
    } catch (err) {
      toast.error(formatErrorMessageWithPrefix(err, t('settings.prompts.errors.deleteFailed')))
      throw err
    } finally {
      setDeletingPrompt(false)
    }
  }, [deletePrompt, deleteTarget, t])

  const handleReorderError = useCallback(
    (err: unknown) => {
      toast.error(formatErrorMessageWithPrefix(err, t('settings.prompts.errors.reorderFailed')))
    },
    [t]
  )
  const handleRetryBindingData = useCallback(() => {
    void refetchAllBindings()
    refetchAssistants()
    refetchAgents()
  }, [refetchAgents, refetchAllBindings, refetchAssistants])

  return (
    <SettingsContentBody className="min-h-0 flex-1 overflow-hidden" innerClassName="flex min-h-0 flex-1 flex-col">
      <SettingsPageHeader
        title={t('settings.prompts.title')}
        help={t('settings.prompts.description')}
        className="mb-2"
        actionLayout="toolbar"
        action={
          <>
            <CollapsibleSearchBar
              value={search}
              onSearch={setSearch}
              placeholder={t('settings.prompts.searchPlaceholder')}
              tooltip={t('common.search')}
              clearLabel={t('common.clear')}
              variant="settings"
            />
            <Button
              size="sm"
              className="h-8"
              aria-label={t('settings.prompts.add')}
              onClick={() => setPromptDialog({ prompt: null })}>
              <Plus className="size-3.5" />
              {t('common.add')}
            </Button>
          </>
        }
      />
      <div className="shrink-0 px-4">
        <SettingDivider className={settingsFlatDividerClassName} />
      </div>

      {/* The list's top padding keeps the first row's focus halo inside both clips; this margin cancels it. */}
      <div className="-mt-[3px] flex min-h-0 flex-1 flex-col overflow-hidden">
        {error ? (
          <div className="flex min-h-full items-center justify-center p-4">
            <Alert
              type="error"
              showIcon
              message={t('settings.prompts.errors.loadFailed')}
              description={error.message}
              action={
                <Button variant="outline" size="sm" onClick={() => void refetch()}>
                  {t('common.retry')}
                </Button>
              }
              className="max-w-lg rounded-md px-4 py-3 shadow-none"
            />
          </div>
        ) : isLoading ? (
          <PromptListSkeleton />
        ) : visiblePrompts.length === 0 ? (
          <EmptyState
            compact
            title={normalizedSearch ? t('library.empty_state.no_match_title') : t('settings.prompts.noPrompts')}
            description={normalizedSearch ? t('library.empty_state.no_match_description') : undefined}
            className="py-14"
          />
        ) : (
          <ScrollArea contentProps={{ className: 'pt-[3px] pb-3' }} className="min-h-0 flex-1">
            <SettingGroup variant="plain" className={cn(settingsFlatGroupClassName, 'mt-0')}>
              <ReorderableList
                items={prompts}
                visibleItems={visiblePrompts}
                getId={(prompt) => prompt.id}
                onReorder={applyReorderedList}
                onReorderError={handleReorderError}
                disabled={savingPrompt || deletingPrompt || isReordering}
                dragHandle
                gap={0}
                restrictions={{ scrollableAncestor: true }}
                renderItem={(prompt, _index, state) => (
                  <div>
                    <PromptRow
                      prompt={prompt}
                      bindings={bindingsByPrompt.get(prompt.id) ?? []}
                      bindingsError={bindingsError}
                      dragHandleProps={state.dragHandleProps}
                      isLoadingBindings={isLoadingAllBindings}
                      isLoadingTargets={isLoadingAssistants || isLoadingAgents}
                      onEdit={() => setPromptDialog({ prompt })}
                      onDelete={() => setDeleteTarget(prompt)}
                      onRetry={handleRetryBindingData}
                      targets={targetOptions}
                      targetsError={assistantsError ?? agentsError}
                    />
                    <SettingDivider className={settingsFlatDividerClassName} />
                  </div>
                )}
              />
            </SettingGroup>
          </ScrollArea>
        )}
      </div>

      <PromptEditDialog
        open={promptDialog !== null}
        prompt={promptDialogPrompt}
        saving={savingPrompt}
        onSave={handleSavePrompt}
        onCancel={() => {
          if (!savingPrompt) setPromptDialog(null)
        }}
      />

      <ConfirmDialog
        open={pendingVisibilityChange !== null}
        onOpenChange={(open) => {
          if (!open && !savingPrompt) setPendingVisibilityChange(null)
        }}
        title={t('settings.prompts.visibility.makeGlobalConfirmTitle')}
        description={t('settings.prompts.visibility.makeGlobalConfirmDescription', {
          count: pendingVisibilityChange?.bindings.length ?? 0
        })}
        confirmText={t('common.confirm')}
        cancelText={t('common.cancel')}
        destructive
        confirmLoading={savingPrompt}
        onConfirm={handleConfirmVisibilityChange}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deletingPrompt) setDeleteTarget(null)
        }}
        title={t('settings.prompts.delete')}
        description={
          deleteTarget?.visibility === 'restricted'
            ? isLoadingBindings || activeBindingCount === undefined
              ? t('settings.prompts.deleteRestrictedConfirm')
              : activeBindingCount > 0
                ? t('settings.prompts.deleteSharedConfirm', { count: activeBindingCount })
                : t('settings.prompts.deleteConfirm')
            : deleteTarget?.visibility === 'global'
              ? t('settings.prompts.deleteGlobalConfirm')
              : t('settings.prompts.deleteConfirm')
        }
        confirmText={t('common.delete')}
        cancelText={t('common.cancel')}
        destructive
        confirmLoading={deletingPrompt}
        onConfirm={handleConfirmDelete}
      />
    </SettingsContentBody>
  )
}

function PromptListSkeleton() {
  return (
    <SettingGroup
      variant="plain"
      className={cn(settingsFlatGroupClassName, 'mt-0 pb-3')}
      data-testid="prompt-settings-loading">
      {Array.from({ length: 5 }, (_, index) => (
        <div key={index}>
          <SettingRow className="flex-nowrap gap-2 py-1">
            <div className="min-w-0 flex-1 space-y-2">
              <Skeleton className="h-4 w-1/3" />
              <Skeleton className="h-3 w-full" />
            </div>
            <Skeleton className="h-5 w-16 rounded-full" />
          </SettingRow>
          <SettingDivider className={settingsFlatDividerClassName} />
        </div>
      ))}
    </SettingGroup>
  )
}

function PromptRow({
  bindings,
  bindingsError,
  dragHandleProps,
  isLoadingBindings,
  isLoadingTargets,
  onDelete,
  onEdit,
  onRetry,
  prompt,
  targets,
  targetsError
}: {
  bindings: PromptBindingRelation[]
  bindingsError?: Error
  dragHandleProps?: SortableDragHandleProps
  isLoadingBindings: boolean
  isLoadingTargets: boolean
  onDelete: () => void
  onEdit: () => void
  onRetry: () => void
  prompt: Prompt
  targets: PromptTargetOption[]
  targetsError?: Error
}) {
  const { t } = useTranslation()
  const summary = getPromptSummary(prompt)

  return (
    <SettingRow className="flex-nowrap gap-2">
      <Button
        variant="ghost"
        aria-label={`${t('common.edit')} ${prompt.title}`}
        onClick={onEdit}
        className="h-auto min-w-0 flex-1 cursor-pointer justify-start rounded-md px-0 py-1 text-left whitespace-normal hover:bg-transparent focus-visible:bg-transparent">
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm leading-5 font-medium text-foreground">{prompt.title}</span>
          <span className="mt-0.5 block truncate text-xs leading-5 text-muted-foreground">{summary}</span>
        </span>
      </Button>
      {prompt.visibility === 'global' ? (
        <Badge variant="secondary" className="border-0 font-normal text-muted-foreground">
          {t('settings.prompts.visibility.global.badge')}
        </Badge>
      ) : null}
      <Button
        ref={dragHandleProps?.ref}
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={t('settings.prompts.reorder', { title: prompt.title })}
        onClick={(event) => event.stopPropagation()}
        className="size-8 cursor-grab text-muted-foreground active:cursor-grabbing">
        <GripVertical className="size-3.5" />
      </Button>
      {prompt.visibility === 'restricted' ? (
        <PromptTargetPopover
          bindings={bindings}
          bindingsError={bindingsError}
          isLoadingBindings={isLoadingBindings}
          isLoadingTargets={isLoadingTargets}
          onRetry={onRetry}
          prompt={prompt}
          targets={targets}
          targetsError={targetsError}
        />
      ) : null}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`${t('common.more')} ${prompt.title}`}
            className="size-8 text-muted-foreground">
            <MoreHorizontal className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuGroup>
            <DropdownMenuItem
              variant="destructive"
              aria-label={`${t('common.delete')} ${prompt.title}`}
              onSelect={onDelete}>
              <Trash2 />
              {t('common.delete')}
            </DropdownMenuItem>
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </SettingRow>
  )
}
