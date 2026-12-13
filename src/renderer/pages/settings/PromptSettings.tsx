import { GripVertical, MoreHorizontal, Plus, Trash2 } from 'lucide-react'
import { useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Alert,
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
import CollapsibleSearchBar from '@renderer/components/CollapsibleSearchBar'
import { PromptEditDialog } from '@renderer/components/resourceCatalog/dialogs/edit'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingsContentBody,
  SettingsPageHeader
} from '@renderer/components/SettingsPrimitives'
import { usePromptMutations, usePromptMutationsById } from '@renderer/hooks/resourceCatalog'
import { toast } from '@renderer/services/toast'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import { cn } from '@renderer/utils/style'
import type { Prompt } from '@shared/data/types/prompt'

import { settingsFlatDividerClassName, settingsFlatGroupClassName } from './settingsStyles'

type PromptDialogState = { prompt: Prompt | null } | null
type PromptFormValue = { title: string; content: string }

function getPromptSummary(prompt: Prompt) {
  return prompt.content.replace(/\s+/g, ' ').trim()
}

export function PromptSettings() {
  const { t } = useTranslation()
  const [search, setSearch] = useState('')
  const [promptDialog, setPromptDialog] = useState<PromptDialogState>(null)
  const [deleteTarget, setDeleteTarget] = useState<Prompt | null>(null)
  const [savingPrompt, setSavingPrompt] = useState(false)
  const [deletingPrompt, setDeletingPrompt] = useState(false)
  const { data, error, isLoading, refetch } = useQuery('/prompts', {})
  const prompts = useMemo(() => data ?? [], [data])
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
  const { createPrompt } = usePromptMutations()
  const { updatePrompt, deletePrompt } = usePromptMutationsById(activePrompt?.id ?? '')
  const { applyReorderedList, isPending: isReordering } = useReorder('/prompts')
  useDataChange('/prompts', () => void refetch())

  const handleSavePrompt = useCallback(
    async (payload: PromptFormValue) => {
      setSavingPrompt(true)
      try {
        if (promptDialogPrompt) await updatePrompt(payload)
        else await createPrompt(payload)
        setPromptDialog(null)
      } catch (err) {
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
    [createPrompt, promptDialogPrompt, t, updatePrompt]
  )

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

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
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
          <ScrollArea contentProps={{ className: 'pb-3' }} className="min-h-0 flex-1">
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
                      dragHandleProps={state.dragHandleProps}
                      onEdit={() => setPromptDialog({ prompt })}
                      onDelete={() => setDeleteTarget(prompt)}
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
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deletingPrompt) setDeleteTarget(null)
        }}
        title={t('settings.prompts.delete')}
        description={t('settings.prompts.deleteConfirm')}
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
  dragHandleProps,
  onDelete,
  onEdit,
  prompt
}: {
  dragHandleProps?: SortableDragHandleProps
  onDelete: () => void
  onEdit: () => void
  prompt: Prompt
}) {
  const { t } = useTranslation()
  const summary = getPromptSummary(prompt)

  return (
    <SettingRow className="flex-nowrap gap-2">
      <Button
        variant="ghost"
        aria-label={`${t('common.edit')} ${prompt.title}`}
        onClick={onEdit}
        className="h-auto min-w-0 flex-1 cursor-pointer justify-start rounded-md px-0 py-1 text-left whitespace-normal hover:bg-transparent focus-visible:bg-transparent focus-visible:ring-1 focus-visible:ring-ring/50 focus-visible:ring-inset">
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm leading-5 font-medium text-foreground">{prompt.title}</span>
          <span className="mt-0.5 block truncate text-xs leading-5 text-muted-foreground">{summary}</span>
        </span>
      </Button>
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
