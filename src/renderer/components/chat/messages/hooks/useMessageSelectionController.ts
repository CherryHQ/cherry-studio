import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useCache } from '@data/hooks/useCache'
import { loggerService } from '@logger'
import type {
  MessageListActions,
  MessageListItem,
  MessageListSelectAllPagination,
  MessageListSelectionState,
  SelectAllState
} from '@renderer/components/chat/messages/types'
import {
  createSelectedMessageExportViews,
  getSelectedMessagesPlainText,
  getSelectedMessagesRichClipboardContent
} from '@renderer/components/chat/messages/utils/messageSelection'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import type { ExportMessages, MessageExportTarget } from '@renderer/types/messageExport'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import type { MessagePartRows } from '@renderer/utils/message/messagePartRows'

const logger = loggerService.withContext('useMessageSelectionController')

interface UseMessageSelectionControllerParams {
  topicId: string
  exportMessages?: ExportMessages
  messages: MessageListItem[]
  partsByMessageId: MessagePartRows
  deleteMessage?: MessageListActions['deleteMessage']
  canDeleteMessage?: (message: MessageListItem) => boolean
  saveTextFile?: MessageListActions['saveTextFile']
  copyRichContent?: MessageListActions['copyRichContent']
  /**
   * Load-all pagination handle; absent = fully loaded (single page), so
   * select-all applies directly without paging.
   */
  selectAllPagination?: MessageListSelectAllPagination
}

interface MessageSelectionController {
  selection: MessageListSelectionState
  actions: Pick<
    MessageListActions,
    | 'selectMessage'
    | 'toggleSelectAllMessages'
    | 'toggleMultiSelectMode'
    | 'copySelectedMessages'
    | 'saveSelectedMessages'
    | 'exportSelectedMessages'
    | 'deleteSelectedMessages'
  >
}

interface MessageSelectionDeps {
  t: ReturnType<typeof useTranslation>['t']
  hasOlder: boolean
  startLoadAll?: () => void
  stopLoadAll?: () => void
  exportMessages?: ExportMessages
  messages: MessageListItem[]
  partsByMessageId: MessagePartRows
  deleteMessage?: MessageListActions['deleteMessage']
  canDeleteMessage?: (message: MessageListItem) => boolean
  saveTextFile?: MessageListActions['saveTextFile']
  copyRichContent?: MessageListActions['copyRichContent']
  selectedIds: string[]
  selectableIds: string[]
  setIsMultiSelectMode: ReturnType<typeof useCache<'chat.multi_select_mode'>>[1]
  setSelectedMessageIds: ReturnType<typeof useCache<'chat.selected_message_ids'>>[1]
  exportSelectionEpochRef: RefObject<number>
  selectAllPendingRef: RefObject<boolean>
  manualDeselectedRef: RefObject<Set<string>>
}

function isDeletePlanAllowedForMessages(
  ids: readonly string[],
  messages: readonly MessageListItem[],
  canDeleteMessage?: (message: MessageListItem) => boolean
): boolean {
  return (
    !canDeleteMessage ||
    ids.every((id) => {
      const message = messages.find((item) => item.id === id)
      return !!message && canDeleteMessage(message)
    })
  )
}

function createMessageSelectionController(depsRef: RefObject<MessageSelectionDeps>) {
  const isDeletePlanAllowed = (ids: readonly string[]) =>
    isDeletePlanAllowedForMessages(ids, depsRef.current.messages, depsRef.current.canDeleteMessage)

  const toggleMultiSelectMode = (enabled: boolean) => {
    const { setIsMultiSelectMode, setSelectedMessageIds, selectAllPendingRef, stopLoadAll } = depsRef.current
    setIsMultiSelectMode(enabled)
    if (!enabled) {
      setSelectedMessageIds([])
      // Abandon any select-all still waiting for pagination and stop the
      // in-progress paging — exiting multi-select must not let the deferred
      // selection apply later nor keep fetching pages nobody selected.
      selectAllPendingRef.current = false
      stopLoadAll?.()
    }
  }

  const performSelectAll = () => {
    const { manualDeselectedRef, exportSelectionEpochRef, setSelectedMessageIds, selectableIds } = depsRef.current
    const deselected = manualDeselectedRef.current
    exportSelectionEpochRef.current += 1
    setSelectedMessageIds(selectableIds.filter((id) => !deselected.has(id)))
  }

  const resolveMessageIds = (messageIds?: readonly string[]) => {
    return messageIds?.length ? [...messageIds] : depsRef.current.selectedIds
  }

  const ensureSelection = (messageIds?: readonly string[]) => {
    const ids = resolveMessageIds(messageIds)
    if (ids.length === 0) {
      toast.warning(depsRef.current.t('chat.multiple.select.empty'))
      return null
    }
    return ids
  }

  return {
    performSelectAll,
    toggleMultiSelectMode,
    selectMessage: (messageId: string, selected: boolean) => {
      const { setSelectedMessageIds, exportSelectionEpochRef, selectAllPendingRef, manualDeselectedRef } =
        depsRef.current
      setSelectedMessageIds((prev) => {
        const previous = prev ?? []
        const next = selected
          ? previous.includes(messageId)
            ? [...previous]
            : [...previous, messageId]
          : previous.filter((id) => id !== messageId)
        if (next.length !== previous.length || next.some((id, index) => id !== previous[index])) {
          exportSelectionEpochRef.current += 1
        }
        return next
      })
      if (selectAllPendingRef.current) {
        // Last action per message wins: untick excludes it from the deferred
        // select-all; re-ticking puts it back.
        if (selected) manualDeselectedRef.current.delete(messageId)
        else manualDeselectedRef.current.add(messageId)
      }
    },
    toggleSelectAllMessages: (checked: boolean) => {
      const {
        hasOlder,
        startLoadAll,
        selectAllPendingRef,
        exportSelectionEpochRef,
        setSelectedMessageIds,
        manualDeselectedRef
      } = depsRef.current
      if (!checked) {
        selectAllPendingRef.current = false
        exportSelectionEpochRef.current += 1
        setSelectedMessageIds([])
        return
      }
      // A fresh select-all means "everything" — exclusions only live within
      // one deferred cycle (recorded after this point, consumed at landing).
      manualDeselectedRef.current.clear()
      if (hasOlder && startLoadAll) {
        // Unloaded messages have no resident parts — selecting them now would
        // export empty content. Paginate to the end first; the completion
        // effect below applies the selection once every page is resident.
        selectAllPendingRef.current = true
        startLoadAll()
        return
      }
      performSelectAll()
    },
    copySelectedMessages: async (messageIds?: readonly string[]) => {
      const ids = ensureSelection(messageIds)
      if (!ids) return

      const { messages, partsByMessageId, copyRichContent, t } = depsRef.current
      const richContent = copyRichContent
        ? getSelectedMessagesRichClipboardContent(ids, messages, partsByMessageId)
        : null
      const contentToCopy = richContent?.plainText ?? getSelectedMessagesPlainText(ids, messages, partsByMessageId)
      if (!contentToCopy) return

      try {
        if (richContent && copyRichContent) {
          await copyRichContent(richContent, { successMessage: t('message.copied') })
        } else {
          await navigator.clipboard.writeText(contentToCopy)
          toast.success(t('message.copied'))
        }
        toggleMultiSelectMode(false)
      } catch (error) {
        logger.error('Failed to copy selected messages:', error as Error)
        toast.error(formatErrorMessageWithPrefix(error, t('common.copy_failed')))
      }
    },
    saveSelectedMessages: async (messageIds?: readonly string[]) => {
      const ids = ensureSelection(messageIds)
      if (!ids) return

      const { saveTextFile, t, messages, partsByMessageId } = depsRef.current
      if (!saveTextFile) {
        toast.error(t('common.save_failed'))
        return
      }

      const exportViews = createSelectedMessageExportViews(ids, messages, partsByMessageId)
      const contentToSave = exportViews.length
        ? await import('@renderer/services/ExportService').then(({ messagesToMarkdown }) =>
            messagesToMarkdown(exportViews)
          )
        : getSelectedMessagesPlainText(ids, messages, partsByMessageId)

      if (!contentToSave) return

      const fileName = `chat_export_${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}.md`
      try {
        const savedPath = await saveTextFile(fileName, contentToSave)
        if (savedPath === null) return

        toast.success(t('message.save.success.title'))
        toggleMultiSelectMode(false)
      } catch (error) {
        logger.error('Failed to save selected messages:', error as Error)
        toast.error(formatErrorMessageWithPrefix(error, t('common.save_failed')))
      }
    },
    exportSelectedMessages: async (messageIds: readonly string[] | undefined, target: MessageExportTarget) => {
      const ids = ensureSelection(messageIds)
      if (!ids) return

      const { messages, partsByMessageId, exportMessages, exportSelectionEpochRef, t } = depsRef.current
      const exportViews = createSelectedMessageExportViews(ids, messages, partsByMessageId)
      if (exportViews.length === 0) {
        toast.warning(t('chat.multiple.select.empty'))
        return
      }

      const exportEpoch = exportSelectionEpochRef.current

      try {
        const succeeded = await exportMessages?.(exportViews, target)
        if (!succeeded) return
        if (exportEpoch === exportSelectionEpochRef.current) {
          toggleMultiSelectMode(false)
        }
      } catch (error) {
        logger.error('Failed to export selected messages:', error as Error)
        toast.error(formatErrorMessageWithPrefix(error, t('chat.topics.export.failed')))
      }
    },
    deleteSelectedMessages: async (messageIds?: readonly string[]) => {
      const requestedIds = ensureSelection(messageIds)
      if (!requestedIds) return
      const ids = [...requestedIds]
      const { deleteMessage, t } = depsRef.current

      if (!deleteMessage) {
        toast.error(t('message.delete.failed'))
        return
      }

      if (!isDeletePlanAllowed(ids)) return

      const confirmed = await popup.confirm({
        title: t('message.delete.confirm.title'),
        content: t('message.delete.confirm.content', { count: ids.length }),
        okButtonProps: { danger: true },
        centered: true
      })
      if (!confirmed || !isDeletePlanAllowed(ids)) return

      try {
        for (const messageId of ids) {
          await deleteMessage(messageId, { selectedMessageIds: ids })
        }
        toast.success(t('message.delete.success'))
      } catch (error) {
        logger.error('Failed to delete selected messages:', error as Error)
        toast.error(t('message.delete.failed'))
      } finally {
        toggleMultiSelectMode(false)
      }
    }
  }
}

export function useMessageSelectionController({
  topicId,
  exportMessages,
  messages,
  partsByMessageId,
  deleteMessage,
  canDeleteMessage,
  saveTextFile,
  copyRichContent,
  selectAllPagination
}: UseMessageSelectionControllerParams): MessageSelectionController {
  const { t } = useTranslation()
  const hasOlder = selectAllPagination?.hasOlder ?? false
  const isLoadingAll = selectAllPagination?.isLoading ?? false
  const startLoadAll = selectAllPagination?.start
  const stopLoadAll = selectAllPagination?.stop
  const [isMultiSelectMode, setIsMultiSelectMode] = useCache('chat.multi_select_mode')
  const [selectedMessageIds, setSelectedMessageIds] = useCache('chat.selected_message_ids')

  const selectedIds = useMemo(() => selectedMessageIds ?? [], [selectedMessageIds])
  const exportSelectionEpochRef = useRef(0)

  // Set while a select-all is waiting for load-all pagination to finish.
  const selectAllPendingRef = useRef(false)
  // Messages the user unticked while a select-all was deferred — excluded when
  // it finally lands, so a late load completion cannot revert their edits.
  const manualDeselectedRef = useRef<Set<string>>(new Set())

  const selectableIds = useMemo(
    () =>
      messages
        .filter(
          (message) =>
            // Mirrors MessageFrame's isContextBoundary early return — no checkbox is rendered there.
            !message.isContextBoundary &&
            message.presentation !== 'marker' &&
            message.presentation !== 'interrupted' &&
            // Hidden fold-layout siblings of multi-model groups; remove if multi-select ever unhides them (PRD D6).
            !(message.role === 'assistant' && message.siblingsGroupId != null && message.isActiveBranch === false)
        )
        .map((message) => message.id),
    [messages]
  )

  const [depsRef] = useState<{ current: MessageSelectionDeps }>(() => ({
    current: {
      t,
      hasOlder,
      startLoadAll,
      stopLoadAll,
      exportMessages,
      messages,
      partsByMessageId,
      deleteMessage,
      canDeleteMessage,
      saveTextFile,
      copyRichContent,
      selectedIds,
      selectableIds,
      setIsMultiSelectMode,
      setSelectedMessageIds,
      exportSelectionEpochRef,
      selectAllPendingRef,
      manualDeselectedRef
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      t,
      hasOlder,
      startLoadAll,
      stopLoadAll,
      exportMessages,
      messages,
      partsByMessageId,
      deleteMessage,
      canDeleteMessage,
      saveTextFile,
      copyRichContent,
      selectedIds,
      selectableIds,
      setIsMultiSelectMode,
      setSelectedMessageIds,
      exportSelectionEpochRef,
      selectAllPendingRef,
      manualDeselectedRef
    }
  }, [
    canDeleteMessage,
    copyRichContent,
    deleteMessage,
    depsRef,
    exportMessages,
    hasOlder,
    messages,
    partsByMessageId,
    saveTextFile,
    selectableIds,
    selectedIds,
    setIsMultiSelectMode,
    setSelectedMessageIds,
    startLoadAll,
    stopLoadAll,
    t
  ])

  const [controller] = useState(() => createMessageSelectionController(depsRef))

  useEffect(() => {
    controller.toggleMultiSelectMode(false)
    selectAllPendingRef.current = false
    return () => {
      // Invalidate in-flight exports: once this controller hands off (unmount
      // or topic switch), a late success must not clear the next selection.
      exportSelectionEpochRef.current += 1
      controller.toggleMultiSelectMode(false)
    }
  }, [controller, topicId])

  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const selectedSelectableCount = useMemo(
    () => selectableIds.filter((id) => selectedIdSet.has(id)).length,
    [selectableIds, selectedIdSet]
  )
  // While older pages remain unloaded, "fully selected" only covers the loaded
  // pages — show indeterminate so the checkbox never overstates the selection.
  const selectAllState: SelectAllState =
    selectableIds.length > 0 && selectedSelectableCount === selectableIds.length && !hasOlder
      ? true
      : selectedSelectableCount > 0
        ? 'indeterminate'
        : false
  const selectAllDisabled = selectableIds.length === 0
  const isSelectAllLoading = isLoadingAll && selectAllPendingRef.current

  // Load-all finished (no pages left) — apply the deferred select-all.
  useEffect(() => {
    if (!selectAllPendingRef.current || isLoadingAll || hasOlder) return
    selectAllPendingRef.current = false
    controller.performSelectAll()
  }, [controller, hasOlder, isLoadingAll])

  // Load-all abandoned mid-flight (a failed page fetch or an explicit stop):
  // isLoadingAll falls back to false while pages remain. Drop the pending
  // intent so a later manual page-through can't silently trigger the stale
  // select-all.
  const wasLoadingAllRef = useRef(false)
  useEffect(() => {
    if (wasLoadingAllRef.current && !isLoadingAll && hasOlder) {
      selectAllPendingRef.current = false
    }
    wasLoadingAllRef.current = isLoadingAll
  }, [hasOlder, isLoadingAll])

  const selection = useMemo<MessageListSelectionState>(
    () => ({
      enabled: true,
      isMultiSelectMode: isMultiSelectMode ?? false,
      selectedMessageIds: selectedIds,
      selectAllState,
      selectAllDisabled,
      isSelectAllLoading
    }),
    [isMultiSelectMode, isSelectAllLoading, selectAllDisabled, selectAllState, selectedIds]
  )

  const canDeleteSelection = isDeletePlanAllowedForMessages(selectedIds, messages, canDeleteMessage)
  const hasSaveTextFile = Boolean(saveTextFile)
  const hasExportMessages = Boolean(exportMessages)
  const canDeleteMessages = Boolean(deleteMessage && canDeleteSelection)

  const actions = useMemo<MessageSelectionController['actions']>(
    () => ({
      selectMessage: controller.selectMessage,
      toggleSelectAllMessages: controller.toggleSelectAllMessages,
      toggleMultiSelectMode: controller.toggleMultiSelectMode,
      copySelectedMessages: controller.copySelectedMessages,
      saveSelectedMessages: hasSaveTextFile ? controller.saveSelectedMessages : undefined,
      exportSelectedMessages: hasExportMessages ? controller.exportSelectedMessages : undefined,
      deleteSelectedMessages: canDeleteMessages ? controller.deleteSelectedMessages : undefined
    }),
    [canDeleteMessages, controller, hasExportMessages, hasSaveTextFile]
  )

  return useMemo(() => ({ selection, actions }), [actions, selection])
}
