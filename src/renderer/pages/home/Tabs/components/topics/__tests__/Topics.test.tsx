import { installDndDomStubs } from '@test-mocks/dndDomStubs'
import { dragRow, dropRow, hoverRow, startRowDrag } from '@test-mocks/dndDriver'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps, ReactNode } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, type Mock, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import type * as TopicMenuActionsHook from '@renderer/components/chat/actions/useTopicMenuActions'
import type * as SessionHoverPreviewModule from '@renderer/components/chat/resourceList/SessionHoverPreview'
import type * as UseCacheModule from '@renderer/data/hooks/useCache'
import { type AssistantTopicsSource, deriveAssistantTopicsView } from '@renderer/hooks/resourceViewSources'
import type * as TabHooks from '@renderer/hooks/tab'
import type * as UseGroupsHook from '@renderer/hooks/useGroups'
import type * as ImageCaptureTargetsHook from '@renderer/hooks/useImageCaptureTargets'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import { popup } from '@renderer/services/popup'
import type * as RecycleBinFeedback from '@renderer/services/recycleBinFeedback'
import { toast } from '@renderer/services/toast'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import { createSidebarShortcutId, type SidebarShortcutTarget } from '@shared/data/preference/preferenceTypes'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { trashErrorCodes } from '@shared/ipc/errors/trash'

await vi.hoisted(async () => {
  const mockedUi = await import('@cherrystudio/ui')
  const actual = await vi.importActual<typeof CherryStudioUi>('@cherrystudio/ui')

  vi.doMock('@cherrystudio/ui', () => ({
    ...mockedUi,
    Dialog: actual.Dialog,
    DialogContent: actual.DialogContent,
    DialogFooter: actual.DialogFooter,
    DialogHeader: actual.DialogHeader,
    DialogTitle: actual.DialogTitle,
    FieldError: actual.FieldError,
    Input: actual.Input,
    DropdownMenu: actual.DropdownMenu,
    DropdownMenuContent: actual.DropdownMenuContent,
    DropdownMenuItem: actual.DropdownMenuItem,
    DropdownMenuPortal: actual.DropdownMenuPortal,
    DropdownMenuRadioGroup: actual.DropdownMenuRadioGroup,
    DropdownMenuRadioItem: actual.DropdownMenuRadioItem,
    DropdownMenuSeparator: actual.DropdownMenuSeparator,
    DropdownMenuSub: actual.DropdownMenuSub,
    DropdownMenuSubContent: actual.DropdownMenuSubContent,
    DropdownMenuSubTrigger: actual.DropdownMenuSubTrigger,
    DropdownMenuTrigger: actual.DropdownMenuTrigger,
    MenuItem: actual.MenuItem
  }))
})

// Metadata tests isolate the preview; its real hover lifecycle has dedicated coverage.
vi.mock('@renderer/components/chat/resourceList/SessionHoverPreview', async (importOriginal) => ({
  ...(await importOriginal<typeof SessionHoverPreviewModule>()),
  SessionHoverPreviewGroup: ({ children }: { children: ReactNode }) => children,
  SessionHoverPreview: ({ children, content }: { children: ReactNode; content: ReactNode }) => (
    <>
      {children}
      <div data-slot="hover-card-content">{content}</div>
    </>
  )
}))

const conversationOwnerPopupMocks = vi.hoisted(() => ({ show: vi.fn() }))
const permanentDeletePopupMocks = vi.hoisted(() => ({ show: vi.fn() }))

vi.mock('@renderer/components/chat/DeleteConversationOwnerConfirmDialog', () => ({
  deleteConversationOwnerPopup: conversationOwnerPopupMocks,
  permanentDeletePopup: permanentDeletePopupMocks
}))

const virtualMocks = vi.hoisted(() => ({
  useVirtualizer: vi.fn((options: { count: number; estimateSize: (index: number) => number }) => ({
    getVirtualItems: () =>
      Array.from({ length: options.count }, (_, index) => ({
        index,
        key: `row-${index}`,
        start: index * options.estimateSize(index),
        size: options.estimateSize(index)
      })),
    getTotalSize: () => options.count * 56,
    measureElement: vi.fn(),
    scrollElement: null,
    scrollToIndex: virtualMocks.scrollToIndex
  })),
  scrollToIndex: vi.fn()
}))

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: virtualMocks.useVirtualizer,
  defaultRangeExtractor: vi.fn((range) =>
    Array.from({ length: range.endIndex - range.startIndex + 1 }, (_, i) => range.startIndex + i)
  )
}))

const notesSettingsMocks = vi.hoisted(() => ({
  useNotesSettings: vi.fn(() => ({ notesPath: '/notes' }))
}))

vi.mock('@renderer/hooks/useNotesSettings', () => notesSettingsMocks)

const groupReorderMocks = vi.hoisted(() => ({
  reorderGroup: vi.fn().mockResolvedValue(undefined),
  topicGroups: [] as Array<{
    id: string
    entityType: 'topic'
    name: string
    orderKey: string
    createdAt: string
    updatedAt: string
  }>,
  createGroup: vi.fn().mockResolvedValue({
    id: 'group-topic-created',
    entityType: 'topic',
    name: 'New Topic Group',
    orderKey: 'z0',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  }),
  updateGroup: vi.fn().mockResolvedValue(undefined),
  deleteGroup: vi.fn().mockResolvedValue(undefined)
}))

vi.mock('@renderer/hooks/useGroups', async () => {
  const actual = await vi.importActual<typeof UseGroupsHook>('@renderer/hooks/useGroups')

  return {
    ...actual,
    useGroupReorder: () => groupReorderMocks
  }
})

const imageCaptureTargetsMock = vi.hoisted(() => ({
  targets: undefined as Array<{ requestId: number; target: unknown }> | undefined
}))

vi.mock('@renderer/hooks/useImageCaptureTargets', async () => {
  const actual = await vi.importActual<typeof ImageCaptureTargetsHook>('@renderer/hooks/useImageCaptureTargets')

  return {
    ...actual,
    useImageCaptureTargets: (options: Parameters<typeof actual.useImageCaptureTargets>[0]) => {
      const actualResult = actual.useImageCaptureTargets(options)

      return imageCaptureTargetsMock.targets
        ? { ...actualResult, targets: imageCaptureTargetsMock.targets as typeof actualResult.targets }
        : actualResult
    }
  }
})

const tabsContextMocks = vi.hoisted(() => ({
  closeConversationTabs: vi.fn(),
  openTab: vi.fn(),
  setActiveTab: vi.fn(),
  tabs: [] as Array<{ id: string; type: string; url: string }>
}))
const windowFrameMocks = vi.hoisted(() => ({ mode: 'embedded' as 'embedded' | 'window' }))
const resourceEditDialogMocks = vi.hoisted(() => ({ renderHost: vi.fn() }))

vi.mock('@renderer/hooks/tab', async (importOriginal) => ({
  ...(await importOriginal<typeof TabHooks>()),
  useCloseConversationTabs: () => tabsContextMocks.closeConversationTabs,
  useOptionalTabsContext: () => tabsContextMocks
}))

vi.mock('@renderer/hooks/useWindowFrame', () => ({
  useWindowFrame: () => ({ mode: windowFrameMocks.mode })
}))

vi.mock('@renderer/components/resourceCatalog/dialogs/edit', () => ({
  ResourceEditDialogHost: ({
    target,
    onOpenChange
  }: {
    target: { kind: string; id: string } | null
    onOpenChange: (open: boolean) => void
  }) => {
    resourceEditDialogMocks.renderHost(target)
    return target ? (
      <div data-testid="resource-edit-dialog-host" data-kind={target.kind} data-id={target.id}>
        <button type="button" onClick={() => onOpenChange(false)}>
          Close editor
        </button>
      </div>
    ) : null
  }
}))

vi.mock('@renderer/pages/home/messages/TopicImageCaptureHost', () => ({
  __esModule: true,
  default: ({ topic }: { topic: { id: string } }) => (
    <div data-testid="topic-image-capture-host" data-topic-id={topic.id} />
  )
}))

vi.mock('@renderer/components/Avatar/ModelAvatar', () => ({
  default: ({ model, size }: { model: { id: string; providerId: string }; size: number }) => (
    <span data-model-id={model.id} data-provider-id={model.providerId} data-size={size} data-testid="model-avatar" />
  )
}))

const topicDataMocks = vi.hoisted(() => ({
  clearTopicMessagesTrigger: vi.fn().mockResolvedValue({ deletedIds: ['message-c'] }),
  deleteTopicsByAssistantId: vi.fn().mockResolvedValue({ deletedIds: [] as string[], deletedCount: 0 }),
  deleteTopic: vi.fn().mockResolvedValue(undefined),
  moveTopic: vi.fn().mockResolvedValue(undefined),
  refreshTopics: vi.fn().mockResolvedValue(undefined),
  restoreTopic: vi.fn().mockResolvedValue(undefined),
  updateTopic: vi.fn().mockResolvedValue(undefined)
}))

const topicRenameMocks = vi.hoisted(() => ({
  cancelTopicRenaming: vi.fn(),
  finishTopicRenaming: vi.fn(),
  getTopicMessages: vi.fn().mockResolvedValue([]),
  startTopicRenaming: vi.fn()
}))

const pinMutationMocks = vi.hoisted(() => ({
  createPin: vi.fn(),
  deletePin: vi.fn(),
  reorderPin: vi.fn().mockResolvedValue(undefined)
}))

const assistantMutationMocks = vi.hoisted(() => ({
  deleteAssistant: vi.fn(),
  restoreAssistant: vi.fn()
}))
const ipcMocks = vi.hoisted(() => ({ request: vi.fn() }))

vi.mock('@renderer/ipc', () => ({
  ipcApi: ipcMocks,
  useIpcOn: vi.fn()
}))

const assistantQueryMocks = vi.hoisted(() => ({
  refetchAssistants: vi.fn()
}))

const recycleBinFeedbackMocks = vi.hoisted(() => ({
  showRecycleBinBatchUndo: vi.fn(),
  showRecycleBinUndo: vi.fn()
}))

vi.mock('@renderer/services/recycleBinFeedback', async (importOriginal) => ({
  ...(await importOriginal<typeof RecycleBinFeedback>()),
  ...recycleBinFeedbackMocks
}))

const topicStreamStatusMocks = vi.hoisted(() => ({
  markSeen: vi.fn(),
  statuses: new Map<string, { isFulfilled?: boolean; isPending?: boolean }>()
}))

const topicRowRenderMocks = vi.hoisted(() => ({
  counts: new Map<string, number>()
}))

vi.mock('@renderer/components/chat/actions/useTopicMenuActions', async () => {
  const actual = await vi.importActual<typeof TopicMenuActionsHook>(
    '@renderer/components/chat/actions/useTopicMenuActions'
  )

  return {
    ...actual,
    useTopicMenuActions: (...args: Parameters<typeof actual.useTopicMenuActions>) => {
      const topicId = args[0].topic.id
      topicRowRenderMocks.counts.set(topicId, (topicRowRenderMocks.counts.get(topicId) ?? 0) + 1)
      return actual.useTopicMenuActions(...args)
    }
  }
})

const cacheHookMocks = vi.hoisted(() => ({
  setCache: vi.fn(),
  setters: new Map<string, (value: unknown) => void>(),
  values: new Map<string, unknown>()
}))

vi.mock('@data/hooks/useCache', async (importOriginal) => ({
  // Real hook over the globally mocked cacheService: the stream-status tests
  // seed that store via setShared and spy on its subscribe.
  useSharedCacheSelector: (await importOriginal<typeof UseCacheModule>()).useSharedCacheSelector,
  useCache: (key: string) => {
    if (!cacheHookMocks.setters.has(key)) {
      cacheHookMocks.setters.set(key, (value: unknown) => {
        cacheHookMocks.values.set(key, value)
        cacheHookMocks.setCache(key, value)
      })
    }
    return [cacheHookMocks.values.get(key) ?? [], cacheHookMocks.setters.get(key)]
  },
  usePersistCache: (key: string) => {
    if (!cacheHookMocks.setters.has(key)) {
      cacheHookMocks.setters.set(key, (value: unknown) => {
        cacheHookMocks.values.set(key, value)
        cacheHookMocks.setCache(key, value)
      })
    }
    return [cacheHookMocks.values.get(key), cacheHookMocks.setters.get(key)]
  }
}))

vi.mock('@renderer/hooks/useTopic', async () => {
  const actual = await vi.importActual<typeof TopicDataApiModule>('@renderer/hooks/useTopic')
  return {
    ...actual,
    cancelTopicRenaming: topicRenameMocks.cancelTopicRenaming,
    finishTopicRenaming: topicRenameMocks.finishTopicRenaming,
    getTopicMessages: topicRenameMocks.getTopicMessages,
    startTopicRenaming: topicRenameMocks.startTopicRenaming,
    useTopicMutations: () => ({
      updateTopic: topicDataMocks.updateTopic,
      deleteTopic: topicDataMocks.deleteTopic,
      deleteTopicsByAssistantId: topicDataMocks.deleteTopicsByAssistantId,
      moveTopic: topicDataMocks.moveTopic,
      refreshTopics: topicDataMocks.refreshTopics,
      restoreTopic: topicDataMocks.restoreTopic
    })
  }
})

vi.mock('@renderer/hooks/useTopicStreamStatus', () => ({
  useTopicStreamStatus: (topicId: string) => {
    const status = topicStreamStatusMocks.statuses.get(topicId)
    return {
      activeExecutions: [],
      isFulfilled: status?.isFulfilled ?? false,
      isPending: status?.isPending ?? false,
      markSeen: () => topicStreamStatusMocks.markSeen(topicId),
      status: undefined
    }
  }
}))

vi.mock('@renderer/utils/aiGeneration', () => ({
  fetchMessagesSummary: vi.fn().mockResolvedValue({ text: 'Auto title' })
}))

vi.mock('@renderer/services/EventService', () => ({
  EVENT_NAMES: {
    COPY_TOPIC_IMAGE: 'COPY_TOPIC_IMAGE',
    EXPORT_TOPIC_IMAGE: 'EXPORT_TOPIC_IMAGE'
  },
  EventEmitter: {
    emit: vi.fn()
  }
}))

// The confirm-and-run dialog itself is covered by its own unit test; here we just let it run
// the gated action (as if the user confirmed).
const { confirmActionShow } = vi.hoisted(() => ({
  confirmActionShow: vi.fn(async (options?: { action?: () => unknown }) => {
    await options?.action?.()
    return true
  })
}))
vi.mock('@renderer/components/popups/ConfirmActionPopup', () => ({ default: { show: confirmActionShow } }))

vi.mock('@renderer/components/ObsidianExportPopup', () => ({
  default: { show: vi.fn() }
}))

vi.mock('@renderer/components/popups/PromptPopup', () => ({
  default: { show: vi.fn() }
}))

vi.mock('@renderer/components/SaveToKnowledgePopup', () => ({
  default: { showForTopic: vi.fn() }
}))

vi.mock('@renderer/services/ExportService', () => ({
  exportMarkdownToJoplin: vi.fn(),
  exportMarkdownToSiyuan: vi.fn(),
  exportMarkdownToYuque: vi.fn(),
  exportTopicAsMarkdown: vi.fn(),
  exportTopicToNotes: vi.fn(),
  exportTopicToNotion: vi.fn(),
  topicToMarkdown: vi.fn().mockResolvedValue('# topic')
}))

vi.mock('@renderer/services/copy', () => ({
  copyTopicAsMarkdown: vi.fn(),
  copyTopicAsPlainText: vi.fn()
}))

vi.mock('react-i18next', () => ({
  initReactI18next: {
    init: vi.fn(),
    type: '3rdParty'
  },
  useTranslation: (() => {
    const value = {
      t: (key: string, options?: Record<string, unknown>) => {
        if (key === 'selector.common.pinned_title') return 'Pinned'
        if (key === 'chat.topics.title') return 'Conversations'
        if (key === 'chat.topics.list') return 'Conversation List'
        if (key === 'chat.topics.display.title') return 'Group by'
        if (key === 'chat.list.options') return 'List options'
        if (key === 'chat.list.custom_groups.section_title') return 'Custom Groups'
        if (key === 'chat.list.custom_groups.move_to') return 'Move to Group'
        if (key === 'chat.list.custom_groups.remove_from_group') return 'Remove from Group'
        if (key === 'chat.list.custom_groups.rename') return 'Rename'
        if (key === 'chat.list.custom_groups.rename_title') return 'Rename Group'
        if (key === 'chat.list.custom_groups.delete') return 'Delete Group'
        if (key === 'chat.list.custom_groups.delete_confirm_title') return 'Delete Group?'
        if (key === 'chat.list.custom_groups.delete_confirm_description')
          return `Conversations in "${options?.name ?? ''}" will be preserved and returned to their default group.`
        if (key === 'chat.list.custom_groups.error.assign_failed_after_create')
          return `Group "${options?.name ?? ''}" created, assign failed`
        if (key === 'common.group.name_max_length') return `Group name must be ${options?.max} characters or fewer`
        if (key === 'chat.list.custom_groups.error.rename_failed') return 'Failed to rename group'
        if (key === 'common.group.create') return 'New Group'
        if (key === 'common.add') return 'Add'
        if (key === 'assistants.groups.create') return 'New Group'
        if (key === 'chat.topics.display.time') return 'Time'
        if (key === 'chat.topics.display.assistant') return 'Assistant'
        if (key === 'chat.topics.draft') return 'Draft: '
        if (key === 'chat.topics.group.today') return 'Today'
        if (key === 'chat.topics.group.yesterday') return 'Yesterday'
        if (key === 'chat.topics.group.this_week') return 'This week'
        if (key === 'chat.topics.group.earlier') return 'Earlier'
        if (key === 'chat.topics.group.unknown_assistant') return 'Unlinked Assistant'
        if (key === 'chat.topics.group.show_more') return 'Show more conversations'
        if (key === 'chat.topics.hover.last_activity') return `Last activity: ${options?.time ?? ''}`
        if (key === 'chat.topics.group.collapse') return 'Collapse conversations'
        if (key === 'chat.topics.group.collapse_all') return 'Collapse all'
        if (key === 'chat.topics.group.expand_all') return 'Expand all'
        if (key === 'chat.topics.move_to') return 'Move to'
        if (key === 'chat.topics.search.placeholder') return 'Search conversations'
        if (key === 'chat.topics.search.title') return 'Search conversations'
        if (key === 'history.records.shortTitle') return 'History'
        if (key === 'chat.topics.pin') return 'Pin Conversation'
        if (key === 'chat.topics.unpin') return 'Unpin Conversation'
        if (key === 'chat.topics.auto_rename') return 'Generate conversation name'
        if (key === 'chat.topics.edit.title') return 'Edit conversation name'
        if (key === 'settings.topic.position.label') return 'Conversation position'
        if (key === 'settings.topic.position.left') return 'Left'
        if (key === 'settings.topic.position.right') return 'Right'
        if (key === 'chat.topics.empty.description')
          return 'Create a chat and it will stay here so you can continue with its context later.'
        if (key === 'chat.topics.empty.title') return 'No conversations'
        if (key === 'assistants.edit.title') return 'Edit Assistant'
        if (key === 'assistants.pin.title') return 'Pin Assistant'
        if (key === 'assistants.unpin.title') return 'Unpin Assistant'
        if (key === 'launchpad.pin_to_sidebar') return 'Add to sidebar'
        if (key === 'launchpad.unpin_from_sidebar') return 'Remove from sidebar'
        if (key === 'assistants.clear.menu_title') return 'Delete all assistant conversations'
        if (key === 'assistants.delete.title') return 'Delete Assistant'
        if (key === 'assistants.delete.content') return 'Delete this assistant and its conversations?'
        if (key === 'assistants.icon.type') return 'Assistant icon'
        if (key === 'chat.add.assistant.title') return 'Add Assistant'
        if (key === 'assistants.groups.group_by') return 'Show in groups'
        if (key === 'assistants.groups.ungroup') return 'Stop grouping'
        if (key === 'agent.toolPermission.pendingBadge') return 'Pending'
        if (key === 'assistants.groups.ungrouped') return 'Ungrouped'
        if (key === 'settings.assistant.icon.type.emoji') return 'Emoji'
        if (key === 'settings.assistant.icon.type.model') return 'Model'
        if (key === 'settings.assistant.icon.type.none') return 'None'
        if (key === 'assistants.presets.manage.title') return 'Manage Assistants'
        if (key === 'chat.topics.clear.title') return 'Clear messages'
        if (key === 'chat.input.clear.title') return 'Clear all messages?'
        if (key === 'notes.save') return 'Save to notes'
        if (key === 'chat.save.topic.knowledge.menu_title') return 'Save to knowledge base'
        if (key === 'chat.save.topic.knowledge.title') return 'Save to knowledge base'
        if (key === 'chat.topics.copy.title') return 'Copy'
        if (key === 'chat.topics.copy.image') return 'Copy as Image'
        if (key === 'chat.topics.copy.md') return 'Copy as Markdown'
        if (key === 'chat.topics.copy.plain_text') return 'Copy as Plain Text'
        if (key === 'chat.topics.export.title') return 'Export'
        if (key === 'chat.topics.export.image') return 'Export as Image'
        if (key === 'chat.topics.export.image_exporting_keep_page') return 'Exporting image. Please stay on this page.'
        if (key === 'chat.topics.export.image_saved') return 'Image saved successfully'
        if (key === 'chat.topics.export.failed') return 'Export failed'
        if (key === 'chat.topics.export.md.label') return 'Export as Markdown'
        if (key === 'chat.topics.export.md.reason') return 'Export as Markdown with Reasoning'
        if (key === 'chat.topics.export.word') return 'Export as Word'
        if (key === 'chat.topics.export.notion') return 'Export to Notion'
        if (key === 'chat.topics.export.yuque') return 'Export to Yuque'
        if (key === 'chat.topics.export.obsidian') return 'Export to Obsidian'
        if (key === 'chat.topics.export.joplin') return 'Export to Joplin'
        if (key === 'chat.topics.export.siyuan') return 'Export to Siyuan'
        if (key === 'common.delete') return 'Delete'
        if (key === 'common.archive') return 'Archive'
        if (key === 'common.delete_permanently') return 'Delete Permanently'
        if (key === 'common.delete_success') return 'Deleted'
        if (key === 'common.delete_failed') return 'Delete failed'
        if (key === 'common.error') return 'Error'
        if (key === 'common.more') return 'More'
        if (key === 'common.open_in_menu') return 'Open in'
        if (key === 'common.open_in_new_tab') return 'Open in new tab'
        if (key === 'common.pin') return 'Pin'
        if (key === 'common.rename') return 'Rename'
        if (key === 'tab.open_in_new_window') return 'Open in New Window'
        if (key === 'common.cancel') return 'Cancel'
        if (key === 'recycle_bin.move.confirm_action') return 'Move to Recycle Bin'
        if (key === 'recycle_bin.move.confirm_title') return 'Move to Recycle Bin?'
        if (key === 'recycle_bin.already_moved') return 'Already in Recycle Bin'
        if (key === 'recycle_bin.delete.busy') return 'Stop generation before permanently deleting this conversation.'
        if (key === 'recycle_bin.delete.pinned') return 'Unpin this conversation before permanently deleting it.'
        if (key === 'recycle_bin.delete.stale')
          return 'This item has already been deleted or archived. Refresh the list and try again.'
        if (key === 'recycle_bin.move.blocked_generation')
          return 'Stop generation before moving this conversation to the Recycle Bin.'
        if (key === 'common.copy_failed') return 'Copy failed'
        if (key === 'common.confirm') return 'Confirm'
        if (key === 'common.loading') return 'Loading...'
        if (key === 'common.name') return 'Name'
        if (key === 'common.required_field') return 'Required field'
        if (key === 'common.save') return 'Save'
        if (key === 'common.save_failed') return 'Save failed'
        if (key === 'common.saved') return 'Saved'
        if (key === 'common.select_all') return 'Select All'
        if (key === 'message.tools.status.done') return 'Done'
        if (key === 'message.tools.status.error') return 'Error'
        if (key === 'message.tools.status.running') return 'Running'
        if (key === 'chat.topics.manage.deselect_all') return 'Deselect All'
        if (key === 'chat.topics.manage.delete.confirm.title') return 'Delete Conversations'
        if (key === 'chat.topics.manage.delete.confirm.content') return `Delete ${options?.count ?? 0} conversation(s)?`
        if (key === 'chat.topics.manage.move.success') return `Moved ${options?.count ?? 0} conversation(s)`
        if (key === 'chat.add.topic.title') return 'New Conversation'
        if (key === 'common.prompt') return 'Prompt'
        if (key === 'assistants.reorder.error.failed') return 'Failed to reorder assistants'
        if (key === 'chat.topics.delete.shortcut') return `Hold ${options?.key ?? 'Ctrl'} to delete directly`
        return key
      }
    }
    return () => value
  })()
}))

import { mockUseInfiniteQuery, mockUseMutation, mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { MockUsePreference, MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'

import { cacheService } from '@data/CacheService'
import { dataApiService } from '@data/DataApiService'
import type { ResourceListRevealRequest } from '@renderer/components/chat/resourceList/base'
import { getChatDraftCacheKey, writeChatDraftCache } from '@renderer/components/composer/variants/chat/chatDraftCache'
import type * as TopicDataApiModule from '@renderer/hooks/useTopic'
import type { Topic } from '@renderer/types/topic'
import { fetchMessagesSummary } from '@renderer/utils/aiGeneration'
import {
  applyOptimisticTopicDisplayMove,
  TOPIC_PINNED_GROUP_ID,
  TOPIC_UNLINKED_ASSISTANT_GROUP_ID
} from '@renderer/utils/chat/topicsHelpers'
import type { Pin } from '@shared/data/types/pin'
import type { Topic as ApiTopic } from '@shared/data/types/topic'
import { aiErrorCodes } from '@shared/ipc/errors/ai'

import {
  clearPendingTopicImageActionsForTest,
  consumePendingTopicImageActions,
  requestTopicImageAction,
  settleTopicImageActionRequest
} from '../../../../messages/topicImageActionBus'
import { Topics } from '../Topics'

const TOPIC_EXPANSION_TIME_KEY = 'ui.topic.expansion.time'
const TOPIC_EXPANSION_ASSISTANT_KEY = 'ui.topic.expansion.assistant'

const sidebarShortcut = (providerId: string, resourceId: string) => {
  const target: SidebarShortcutTarget = { kind: 'resource', locator: { providerId, resourceId } }
  return { type: 'shortcut' as const, id: createSidebarShortcutId(target), target }
}

// The full set of collapsible time groups; the stored cache is a flat list of
// the ones the user explicitly collapsed (denylist). Empty = everything expanded.
const ALL_TOPIC_TIME_GROUP_IDS = [
  TOPIC_PINNED_GROUP_ID,
  'topic:time:today',
  'topic:time:yesterday',
  'topic:time:this-week',
  'topic:time:earlier'
]

type TopicGroupCollapseFixture = {
  time: string[]
  assistant: string[] | null
}

// Default fixture: nothing collapsed (everything expanded).
function createExpandedTopicGroupExpansionFixture(): TopicGroupCollapseFixture {
  return {
    time: [],
    assistant: []
  }
}

function setTopicGroupExpansionCache(value: TopicGroupCollapseFixture) {
  cacheHookMocks.values.set(TOPIC_EXPANSION_TIME_KEY, value.time)
  cacheHookMocks.values.set(TOPIC_EXPANSION_ASSISTANT_KEY, value.assistant)
}

function getTopicGroupExpansionCache() {
  return {
    time: cacheHookMocks.values.get(TOPIC_EXPANSION_TIME_KEY),
    assistant: cacheHookMocks.values.get(TOPIC_EXPANSION_ASSISTANT_KEY)
  } as TopicGroupCollapseFixture
}

function createApiTopic(overrides: Partial<ApiTopic> = {}) {
  return {
    id: 'topic-a',
    name: 'Alpha topic',
    isNameManuallyEdited: false,
    assistantId: 'assistant-1',
    orderKey: 'a',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
    lastActivityAt: overrides.lastActivityAt ?? overrides.updatedAt ?? '2026-01-01T00:00:00.000Z'
  }
}

function createRendererTopic(overrides: Partial<Topic> = {}): Topic {
  return {
    id: 'topic-a',
    assistantId: 'assistant-1',
    name: 'Alpha topic',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messages: [],
    pinned: false,
    isNameManuallyEdited: false,
    ...overrides,
    lastActivityAt: overrides.lastActivityAt ?? overrides.updatedAt ?? '2026-01-01T00:00:00.000Z'
  }
}

/**
 * Time groups only label themselves when the list spans more than one bucket, so fixtures that
 * assert on a bucket header need an older topic to contrast with.
 */
function withEarlierTopic(items: ApiTopic[]): ApiTopic[] {
  return [
    ...items,
    createApiTopic({
      id: 'topic-earlier',
      name: 'Earlier topic',
      assistantId: 'assistant-1',
      orderKey: 'zzz',
      createdAt: '2025-11-01T01:00:00.000Z',
      updatedAt: '2025-11-01T01:00:00.000Z'
    })
  ]
}

function createTopicPageItems(count: number): ApiTopic[] {
  return Array.from({ length: count }, (_, index) =>
    createApiTopic({
      id: `topic-${index + 1}`,
      name: `Topic ${index + 1}`,
      assistantId: 'assistant-1',
      orderKey: String(index + 1).padStart(3, '0'),
      createdAt: '2026-01-03T01:00:00.000Z',
      updatedAt: '2026-01-03T01:00:00.000Z'
    })
  )
}

function createTopicPin(overrides: Partial<Pin> = {}): Pin {
  return {
    id: 'pin-topic-a',
    entityId: 'topic-a',
    entityType: 'topic',
    orderKey: 'a',
    createdAt: '2026-01-03T12:00:00.000Z',
    updatedAt: '2026-01-03T12:00:00.000Z',
    ...overrides
  }
}

function createAssistant(overrides: Record<string, unknown> = {}) {
  return {
    id: 'assistant-1',
    name: 'Alpha Assistant',
    emoji: '🧪',
    orderKey: 'a',
    groupId: 'group-work',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, reject, resolve }
}

type OnNewTopicMock = Mock<(payload?: { assistantId?: string | null }) => void>

function createAssistantTopicsSource(topics?: readonly ApiTopic[]): AssistantTopicsSource {
  const source =
    topics !== undefined
      ? {
          pages: [{ items: topics }],
          isLoading: false,
          isRefreshing: false,
          error: undefined,
          hasNext: false,
          loadNext: vi.fn(),
          refresh: vi.fn(),
          reset: vi.fn(),
          mutate: vi.fn()
        }
      : mockUseInfiniteQuery('/topics', { limit: 200 })
  const items = source.pages.flatMap((page) => page.items)

  if (source.hasNext && !source.isLoading && !source.isRefreshing) {
    source.loadNext()
  }

  return {
    error: source.error,
    hasNext: source.hasNext,
    isFullyLoaded: !source.isLoading && !source.hasNext,
    isLoading: source.isLoading,
    isLoadingAll: source.isLoading || source.hasNext,
    isRefreshing: source.isRefreshing,
    loadNext: source.loadNext,
    mutate: source.mutate,
    pages: source.pages,
    refetch: source.refresh,
    topics: items,
    ...deriveAssistantTopicsView(items)
  } as unknown as AssistantTopicsSource
}

function renderTopicList({
  activeTopic = createRendererTopic(),
  assistantTopicsSource,
  assistantIdFilter,
  clearActiveTopic = vi.fn(),
  initiallyCollapsed = false,
  onActiveAssistantDeleted,
  onAddAssistant = vi.fn(),
  historyRecordsActive,
  manageAssistantsActive,
  onNewTopic = vi.fn(),
  onManageAssistants,
  onOpenHistoryRecords = vi.fn(),
  onLocalPermanentDeletePendingChange,
  onSetPanePosition,
  panePosition,
  presentation,
  revealRequest
}: {
  activeTopic?: Topic
  assistantTopicsSource?: AssistantTopicsSource
  assistantIdFilter?: string | null
  clearActiveTopic?: Mock<() => void>
  initiallyCollapsed?: boolean
  onActiveAssistantDeleted?: ComponentProps<typeof Topics>['onActiveAssistantDeleted']
  onAddAssistant?: ComponentProps<typeof Topics>['onAddAssistant']
  historyRecordsActive?: ComponentProps<typeof Topics>['historyRecordsActive']
  manageAssistantsActive?: ComponentProps<typeof Topics>['manageAssistantsActive']
  onNewTopic?: OnNewTopicMock
  onManageAssistants?: ComponentProps<typeof Topics>['onManageAssistants']
  onOpenHistoryRecords?: Mock<() => void>
  onLocalPermanentDeletePendingChange?: (id: string | null) => void
  onSetPanePosition?: ComponentProps<typeof Topics>['onSetPanePosition']
  panePosition?: ComponentProps<typeof Topics>['panePosition']
  presentation?: ComponentProps<typeof Topics>['presentation']
  revealRequest?: ResourceListRevealRequest
} = {}) {
  const setActiveTopic = vi.fn()
  const renderNode = (
    nextRevealRequest = revealRequest,
    nextActiveTopic = activeTopic,
    collapseActiveTopic = false
  ) => (
    <Topics
      activeTopic={collapseActiveTopic ? undefined : nextActiveTopic}
      assistantTopicsSource={assistantTopicsSource ?? createAssistantTopicsSource()}
      assistantIdFilter={assistantIdFilter}
      clearActiveTopic={clearActiveTopic}
      historyRecordsActive={historyRecordsActive}
      manageAssistantsActive={manageAssistantsActive}
      onActiveAssistantDeleted={onActiveAssistantDeleted}
      onAddAssistant={onAddAssistant}
      setActiveTopic={setActiveTopic}
      onNewTopic={onNewTopic}
      onManageAssistants={onManageAssistants}
      onOpenHistoryRecords={onOpenHistoryRecords}
      onLocalPermanentDeletePendingChange={onLocalPermanentDeletePendingChange}
      onSetPanePosition={onSetPanePosition}
      panePosition={panePosition}
      presentation={presentation}
      revealRequest={nextRevealRequest}
    />
  )
  const view = render(renderNode(revealRequest, activeTopic, initiallyCollapsed))
  return {
    ...view,
    // Deliberately not RTL's `getByText`: a row's hover card repeats its title, so the raw
    // query is ambiguous. `getByRowText` resolves to the row and errors on a second match.
    getByText: getByRowText,
    clearActiveTopic,
    onAddAssistant,
    onNewTopic,
    onOpenHistoryRecords,
    rerenderTopicList: (
      nextRevealRequest = revealRequest,
      nextActiveTopic = activeTopic,
      options?: { collapseActiveTopic?: boolean }
    ) => view.rerender(renderNode(nextRevealRequest, nextActiveTopic, options?.collapseActiveTopic)),
    setActiveTopic
  }
}

/**
 * A row's hover card repeats its title, so the test HoverCard renders that title a second time.
 * Lookups here always want the row itself, never the card copy.
 */
function outsideHoverCard(matches: HTMLElement[]) {
  return matches.filter((node) => node.closest('[data-slot="hover-card-content"]') === null)
}

function theOnlyOutsideHoverCard(matches: HTMLElement[], name: string | RegExp) {
  const outside = outsideHoverCard(matches)
  if (outside.length !== 1) {
    throw new Error(`Expected exactly one "${name}" outside a hover card, found ${outside.length}`)
  }
  return outside[0]
}

function getByRowText(name: string | RegExp): HTMLElement {
  return theOnlyOutsideHoverCard(screen.getAllByText(name), name)
}

/** Row-scoped variant: the card now renders inside the row, so scope before filtering. */
function getRowText(row: HTMLElement, name: string | RegExp): HTMLElement {
  return theOnlyOutsideHoverCard(within(row).getAllByText(name), name)
}

function queryByRowText(name: string | RegExp): HTMLElement | null {
  const matches = outsideHoverCard(screen.queryAllByText(name))
  if (matches.length > 1) {
    throw new Error(`Expected at most one "${name}" outside a hover card, found ${matches.length}`)
  }
  return matches.length > 0 ? matches[0] : null
}

async function findByRowText(name: string) {
  return waitFor(() => getByRowText(name))
}

function getHoverCards() {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-slot="hover-card-content"]'))
}

function findHoverCard(title: string) {
  return getHoverCards().find((card) => card.textContent?.includes(title))
}

function getTopicRow(topicName: string) {
  const row = getByRowText(topicName).closest('[data-testid="topic-list-row"]')
  expect(row).toBeInTheDocument()
  return row as HTMLElement
}

function getTopicArchiveAction(row: HTMLElement) {
  fireEvent.contextMenu(row)
  const contextMenu = row.closest('[data-testid="context-menu"]')
  const menuContent = contextMenu?.querySelector('[data-testid="context-menu-content"]')
  return within(menuContent as HTMLElement).getByRole('button', { name: 'Archive' })
}

// The drag overlay renders a copy of the dragged row outside the list.
function listedRowTexts() {
  return screen
    .getAllByTestId('topic-list-row')
    .filter((row) => !row.closest('[data-dnd-overlay]'))
    .map((row) => row.textContent ?? '')
}

function deleteTopicRow(row: HTMLElement) {
  fireEvent.click(getTopicArchiveAction(row))
}

const topicStreamStatusCacheKey = (topicId: string) => `topic.stream.statuses.${topicId}` as never
const topicStreamLastSeenCompletionCacheKey = (topicId: string) =>
  `topic.stream.last_seen_completion.${topicId}` as never

function setTopicDraft(topicId: string, text: string) {
  writeChatDraftCache(topicId, {
    text,
    tokens: [],
    files: [],
    knowledgeBaseIds: [],
    mentionedModelIds: [],
    modelMultiSelectMode: false
  })
}

function clearTopicDraftCache(...topicIds: string[]) {
  for (const topicId of topicIds) {
    cacheService.delete(getChatDraftCacheKey(topicId))
  }
}

function setTopicStreamCacheStatus(
  topicId: string,
  status: 'aborted' | 'awaiting-approval' | 'done' | 'error' | 'pending' | 'streaming',
  hasAwaitingApprovalAnchor = false
) {
  cacheService.setShared(topicStreamStatusCacheKey(topicId), {
    status,
    awaitingApprovalAnchors: hasAwaitingApprovalAnchor ? [{ executionId: 'exec-1' }] : []
  } as never)
  cacheService.deleteShared(topicStreamLastSeenCompletionCacheKey(topicId))
}

function clearTopicStreamCache(...topicIds: string[]) {
  for (const topicId of topicIds) {
    cacheService.deleteShared(topicStreamStatusCacheKey(topicId))
    cacheService.deleteShared(topicStreamLastSeenCompletionCacheKey(topicId))
  }
}

/**
 * An entity group header (agent / assistant) switches away when clicked, so its fold control is a
 * separate button beside the label and `aria-expanded` lives there. Bucket headers (workdir, time
 * ranges, pinned) still toggle as one row and keep the attribute on the header button itself.
 */
function groupChevron(groupHeaderButton: HTMLElement): HTMLElement {
  const chevron = groupHeaderButton.parentElement?.querySelector(':scope > button[aria-expanded]')
  if (!chevron) throw new Error('group header has no chevron button')
  return chevron as HTMLElement
}

describe('Topics', () => {
  beforeAll(installDndDomStubs)

  beforeEach(() => {
    vi.clearAllMocks()
    topicDataMocks.deleteTopic.mockReset().mockResolvedValue(undefined)
    topicDataMocks.updateTopic.mockReset().mockResolvedValue(undefined)
    topicRenameMocks.getTopicMessages.mockReset().mockResolvedValue([])
    clearPendingTopicImageActionsForTest()
    topicStreamStatusMocks.statuses.clear()
    topicRowRenderMocks.counts.clear()
    clearTopicStreamCache('topic-a', 'topic-b', 'topic-c', 'topic-d', 'topic-e')
    clearTopicDraftCache('topic-a', 'topic-b', 'topic-c', 'topic-d', 'topic-e')
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(new Date(2026, 0, 3, 12))
    MockUsePreferenceUtils.resetMocks()
    cacheHookMocks.values.clear()
    imageCaptureTargetsMock.targets = undefined
    setTopicGroupExpansionCache(createExpandedTopicGroupExpansionFixture())
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'assistant.icon_type': 'emoji',
      'assistant.tab.sort_type': 'list',
      'chat.topics.sort': { by: 'orderKey' },
      'topic.tab.display_mode': 'assistant',
      'topic.tab.position': 'left',
      'data.export.menus.docx': true,
      'data.export.menus.image': true,
      'data.export.menus.joplin': true,
      'data.export.menus.markdown': true,
      'data.export.menus.markdown_reason': true,
      'data.export.menus.notion': true,
      'data.export.menus.obsidian': true,
      'data.export.menus.plain_text': true,
      'data.export.menus.siyuan': true,
      'data.export.menus.yuque': true
    })
    pinMutationMocks.createPin.mockResolvedValue(createTopicPin())
    pinMutationMocks.deletePin.mockResolvedValue(undefined)
    pinMutationMocks.reorderPin.mockResolvedValue(undefined)
    assistantMutationMocks.deleteAssistant.mockResolvedValue({ deleted: true, deletedTopicIds: [] })
    assistantMutationMocks.restoreAssistant.mockResolvedValue(undefined)
    assistantQueryMocks.refetchAssistants.mockResolvedValue(undefined)
    topicDataMocks.clearTopicMessagesTrigger.mockResolvedValue({ deletedIds: ['message-c'] })
    topicDataMocks.deleteTopicsByAssistantId.mockResolvedValue({ deletedIds: [], deletedCount: 0 })
    ipcMocks.request.mockImplementation((route: string, input: unknown) => {
      if (route === 'trash.assistant.archive' || route === 'trash.assistant.delete_permanently') {
        return assistantMutationMocks.deleteAssistant(input)
      }
      return Promise.resolve(undefined)
    })
    tabsContextMocks.openTab.mockClear()
    tabsContextMocks.setActiveTab.mockClear()
    tabsContextMocks.tabs = []
    windowFrameMocks.mode = 'embedded'
    groupReorderMocks.topicGroups = []
    groupReorderMocks.reorderGroup.mockClear()
    groupReorderMocks.createGroup.mockClear()
    groupReorderMocks.updateGroup.mockClear()
    groupReorderMocks.deleteGroup.mockClear()
    mockUseMutation.mockImplementation((method, path) => {
      if (method === 'POST' && path === '/pins') {
        return { trigger: pinMutationMocks.createPin, isLoading: false, error: undefined }
      }
      if (method === 'DELETE' && path === '/pins/:id') {
        return { trigger: pinMutationMocks.deletePin, isLoading: false, error: undefined }
      }
      if (method === 'PATCH' && path === '/pins/:id/order') {
        return { trigger: pinMutationMocks.reorderPin, isLoading: false, error: undefined }
      }
      if (method === 'POST' && path === '/groups') {
        return { trigger: groupReorderMocks.createGroup, isLoading: false, error: undefined }
      }
      if (method === 'PATCH' && path === '/groups/:id') {
        return { trigger: groupReorderMocks.updateGroup, isLoading: false, error: undefined }
      }
      if (method === 'DELETE' && path === '/groups/:id') {
        return { trigger: groupReorderMocks.deleteGroup, isLoading: false, error: undefined }
      }
      if (method === 'DELETE' && path === '/assistants/:id') {
        return { trigger: assistantMutationMocks.deleteAssistant, isLoading: false, error: undefined }
      }
      if (method === 'POST' && path === '/assistants/:id/restore') {
        return { trigger: assistantMutationMocks.restoreAssistant, isLoading: false, error: undefined }
      }
      if (method === 'DELETE' && path === '/topics/:topicId/messages') {
        return { trigger: topicDataMocks.clearTopicMessagesTrigger, isLoading: false, error: undefined }
      }
      return { trigger: vi.fn(), isLoading: false, error: undefined }
    })
    conversationOwnerPopupMocks.show.mockImplementation(
      async ({ action }: { action: (deleteChildren: boolean) => void | Promise<void> }) => {
        await action(false)
        return true
      }
    )
    permanentDeletePopupMocks.show.mockReset()
    permanentDeletePopupMocks.show.mockResolvedValue(false)
    mockUseQuery.mockImplementation((path, options) => {
      if (path === '/pins') {
        const entityType = options?.query?.entityType
        const enabled = options?.enabled
        return {
          data:
            enabled === false
              ? undefined
              : entityType === 'assistant'
                ? []
                : [{ id: 'pin-topic-b', entityId: 'topic-b', entityType: 'topic' }],
          isLoading: false,
          isRefreshing: false,
          error: undefined,
          refetch: vi.fn().mockResolvedValue(undefined),
          mutate: vi.fn().mockResolvedValue(undefined)
        }
      }
      if (path === '/assistants') {
        return {
          data: {
            items: [
              createAssistant(),
              createAssistant({
                id: 'assistant-2',
                name: 'Beta Assistant',
                emoji: '✍️',
                orderKey: 'b',
                groupId: 'group-home'
              })
            ],
            total: 2
          },
          isLoading: false,
          isRefreshing: false,
          error: undefined,
          refetch: assistantQueryMocks.refetchAssistants,
          mutate: vi.fn().mockResolvedValue(undefined)
        }
      }
      if (path === '/groups') {
        const entityType = options?.query?.entityType
        return {
          data:
            entityType === 'topic'
              ? groupReorderMocks.topicGroups
              : [
                  {
                    id: 'group-work',
                    entityType: 'assistant',
                    name: 'Work',
                    orderKey: 'a',
                    createdAt: '2026-01-01T00:00:00.000Z',
                    updatedAt: '2026-01-01T00:00:00.000Z'
                  },
                  {
                    id: 'group-home',
                    entityType: 'assistant',
                    name: 'Home',
                    orderKey: 'b',
                    createdAt: '2026-01-01T00:00:00.000Z',
                    updatedAt: '2026-01-01T00:00:00.000Z'
                  }
                ],
          isLoading: false,
          isRefreshing: false,
          error: undefined,
          refetch: vi.fn().mockResolvedValue(undefined),
          mutate: vi.fn().mockResolvedValue(undefined)
        }
      }
      return {
        data: undefined,
        isLoading: false,
        isRefreshing: false,
        error: undefined,
        refetch: vi.fn().mockResolvedValue(undefined),
        mutate: vi.fn().mockResolvedValue(undefined)
      }
    })
    mockUseInfiniteQuery.mockReturnValue({
      pages: [
        {
          items: [
            createApiTopic({
              id: 'topic-a',
              name: 'Alpha topic',
              assistantId: 'assistant-1',
              orderKey: 'a',
              createdAt: '2026-01-03T01:00:00.000Z',
              updatedAt: '2026-01-03T01:00:00.000Z'
            }),
            createApiTopic({
              id: 'topic-b',
              name: 'Beta pinned',
              assistantId: 'assistant-1',
              orderKey: 'b',
              createdAt: '2026-01-02T01:00:00.000Z',
              updatedAt: '2026-01-02T01:00:00.000Z'
            }),
            createApiTopic({
              id: 'topic-c',
              name: 'Gamma topic',
              assistantId: 'assistant-2',
              orderKey: 'c',
              createdAt: '2026-01-01T01:00:00.000Z',
              updatedAt: '2026-01-01T01:00:00.000Z'
            }),
            createApiTopic({
              id: 'topic-e',
              name: 'Epsilon yesterday',
              assistantId: 'assistant-2',
              orderKey: 'e',
              createdAt: '2026-01-02T01:00:00.000Z',
              updatedAt: '2026-01-02T01:00:00.000Z'
            }),
            createApiTopic({
              id: 'topic-d',
              name: 'Delta archive',
              assistantId: 'assistant-2',
              orderKey: 'd',
              createdAt: '2025-12-20T01:00:00.000Z',
              updatedAt: '2025-12-20T01:00:00.000Z'
            })
          ]
        }
      ],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate: vi.fn()
    })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('renders pinned and time groups and protects pinned rows from inline delete', () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'time')
    const { setActiveTopic } = renderTopicList()
    expect(getTopicRow('Beta pinned').querySelector('[aria-label="Unpin Conversation"]')).toHaveAttribute(
      'aria-pressed',
      'true'
    )

    fireEvent.click(getByRowText('Gamma topic'))
    expect(setActiveTopic).toHaveBeenCalledWith(expect.objectContaining({ id: 'topic-c' }))
  })

  it.each(['{Enter}', '[Space]'])(
    'opens the active conversation exactly once with %s from the listbox',
    async (key) => {
      const user = userEvent.setup()
      const { setActiveTopic } = renderTopicList()
      const listbox = screen.getByRole('listbox')
      const target = getTopicRow('Gamma topic')
      listbox.focus()
      for (let step = 0; step < 5 && listbox.getAttribute('aria-activedescendant') !== target.id; step++) {
        await user.keyboard('{ArrowDown}')
      }
      expect(listbox).toHaveAttribute('aria-activedescendant', target.id)
      expect(setActiveTopic).not.toHaveBeenCalled()
      await user.keyboard(key)
      expect(setActiveTopic).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'topic-c' }))
    }
  )

  it('shows a new conversation placeholder for empty topic names', () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'time')
    mockUseInfiniteQuery.mockReturnValue({
      pages: [
        {
          items: [
            createApiTopic({
              id: 'topic-empty',
              name: '',
              assistantId: 'assistant-1',
              orderKey: 'a',
              createdAt: '2026-01-03T01:00:00.000Z',
              updatedAt: '2026-01-03T01:00:00.000Z'
            })
          ]
        }
      ],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate: vi.fn()
    })
    const { setActiveTopic } = renderTopicList()

    fireEvent.click(getRowText(screen.getByTestId('topic-list-row'), 'chat.conversation.new'))

    expect(setActiveTopic).toHaveBeenCalledWith(expect.objectContaining({ id: 'topic-empty', name: '' }))
  })

  it('shows the full name and last activity time on a conversation row hover card', () => {
    const longTitle = 'A conversation name long enough that the truncated row can never show it in full'
    mockUseInfiniteQuery.mockReturnValue({
      pages: [
        {
          items: [
            createApiTopic({
              id: 'topic-hover',
              name: longTitle,
              assistantId: 'assistant-1',
              orderKey: 'a',
              createdAt: '2026-01-02T08:15:00.000Z',
              updatedAt: '2026-01-03T09:20:00.000Z',
              lastActivityAt: '2026-03-05T06:30:00.000Z'
            })
          ]
        }
      ],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate: vi.fn()
    })
    renderTopicList()
    const hoverCard = findHoverCard(longTitle)

    expect(hoverCard).toBeDefined()
    expect(hoverCard).toHaveTextContent(longTitle)
    expect(hoverCard).toHaveTextContent('Last activity: 2026-03-05 06:30')
    // The card reports when the conversation was last active, not when it was created or renamed.
    expect(hoverCard).not.toHaveTextContent('2026-01-02')
    expect(hoverCard).not.toHaveTextContent('2026-01-03')
  })

  it('drops the hover card while a conversation is renamed inline', () => {
    mockUseInfiniteQuery.mockReturnValue({
      pages: [
        {
          items: [createApiTopic({ id: 'topic-rename-hover', name: 'Renamable topic', assistantId: 'assistant-1' })]
        }
      ],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate: vi.fn()
    })
    const { getByText } = renderTopicList()
    expect(findHoverCard('Renamable topic')).toBeDefined()

    fireEvent.doubleClick(getByText('Renamable topic'))

    // A card would sit on top of the rename input the user is typing into.
    expect(findHoverCard('Renamable topic')).toBeUndefined()
  })

  it('clears the active topic after deleting the final remaining topic', async () => {
    mockUseInfiniteQuery.mockReturnValue({
      pages: [
        {
          items: [
            createApiTopic({
              id: 'topic-a',
              name: 'Alpha topic',
              assistantId: 'assistant-1',
              orderKey: 'a'
            })
          ]
        }
      ],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate: vi.fn()
    })

    const { clearActiveTopic, onNewTopic } = renderTopicList({
      activeTopic: createRendererTopic({ id: 'topic-a', assistantId: 'assistant-1', name: 'Alpha topic' })
    })

    const topicRow = getTopicRow('Alpha topic')
    deleteTopicRow(topicRow)

    await vi.waitFor(() => expect(topicDataMocks.deleteTopic).toHaveBeenCalledWith('topic-a'))
    await vi.waitFor(() => expect(clearActiveTopic).toHaveBeenCalledOnce())
    expect(onNewTopic).not.toHaveBeenCalled()
  })

  it('deleting the last unlinked topic selects the latest remaining topic instead of seeding a new unlinked one', async () => {
    mockUseInfiniteQuery.mockReturnValue({
      pages: [
        {
          items: [
            createApiTopic({
              id: 'topic-a',
              name: 'Alpha topic',
              assistantId: 'assistant-1',
              orderKey: 'a',
              createdAt: '2026-01-03T01:00:00.000Z',
              updatedAt: '2026-01-03T01:00:00.000Z'
            }),
            createApiTopic({
              id: 'topic-unlinked',
              name: 'Default topic',
              assistantId: undefined,
              orderKey: 'b',
              createdAt: '2026-01-02T01:00:00.000Z',
              updatedAt: '2026-01-02T01:00:00.000Z'
            })
          ]
        }
      ],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate: vi.fn()
    })

    const { onNewTopic, setActiveTopic } = renderTopicList({
      activeTopic: createRendererTopic({ id: 'topic-unlinked', name: 'Default topic', assistantId: undefined })
    })

    const topicRow = getTopicRow('Default topic')
    deleteTopicRow(topicRow)

    await vi.waitFor(() => expect(topicDataMocks.deleteTopic).toHaveBeenCalledWith('topic-unlinked'))
    // The unlinked assistant group is a display fallback, not a real assistant: deleting its last
    // topic must not seed a fresh unlinked topic. Fall back to the latest remaining topic instead.
    await vi.waitFor(() => expect(setActiveTopic).toHaveBeenCalledWith(expect.objectContaining({ id: 'topic-a' })))
    expect(onNewTopic).not.toHaveBeenCalled()
  })

  it('deleting the sole unlinked topic clears the active selection', async () => {
    mockUseInfiniteQuery.mockReturnValue({
      pages: [
        {
          items: [
            createApiTopic({
              id: 'topic-unlinked',
              name: 'Default topic',
              assistantId: undefined,
              orderKey: 'a'
            })
          ]
        }
      ],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate: vi.fn()
    })

    const { clearActiveTopic, onNewTopic } = renderTopicList({
      activeTopic: createRendererTopic({ id: 'topic-unlinked', name: 'Default topic', assistantId: undefined })
    })

    const topicRow = getTopicRow('Default topic')
    deleteTopicRow(topicRow)

    await vi.waitFor(() => expect(topicDataMocks.deleteTopic).toHaveBeenCalledWith('topic-unlinked'))
    await vi.waitFor(() => expect(clearActiveTopic).toHaveBeenCalledOnce())
    expect(onNewTopic).not.toHaveBeenCalled()
  })

  it('uses the top header action to add an assistant in assistant display mode', () => {
    const onAddAssistant = vi.fn()
    const { onNewTopic } = renderTopicList({ onAddAssistant })
    const addAssistantButton = screen.getByRole('button', { name: 'Add Assistant' })

    fireEvent.click(addAssistantButton)

    expect(onAddAssistant).toHaveBeenCalledTimes(1)
    expect(onNewTopic).not.toHaveBeenCalled()
  })

  it('shows assistant-less topics in right panel mode', () => {
    mockUseInfiniteQuery.mockReturnValue({
      pages: [
        {
          items: [
            createApiTopic({
              id: 'topic-default',
              name: 'Default topic',
              assistantId: undefined,
              orderKey: 'a'
            }),
            createApiTopic({
              id: 'topic-alpha',
              name: 'Alpha topic',
              assistantId: 'assistant-1',
              orderKey: 'b'
            })
          ]
        }
      ],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate: vi.fn()
    })

    renderTopicList({
      activeTopic: createRendererTopic({ id: 'topic-default', name: 'Default topic', assistantId: undefined }),
      assistantIdFilter: null,
      presentation: 'right-panel'
    })

    expect(getByRowText('Default topic')).toBeInTheDocument()
    expect(queryByRowText('Alpha topic')).not.toBeInTheDocument()
  })

  it('orders right-panel topics manually and persists same-group drag reorders', async () => {
    mockUseInfiniteQuery.mockReturnValue({
      pages: [
        {
          items: [
            createApiTopic({
              id: 'topic-a',
              name: 'Alpha topic',
              assistantId: 'assistant-1',
              orderKey: 'a',
              lastActivityAt: '2026-01-01T01:00:00.000Z'
            }),
            createApiTopic({
              id: 'topic-d',
              name: 'Delta archive',
              assistantId: 'assistant-1',
              orderKey: 'd',
              lastActivityAt: '2026-01-01T02:00:00.000Z'
            }),
            createApiTopic({
              id: 'topic-c',
              name: 'Gamma topic',
              assistantId: 'assistant-1',
              orderKey: 'c',
              lastActivityAt: '2026-01-01T03:00:00.000Z'
            })
          ]
        }
      ],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate: vi.fn()
    })

    renderTopicList({ assistantIdFilter: 'assistant-1', presentation: 'right-panel' })

    const rowTexts = () => screen.getAllByTestId('topic-list-row').map((row) => row.textContent ?? '')
    const rowIndex = (name: string) => rowTexts().findIndex((text) => text.includes(name))
    expect(rowIndex('Alpha topic')).toBeLessThan(rowIndex('Gamma topic'))
    expect(rowIndex('Gamma topic')).toBeLessThan(rowIndex('Delta archive'))

    await dragRow({ source: 'item:topic-c', target: 'item:topic-a', side: 'before' })

    await vi.waitFor(() =>
      expect(topicDataMocks.moveTopic).toHaveBeenCalledWith('topic-c', {
        assistantId: undefined,
        anchor: { before: 'topic-a' }
      })
    )
    expect(topicDataMocks.moveTopic).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(rowIndex('Gamma topic')).toBeLessThan(rowIndex('Alpha topic')))
  })

  it('pins from the trailing row button without selecting the topic', async () => {
    const { getByText, setActiveTopic } = renderTopicList()

    const alphaRow = getByText('Alpha topic').closest('[data-testid="topic-list-row"]')
    const pinButton = alphaRow?.querySelector('[aria-label="Pin Conversation"]')
    expect(pinButton ?? null).toBeInTheDocument()

    fireEvent.click(pinButton as Element)

    await vi.waitFor(() =>
      expect(pinMutationMocks.createPin).toHaveBeenCalledWith({
        body: { entityType: 'topic', entityId: 'topic-a' }
      })
    )
    expect(setActiveTopic).not.toHaveBeenCalled()
  })

  it('keeps a pinned topic aligned with its assistant icon', () => {
    const { getByText } = renderTopicList()
    const pinnedRow = getByText('Beta pinned').closest('[data-testid="topic-list-row"]')

    // The leading slot is the horizontal alignment contract shared with the assistant header icon.
    expect(pinnedRow?.querySelector('[data-resource-list-leading-slot="true"]') ?? null).toBeInTheDocument()
  })

  it('keeps the leading slot when assistant icons are hidden', () => {
    MockUsePreferenceUtils.setPreferenceValue('assistant.icon_type' as never, 'none')
    const { getByText } = renderTopicList()
    const pinnedRow = getByText('Beta pinned').closest('[data-testid="topic-list-row"]')

    expect(pinnedRow?.querySelector('[data-resource-list-leading-slot="true"]') ?? null).toBeInTheDocument()
  })

  it('unpins from the trailing row button', async () => {
    const { getByText } = renderTopicList()

    const betaRow = getByText('Beta pinned').closest('[data-testid="topic-list-row"]')
    const unpinButton = betaRow?.querySelector('[aria-label="Unpin Conversation"]')
    expect(unpinButton ?? null).toBeInTheDocument()

    fireEvent.click(unpinButton as Element)

    await vi.waitFor(() => expect(pinMutationMocks.deletePin).toHaveBeenCalledWith({ params: { id: 'pin-topic-b' } }))
  })

  it('moves a topic into the pinned group immediately after pinning without refreshing topics', async () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'time')
    pinMutationMocks.createPin.mockResolvedValue(createTopicPin())

    const { getByText, rerenderTopicList } = renderTopicList()
    fireEvent.click(screen.getByRole('button', { name: 'Pinned' }))
    expect(queryByRowText('Alpha topic')).toBeInTheDocument()

    const alphaRow = getByText('Alpha topic').closest('[data-testid="topic-list-row"]')
    fireEvent.click(alphaRow?.querySelector('[aria-label="Pin Conversation"]') as Element)
    await vi.waitFor(() => expect(pinMutationMocks.createPin).toHaveBeenCalled())

    expect(topicDataMocks.refreshTopics).not.toHaveBeenCalled()
    expect(queryByRowText('Alpha topic')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Pinned' }))
    rerenderTopicList()
    expect(getByRowText('Alpha topic')).toBeInTheDocument()
  })

  it('keeps pin actions in the topic context menu and changes topic position from the menu', async () => {
    const { getByText } = renderTopicList()

    fireEvent.contextMenu(getByText('Alpha topic'))
    const alphaMenu = getByText('Alpha topic').closest('[data-testid="context-menu"]')
    const menuContent = alphaMenu?.querySelector('[data-testid="context-menu-content"]')

    fireEvent.click(within(menuContent as HTMLElement).getByText('Right'))

    await vi.waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('topic.tab.position' as never)).toBe('right')
    })
  })

  it('hides topic position actions when pane position is controlled without a setter', () => {
    const { getByText } = renderTopicList({ panePosition: 'left' })
    const panePositionHookIndex = MockUsePreference.usePreference.mock.calls.findIndex(
      ([key]) => key === 'topic.tab.position'
    )
    const setStoredPanePosition = MockUsePreference.usePreference.mock.results[panePositionHookIndex]?.value[1] as Mock

    fireEvent.contextMenu(getByText('Alpha topic'))
    const alphaMenu = getByText('Alpha topic').closest('[data-testid="context-menu"]')
    const menuContent = alphaMenu?.querySelector('[data-testid="context-menu-content"]')

    expect(menuContent ?? null).toBeInTheDocument()
    expect(menuContent).not.toHaveTextContent('Conversation position')
    expect(setStoredPanePosition).not.toHaveBeenCalled()
  })

  it('moves a topic to another assistant from the context menu', async () => {
    const activeTopic = createRendererTopic({ messages: [{ id: 'message-a' } as Topic['messages'][number]] })
    const { getByText, setActiveTopic } = renderTopicList({ activeTopic })

    fireEvent.contextMenu(getByText('Alpha topic'))
    const alphaMenu = getByText('Alpha topic').closest('[data-testid="context-menu"]')
    const menuContent = alphaMenu?.querySelector('[data-testid="context-menu-content"]')

    fireEvent.click(within(menuContent as HTMLElement).getByRole('button', { name: /Beta Assistant/ }))

    await vi.waitFor(() =>
      expect(topicDataMocks.updateTopic).toHaveBeenCalledWith('topic-a', { assistantId: 'assistant-2' })
    )
    expect(setActiveTopic).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'topic-a', assistantId: 'assistant-2', messages: activeTopic.messages })
    )
    expect(toast.success).toHaveBeenCalledWith('Moved 1 conversation(s)')
  })

  it('reports a failed move to another assistant with its caption, reason and the original cause', async () => {
    const failure = new Error('disk locked')
    topicDataMocks.updateTopic.mockRejectedValueOnce(failure)
    const { getByText } = renderTopicList()

    fireEvent.contextMenu(getByText('Alpha topic'))
    const alphaMenu = getByText('Alpha topic').closest('[data-testid="context-menu"]')
    const menuContent = alphaMenu?.querySelector('[data-testid="context-menu-content"]')
    fireEvent.click(within(menuContent as HTMLElement).getByRole('button', { name: /Beta Assistant/ }))

    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'chat.topics.manage.move.error',
          description: 'disk locked',
          cause: failure,
          data: expect.objectContaining({ source: 'chat', operation: 'topic.move', recordId: 'topic-a' })
        })
      )
    )
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('changes the right-panel topic list to the left side from the context menu', async () => {
    const onSetPanePosition = vi.fn()
    const { getByText } = renderTopicList({
      assistantIdFilter: 'assistant-1',
      onSetPanePosition,
      panePosition: 'right',
      presentation: 'right-panel'
    })

    fireEvent.contextMenu(getByText('Alpha topic'))
    const alphaMenu = getByText('Alpha topic').closest('[data-testid="context-menu"]')
    const menuContent = alphaMenu?.querySelector('[data-testid="context-menu-content"]')

    expect(menuContent ?? null).toBeInTheDocument()
    const leftAction = within(menuContent as HTMLElement).getByRole('button', { name: 'Left' })
    expect(leftAction).not.toBeDisabled()
    fireEvent.click(leftAction)

    await vi.waitFor(() => {
      expect(onSetPanePosition).toHaveBeenCalledWith('left')
    })
  })

  it('offers Archive and a separate permanent delete in the topic context menu', () => {
    const { getByText } = renderTopicList()

    fireEvent.contextMenu(getByText('Alpha topic'))
    const alphaMenu = getByText('Alpha topic').closest('[data-testid="context-menu"]')
    const menuContent = alphaMenu?.querySelector('[data-testid="context-menu-content"]')
    expect(menuContent ?? null).toBeInTheDocument()
    expect(menuContent).not.toHaveTextContent('Edit Assistant')

    const menu = within(menuContent as HTMLElement)
    const clearMessages = menu.getByRole('button', { name: 'Clear messages' })
    const archive = menu.getByRole('button', { name: 'Archive' })
    expect(clearMessages).toBeEnabled()
    expect(clearMessages.previousElementSibling).toHaveAttribute('data-testid', 'context-menu-separator')
    expect(clearMessages.nextElementSibling).toBe(archive)
    expect(archive).toBeEnabled()
    expect(menu.getByRole('button', { name: /Delete Permanently/ })).toBeEnabled()
  })

  it('does not delete a topic until permanent deletion is confirmed', async () => {
    let confirm: (() => Promise<void>) | undefined
    permanentDeletePopupMocks.show.mockImplementation((params: { action: () => Promise<void> }) => {
      confirm = params.action
      return new Promise(() => undefined)
    })
    const { getByText } = renderTopicList()

    fireEvent.contextMenu(getByText('Alpha topic'))
    const menuContent = getByText('Alpha topic')
      .closest('[data-testid="context-menu"]')
      ?.querySelector('[data-testid="context-menu-content"]')
    fireEvent.click(within(menuContent as HTMLElement).getByRole('button', { name: /Delete Permanently/ }))

    await vi.waitFor(() => expect(permanentDeletePopupMocks.show).toHaveBeenCalledOnce())
    expect(confirm).toEqual(expect.any(Function))
    expect(topicDataMocks.deleteTopic).not.toHaveBeenCalled()
    expect(recycleBinFeedbackMocks.showRecycleBinUndo).not.toHaveBeenCalled()
  })

  it('permanently deletes the confirmed topic and keeps the neighbour when that topic was still selected', async () => {
    permanentDeletePopupMocks.show.mockImplementation(async ({ action }: { action: () => Promise<void> }) => {
      await action()
      return true
    })
    topicDataMocks.deleteTopic.mockResolvedValueOnce({ deletedIds: ['topic-a'], deletedCount: 1 })
    const { getByText, setActiveTopic, clearActiveTopic } = renderTopicList({
      activeTopic: createRendererTopic({ id: 'topic-a', assistantId: 'assistant-1', name: 'Alpha topic' })
    })

    fireEvent.contextMenu(getByText('Alpha topic'))
    const menuContent = getByText('Alpha topic')
      .closest('[data-testid="context-menu"]')
      ?.querySelector('[data-testid="context-menu-content"]')
    fireEvent.click(within(menuContent as HTMLElement).getByRole('button', { name: /Delete Permanently/ }))

    await vi.waitFor(() =>
      expect(topicDataMocks.deleteTopic).toHaveBeenCalledExactlyOnceWith('topic-a', {
        permanent: true,
        targetState: 'active'
      })
    )
    expect(setActiveTopic).toHaveBeenCalledWith(expect.objectContaining({ id: 'topic-b' }))
    expect(clearActiveTopic).not.toHaveBeenCalled()
    expect(recycleBinFeedbackMocks.showRecycleBinUndo).not.toHaveBeenCalled()
  })

  it('keeps same-assistant neighbor B when NOT_FOUND would otherwise activate globally latest C', async () => {
    const topicC = createApiTopic({
      id: 'topic-c',
      name: 'Latest topic',
      assistantId: 'assistant-1',
      orderKey: 'a',
      updatedAt: '2026-05-03T00:00:00.000Z'
    })
    const topicA = createApiTopic({
      id: 'topic-a',
      name: 'Alpha topic',
      assistantId: 'assistant-1',
      orderKey: 'b',
      updatedAt: '2026-05-02T00:00:00.000Z'
    })
    const topicB = createApiTopic({
      id: 'topic-b',
      name: 'Beta topic',
      assistantId: 'assistant-1',
      orderKey: 'c',
      updatedAt: '2026-05-01T00:00:00.000Z'
    })
    const pending: Array<string | null> = []
    permanentDeletePopupMocks.show.mockImplementation(async ({ action }: { action: () => Promise<void> }) => {
      await action()
      return true
    })
    const { setActiveTopic, rerenderTopicList } = renderTopicList({
      activeTopic: createRendererTopic({ id: 'topic-a', assistantId: 'assistant-1', name: 'Alpha topic' }),
      assistantTopicsSource: createAssistantTopicsSource([topicC, topicA, topicB]),
      onLocalPermanentDeletePendingChange: (id) => {
        pending.push(id)
      }
    })
    topicDataMocks.deleteTopic.mockImplementation(async () => {
      if (pending.at(-1) !== 'topic-a') {
        await act(async () => {
          rerenderTopicList(
            undefined,
            createRendererTopic({ id: 'topic-c', assistantId: 'assistant-1', name: 'Latest topic' })
          )
        })
      }
      return { deletedIds: ['topic-a'], deletedCount: 1 }
    })

    const topicRow = getTopicRow('Alpha topic')
    fireEvent.contextMenu(getRowText(topicRow, 'Alpha topic'))
    const menuContent = topicRow
      .closest('[data-testid="context-menu"]')
      ?.querySelector('[data-testid="context-menu-content"]')
    fireEvent.click(within(menuContent as HTMLElement).getByRole('button', { name: /Delete Permanently/ }))

    await vi.waitFor(() => expect(setActiveTopic).toHaveBeenCalledWith(expect.objectContaining({ id: 'topic-b' })))
    expect(setActiveTopic).not.toHaveBeenCalledWith(expect.objectContaining({ id: 'topic-c' }))
    expect(pending).toEqual(['topic-a', null])
  })

  it('clears selection after permanently deleting the last topic', async () => {
    mockUseInfiniteQuery.mockReturnValue({
      pages: [
        {
          items: [
            createApiTopic({
              id: 'topic-a',
              name: 'Alpha topic',
              assistantId: 'assistant-1',
              orderKey: 'a'
            })
          ]
        }
      ],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate: vi.fn()
    })
    permanentDeletePopupMocks.show.mockImplementation(async ({ action }: { action: () => Promise<void> }) => {
      await action()
      return true
    })
    topicDataMocks.deleteTopic.mockResolvedValueOnce({ deletedIds: ['topic-a'], deletedCount: 1 })
    const { clearActiveTopic, setActiveTopic } = renderTopicList({
      activeTopic: createRendererTopic({ id: 'topic-a', assistantId: 'assistant-1', name: 'Alpha topic' })
    })

    const topicRow = getTopicRow('Alpha topic')
    fireEvent.contextMenu(getRowText(topicRow, 'Alpha topic'))
    const menuContent = topicRow
      .closest('[data-testid="context-menu"]')
      ?.querySelector('[data-testid="context-menu-content"]')
    fireEvent.click(within(menuContent as HTMLElement).getByRole('button', { name: /Delete Permanently/ }))

    await vi.waitFor(() => expect(clearActiveTopic).toHaveBeenCalledOnce())
    expect(setActiveTopic).not.toHaveBeenCalled()
    expect(recycleBinFeedbackMocks.showRecycleBinUndo).not.toHaveBeenCalled()
  })

  it('does not change selection when permanent deletion is stale or fails', async () => {
    const { getByText, setActiveTopic, clearActiveTopic } = renderTopicList({
      activeTopic: createRendererTopic({ id: 'topic-a', assistantId: 'assistant-1', name: 'Alpha topic' })
    })
    const openPermanentDelete = () => {
      fireEvent.contextMenu(getByText('Alpha topic'))
      const menuContent = getByText('Alpha topic')
        .closest('[data-testid="context-menu"]')
        ?.querySelector('[data-testid="context-menu-content"]')
      fireEvent.click(within(menuContent as HTMLElement).getByRole('button', { name: /Delete Permanently/ }))
    }

    topicDataMocks.deleteTopic.mockResolvedValueOnce({ deletedIds: [], deletedCount: 0 })
    permanentDeletePopupMocks.show.mockImplementationOnce(async ({ action }: { action: () => Promise<void> }) => {
      await action()
      return true
    })
    openPermanentDelete()
    await vi.waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith(
        'This item has already been deleted or archived. Refresh the list and try again.'
      )
    )
    expect(topicDataMocks.deleteTopic).toHaveBeenCalledExactlyOnceWith('topic-a', {
      permanent: true,
      targetState: 'active'
    })
    expect(setActiveTopic).not.toHaveBeenCalled()
    expect(clearActiveTopic).not.toHaveBeenCalled()

    let failure: unknown
    topicDataMocks.deleteTopic.mockReset()
    topicDataMocks.deleteTopic.mockRejectedValueOnce(
      new IpcError(trashErrorCodes.TRASH_TARGET_NOT_FOUND, 'Topic already archived')
    )
    permanentDeletePopupMocks.show.mockImplementationOnce(async ({ action }: { action: () => Promise<void> }) => {
      try {
        await action()
      } catch (error) {
        failure = error
        return false
      }
      return true
    })
    openPermanentDelete()
    await vi.waitFor(() =>
      expect(failure).toEqual(
        expect.objectContaining({
          message: 'This item has already been deleted or archived. Refresh the list and try again.'
        })
      )
    )
    expect(setActiveTopic).not.toHaveBeenCalled()
    expect(clearActiveTopic).not.toHaveBeenCalled()
    expect(recycleBinFeedbackMocks.showRecycleBinUndo).not.toHaveBeenCalled()
  })

  it('rechecks pinned and busy state when permanent deletion is confirmed', async () => {
    let confirm: (() => Promise<void>) | undefined
    permanentDeletePopupMocks.show.mockImplementation((params: { action: () => Promise<void> }) => {
      confirm = params.action
      return new Promise(() => undefined)
    })
    const { getByText, rerenderTopicList } = renderTopicList()
    fireEvent.contextMenu(getByText('Alpha topic'))
    const menuContent = getByText('Alpha topic')
      .closest('[data-testid="context-menu"]')
      ?.querySelector('[data-testid="context-menu-content"]')
    fireEvent.click(within(menuContent as HTMLElement).getByRole('button', { name: /Delete Permanently/ }))
    await vi.waitFor(() => expect(confirm).toEqual(expect.any(Function)))

    setTopicStreamCacheStatus('topic-a', 'pending')
    await expect(confirm?.()).rejects.toThrow('Stop generation before permanently deleting this conversation.')
    expect(topicDataMocks.deleteTopic).not.toHaveBeenCalled()
    expect(toast.info).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()

    clearTopicStreamCache('topic-a')
    const pins = mockUseQuery.getMockImplementation()
    if (!pins) throw new Error('mockUseQuery implementation is not configured')
    mockUseQuery.mockImplementation((path, options) => {
      const result = pins(path, options)
      if (path === '/pins' && options?.query?.entityType !== 'assistant') {
        return { ...result, data: [{ id: 'pin-topic-a', entityId: 'topic-a', entityType: 'topic' }] }
      }
      return result
    })
    await act(async () => {
      rerenderTopicList()
    })
    await expect(confirm?.()).rejects.toThrow('Unpin this conversation before permanently deleting it.')
    expect(topicDataMocks.deleteTopic).not.toHaveBeenCalled()
    expect(toast.info).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('adds a topic shortcut without changing its conversation pin', async () => {
    MockUsePreferenceUtils.setPreferenceValue('ui.sidebar_shortcut' as never, [])
    const { getByText } = renderTopicList()

    fireEvent.contextMenu(getByText('Alpha topic'))
    const alphaMenu = getByText('Alpha topic').closest('[data-testid="context-menu"]')
    const menuContent = alphaMenu?.querySelector('[data-testid="context-menu-content"]')
    fireEvent.click(within(menuContent as HTMLElement).getByRole('button', { name: 'Add to sidebar' }))

    await vi.waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('ui.sidebar_shortcut' as never)).toEqual([
        { ...sidebarShortcut('core.topic', 'topic-a'), fallbackLabel: 'Alpha topic' }
      ])
    )
    expect(pinMutationMocks.createPin).not.toHaveBeenCalled()
  })

  it('clears a non-active topic from its context menu without switching the conversation', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    const { getByText, setActiveTopic } = renderTopicList()

    fireEvent.contextMenu(getByText('Gamma topic'))
    const gammaMenu = getByText('Gamma topic').closest('[data-testid="context-menu"]')
    const menuContent = gammaMenu?.querySelector('[data-testid="context-menu-content"]')
    await user.click(within(menuContent as HTMLElement).getByRole('button', { name: 'Clear messages' }))

    await vi.waitFor(() =>
      expect(topicDataMocks.clearTopicMessagesTrigger).toHaveBeenCalledExactlyOnceWith({
        params: { topicId: 'topic-c' }
      })
    )
    expect(setActiveTopic).not.toHaveBeenCalled()
    expect(confirmActionShow).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Clear all messages?', okText: 'Confirm', action: expect.any(Function) })
    )
  })

  it('groups both open destinations for the current topic', async () => {
    const { getByText, setActiveTopic } = renderTopicList({
      activeTopic: createRendererTopic({ id: 'topic-a', assistantId: 'assistant-1', name: 'Alpha topic' }),
      onSetPanePosition: vi.fn(),
      panePosition: 'left'
    })

    const row = getByText('Alpha topic')
    fireEvent.contextMenu(row)
    const menu = row.closest('[data-testid="context-menu"]')
    const getMenuContent = () => within(menu?.querySelector('[data-testid="context-menu-content"]') as HTMLElement)
    const menuContent = getMenuContent()
    const openInTrigger = menuContent.getByRole('button', { name: 'Open in' })
    const openInSubmenu = openInTrigger.parentElement!
    const openInTab = within(openInSubmenu).getByRole('button', { name: 'Open in new tab' })
    const openInWindow = within(openInSubmenu).getByRole('button', { name: 'Open in New Window' })
    expect(openInSubmenu.previousElementSibling).toHaveAttribute('data-testid', 'context-menu-separator')
    expect(openInTab.nextElementSibling).toBe(openInWindow)
    const animationFrameCallbacks: FrameRequestCallback[] = []
    const requestAnimationFrameSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      animationFrameCallbacks.push(callback)
      return animationFrameCallbacks.length
    })
    const flushMenuAction = () => {
      act(() => {
        for (const callback of animationFrameCallbacks.splice(0)) callback(0)
      })
    }

    try {
      fireEvent.click(openInTab)
      flushMenuAction()
      expect(tabsContextMocks.openTab).toHaveBeenCalledWith('/app/chat?topicId=topic-a', {
        forceNew: true,
        title: 'Alpha topic'
      })

      fireEvent.contextMenu(row)
      fireEvent.click(getMenuContent().getByRole('button', { name: 'Open in New Window' }))
      flushMenuAction()
      expect(ipcMocks.request).toHaveBeenCalledWith(
        'tab.detach',
        expect.objectContaining({ url: '/app/chat?topicId=topic-a', title: 'Alpha topic', type: 'route' })
      )
      expect(setActiveTopic).not.toHaveBeenCalled()
    } finally {
      requestAnimationFrameSpy.mockRestore()
    }
  })

  it('shows loading while exporting a right-clicked topic as an image without switching topics', async () => {
    const { getByText, setActiveTopic } = renderTopicList()
    fireEvent.contextMenu(getByText('Gamma topic'))
    const gammaMenu = getByText('Gamma topic').closest('[data-testid="context-menu"]')
    const menuContent = gammaMenu?.querySelector('[data-testid="context-menu-content"]')
    const animationFrameCallbacks: FrameRequestCallback[] = []
    const requestAnimationFrameSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      animationFrameCallbacks.push(callback)
      return animationFrameCallbacks.length
    })

    const exportImageItem = within(menuContent as HTMLElement).getByRole('button', { name: 'Export as Image' })
    expect(exportImageItem).not.toBeDisabled()

    fireEvent.click(exportImageItem)

    expect(setActiveTopic).not.toHaveBeenCalled()
    expect(toast.loading).not.toHaveBeenCalled()

    act(() => {
      for (const callback of animationFrameCallbacks.splice(0)) {
        callback(0)
      }
    })

    expect(toast.loading).toHaveBeenCalledWith(
      expect.objectContaining({
        key: expect.stringMatching(/^topic-image-export:/),
        promise: expect.any(Promise),
        title: 'Exporting image. Please stay on this page.'
      })
    )
    expect(setActiveTopic).not.toHaveBeenCalled()
    expect(EventEmitter.emit).not.toHaveBeenCalledWith(
      EVENT_NAMES.EXPORT_TOPIC_IMAGE,
      expect.objectContaining({ id: 'topic-c' })
    )

    const [request] = consumePendingTopicImageActions('topic-c', 'export')
    settleTopicImageActionRequest(request, Promise.resolve())
    await vi.waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith('Image saved successfully')
    })
    requestAnimationFrameSpy.mockRestore()
  })

  it('cancels pending topic image requests when the topic list unmounts before runtime consumption', async () => {
    const { unmount } = renderTopicList()
    const request = requestTopicImageAction(
      'export',
      createRendererTopic({ assistantId: 'assistant-2', id: 'topic-c', name: 'Gamma topic' })
    )
    expect(request).toEqual(expect.objectContaining({ topic: expect.objectContaining({ id: 'topic-c' }) }))
    request.promise.catch(() => undefined)

    unmount()

    expect(consumePendingTopicImageActions('topic-c')).toEqual([])
    await expect(request.promise).rejects.toThrow('Topic image export was cancelled')
  })

  it('shows an error toast when a queued topic image copy request fails', async () => {
    const { getByText, setActiveTopic } = renderTopicList()
    fireEvent.contextMenu(getByText('Gamma topic'))
    const gammaMenu = getByText('Gamma topic').closest('[data-testid="context-menu"]')
    const menuContent = gammaMenu?.querySelector('[data-testid="context-menu-content"]')
    const animationFrameCallbacks: FrameRequestCallback[] = []
    const requestAnimationFrameSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      animationFrameCallbacks.push(callback)
      return animationFrameCallbacks.length
    })

    fireEvent.click(within(menuContent as HTMLElement).getByRole('button', { name: 'Copy as Image' }))

    act(() => {
      for (const callback of animationFrameCallbacks.splice(0)) {
        callback(0)
      }
    })

    expect(setActiveTopic).not.toHaveBeenCalled()
    expect(toast.loading).not.toHaveBeenCalled()
    expect(EventEmitter.emit).not.toHaveBeenCalledWith(
      EVENT_NAMES.COPY_TOPIC_IMAGE,
      expect.objectContaining({ id: 'topic-c' })
    )

    const [request] = consumePendingTopicImageActions('topic-c', 'copy')
    request.promise.catch(() => undefined)
    settleTopicImageActionRequest(request, Promise.reject(new Error('copy failed')))

    await vi.waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('Copy failed')
    })
    requestAnimationFrameSpy.mockRestore()
  })

  it('keeps separate capture hosts for repeated image requests on the same topic', async () => {
    imageCaptureTargetsMock.targets = [
      {
        requestId: 1,
        target: createRendererTopic({ assistantId: 'assistant-2', id: 'topic-c', name: 'Gamma topic' })
      },
      {
        requestId: 2,
        target: createRendererTopic({ assistantId: 'assistant-2', id: 'topic-c', name: 'Gamma topic' })
      }
    ]

    renderTopicList()

    const hosts = screen.getAllByTestId('topic-image-capture-host')
    expect(hosts).toHaveLength(2)
    expect(hosts.map((host) => host.getAttribute('data-topic-id'))).toEqual(['topic-c', 'topic-c'])
  })

  it('autofocuses inline rename when double-clicking a topic title', () => {
    const { getByText } = renderTopicList()

    fireEvent.doubleClick(getByText('Alpha topic'))

    const input = screen.getByLabelText('Edit conversation name')
    expect(input).toHaveFocus()
    expect(topicDataMocks.updateTopic).not.toHaveBeenCalled()
  })

  it('reports a manual topic rename as saved only after persistence succeeds', async () => {
    const pendingUpdate = createDeferred<void>()
    topicDataMocks.updateTopic.mockReturnValueOnce(pendingUpdate.promise)
    const { getByText } = renderTopicList()

    fireEvent.doubleClick(getByText('Alpha topic'))
    const input = screen.getByLabelText('Edit conversation name')
    fireEvent.change(input, { target: { value: 'Renamed topic' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(await findByRowText('Renamed topic')).toBeInTheDocument()
    await vi.waitFor(() =>
      expect(topicDataMocks.updateTopic).toHaveBeenCalledWith('topic-a', {
        name: 'Renamed topic',
        isNameManuallyEdited: true
      })
    )
    expect(toast.success).not.toHaveBeenCalled()

    await act(async () => {
      pendingUpdate.resolve(undefined)
    })

    expect(toast.success).toHaveBeenCalledWith('Saved')
  })

  it('shows a context-menu rename optimistically and restores the persisted name when it fails', async () => {
    vi.useRealTimers()
    const user = userEvent.setup()
    const pendingUpdate = createDeferred<void>()
    topicDataMocks.updateTopic.mockReturnValueOnce(pendingUpdate.promise)
    const { getByText } = renderTopicList()

    fireEvent.contextMenu(getByText('Alpha topic'))
    const alphaMenu = getByText('Alpha topic').closest('[data-testid="context-menu"]')
    const menuContent = alphaMenu?.querySelector('[data-testid="context-menu-content"]')
    await act(async () => {
      await user.click(within(menuContent as HTMLElement).getByRole('button', { name: 'Edit conversation name' }))
    })

    const input = within(await screen.findByRole('dialog')).getByLabelText('Name')
    await vi.waitFor(() => expect(input).toHaveValue('Alpha topic'))
    await user.clear(input)
    expect(input).toHaveValue('')
    await user.type(input, 'Renamed topic')
    expect(input).toHaveValue('Renamed topic')
    await act(async () => {
      await user.keyboard('{Enter}')
    })

    expect(topicDataMocks.updateTopic).toHaveBeenCalledWith('topic-a', {
      name: 'Renamed topic',
      isNameManuallyEdited: true
    })

    expect(await findByRowText('Renamed topic')).toBeInTheDocument()
    expect(queryByRowText('Alpha topic')).not.toBeInTheDocument()

    await act(async () => {
      pendingUpdate.reject(new Error('rename failed'))
    })

    expect(await findByRowText('Alpha topic')).toBeInTheDocument()
    expect(toast.error).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'chat.topics.manage.rename.error',
        description: 'rename failed',
        cause: expect.objectContaining({ message: 'rename failed' }),
        data: expect.objectContaining({ source: 'chat', operation: 'topic.rename', recordId: 'topic-a' })
      })
    )
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('clears automatic topic renaming without a success reveal after a failed update', async () => {
    const pendingUpdate = createDeferred<void>()
    topicRenameMocks.getTopicMessages.mockResolvedValueOnce([{}, {}])
    topicDataMocks.updateTopic.mockReturnValueOnce(pendingUpdate.promise)
    const { getByText } = renderTopicList()

    fireEvent.contextMenu(getByText('Alpha topic'))
    const alphaMenu = getByText('Alpha topic').closest('[data-testid="context-menu"]')
    const menuContent = alphaMenu?.querySelector('[data-testid="context-menu-content"]')
    await act(async () => {
      fireEvent.click(within(menuContent as HTMLElement).getByRole('button', { name: 'Generate conversation name' }))
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
    })

    await vi.waitFor(() =>
      expect(topicDataMocks.updateTopic).toHaveBeenCalledWith('topic-a', {
        name: 'Auto title',
        isNameManuallyEdited: false
      })
    )
    expect(topicRenameMocks.startTopicRenaming).toHaveBeenCalledWith('topic-a')
    expect(topicRenameMocks.cancelTopicRenaming).not.toHaveBeenCalled()
    expect(topicRenameMocks.finishTopicRenaming).not.toHaveBeenCalled()

    await act(async () => {
      pendingUpdate.reject(new Error('Automatic rename failed'))
      await Promise.resolve()
    })

    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith('Automatic rename failed'))
    await vi.waitFor(() => expect(topicRenameMocks.cancelTopicRenaming).toHaveBeenCalledWith('topic-a'))
    expect(topicRenameMocks.finishTopicRenaming).not.toHaveBeenCalled()
  })

  // Observed in 2.2.10: the naming toast appended the provider's English message to its localized title.
  it('hands a provider naming failure to the localized error toast instead of appending its message', async () => {
    const failure = new IpcError(aiErrorCodes.AI_REQUEST_FAILED, 'Cherry Cloud model is unavailable', {
      name: 'ModelUnavailableError',
      message: 'Cherry Cloud model is unavailable',
      stack: null
    })
    vi.mocked(fetchMessagesSummary).mockResolvedValueOnce({ text: null, error: failure })
    topicRenameMocks.getTopicMessages.mockResolvedValueOnce([{}, {}])
    const { getByText } = renderTopicList()

    fireEvent.contextMenu(getByText('Alpha topic'))
    const alphaMenu = getByText('Alpha topic').closest('[data-testid="context-menu"]')
    const menuContent = alphaMenu?.querySelector('[data-testid="context-menu-content"]')
    await act(async () => {
      fireEvent.click(within(menuContent as HTMLElement).getByRole('button', { name: 'Generate conversation name' }))
    })

    await vi.waitFor(() =>
      expect(toast.errorFromException).toHaveBeenCalledExactlyOnceWith(failure, {
        title: 'message.error.fetchTopicName'
      })
    )
    expect(toast.error).not.toHaveBeenCalled()
    expect(topicDataMocks.updateTopic).not.toHaveBeenCalled()
  })

  it('deletes from the shared context menu without opening a confirmation', async () => {
    topicDataMocks.restoreTopic.mockRejectedValueOnce(DataApiErrorFactory.notFound('Topic', 'topic-a'))
    const getActiveTopic = vi.spyOn(dataApiService, 'get').mockResolvedValue({ id: 'topic-a' })
    const { getByText } = renderTopicList()

    fireEvent.contextMenu(getByText('Alpha topic'))
    const alphaMenu = getByText('Alpha topic').closest('[data-testid="context-menu"]')
    const menuContent = alphaMenu?.querySelector('[data-testid="context-menu-content"]')
    fireEvent.click(within(menuContent as HTMLElement).getByRole('button', { name: 'Archive' }))

    await vi.waitFor(() => expect(topicDataMocks.deleteTopic).toHaveBeenCalledWith('topic-a'))
    expect(confirmActionShow).not.toHaveBeenCalled()
    expect(recycleBinFeedbackMocks.showRecycleBinUndo).toHaveBeenCalledWith({
      itemName: 'Alpha topic',
      title: 'common.archived',
      onUndo: expect.any(Function)
    })

    await expect(recycleBinFeedbackMocks.showRecycleBinUndo.mock.calls.at(-1)?.[0].onUndo()).resolves.toBeUndefined()

    expect(topicDataMocks.restoreTopic).toHaveBeenCalledWith('topic-a')
    expect(getActiveTopic).toHaveBeenCalledWith('/topics/topic-a')
    expect(topicDataMocks.refreshTopics).toHaveBeenCalledOnce()
    getActiveTopic.mockRestore()
  })

  it('reports a stale topic without changing selection or offering Undo', async () => {
    topicDataMocks.deleteTopic.mockRejectedValueOnce(
      new IpcError(trashErrorCodes.TRASH_TARGET_NOT_FOUND, 'Topic already archived')
    )
    const { clearActiveTopic, getByText, setActiveTopic } = renderTopicList()

    fireEvent.contextMenu(getByText('Alpha topic'))
    const alphaMenu = getByText('Alpha topic').closest('[data-testid="context-menu"]')
    const menuContent = alphaMenu?.querySelector('[data-testid="context-menu-content"]')
    fireEvent.click(within(menuContent as HTMLElement).getByRole('button', { name: 'Archive' }))

    await vi.waitFor(() => expect(topicDataMocks.deleteTopic).toHaveBeenCalledWith('topic-a'))

    expect(setActiveTopic).not.toHaveBeenCalled()
    expect(clearActiveTopic).not.toHaveBeenCalled()
    expect(recycleBinFeedbackMocks.showRecycleBinUndo).not.toHaveBeenCalled()
    expect(toast.info).toHaveBeenCalledWith('Already in Recycle Bin')
  })

  it('reports a menu delete failure with the translated caption and the original cause', async () => {
    const failure = new Error('disk locked')
    topicDataMocks.deleteTopic.mockRejectedValueOnce(failure)
    const { clearActiveTopic, getByText, setActiveTopic } = renderTopicList()

    fireEvent.contextMenu(getByText('Alpha topic'))
    const alphaMenu = getByText('Alpha topic').closest('[data-testid="context-menu"]')
    const menuContent = alphaMenu?.querySelector('[data-testid="context-menu-content"]')
    fireEvent.click(within(menuContent as HTMLElement).getByRole('button', { name: 'Archive' }))

    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'chat.topics.manage.delete.error',
          cause: failure,
          data: expect.objectContaining({
            localizedErrorMessage: 'chat.topics.manage.delete.error',
            errorContext: expect.objectContaining({
              message: 'disk locked',
              source: 'chat',
              operation: 'topic.delete',
              recordId: 'topic-a'
            })
          })
        })
      )
    )
    expect(toast.error).not.toHaveBeenCalledWith('disk locked')
    expect(setActiveTopic).not.toHaveBeenCalled()
    expect(clearActiveTopic).not.toHaveBeenCalled()
    expect(recycleBinFeedbackMocks.showRecycleBinUndo).not.toHaveBeenCalled()
  })

  it('does not offer one-click archiving in the topic row', () => {
    const { getByText } = renderTopicList()

    const topicRow = getByText('Gamma topic').closest('[role="option"]')
    expect(within(topicRow as HTMLElement).queryByRole('button', { name: 'Archive' })).not.toBeInTheDocument()
  })

  it('selects the same assistant neighbouring topic after deleting the active topic in the right panel', async () => {
    mockUseInfiniteQuery.mockReturnValue({
      pages: [
        {
          items: [
            createApiTopic({
              id: 'topic-a1-first',
              name: 'A1 First',
              assistantId: 'assistant-1',
              orderKey: 'a',
              createdAt: '2026-01-03T01:00:00.000Z',
              updatedAt: '2026-01-03T01:00:00.000Z'
            }),
            createApiTopic({
              id: 'topic-a1-second',
              name: 'A1 Second',
              assistantId: 'assistant-1',
              orderKey: 'b',
              createdAt: '2026-01-02T01:00:00.000Z',
              updatedAt: '2026-01-02T01:00:00.000Z'
            }),
            createApiTopic({
              id: 'topic-a2-first',
              name: 'A2 First',
              assistantId: 'assistant-2',
              orderKey: 'c',
              createdAt: '2026-01-01T01:00:00.000Z',
              updatedAt: '2026-01-01T01:00:00.000Z'
            })
          ]
        }
      ],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate: vi.fn()
    })

    const { setActiveTopic } = renderTopicList({
      assistantIdFilter: 'assistant-1',
      presentation: 'right-panel',
      activeTopic: createRendererTopic({ id: 'topic-a1-second', assistantId: 'assistant-1', name: 'A1 Second' })
    })

    const topicRow = getByRowText('A1 Second').closest('[role="option"]')
    deleteTopicRow(topicRow as HTMLElement)

    await vi.waitFor(() => expect(topicDataMocks.deleteTopic).toHaveBeenCalledWith('topic-a1-second'))
    await vi.waitFor(() =>
      expect(setActiveTopic).toHaveBeenCalledWith(expect.objectContaining({ id: 'topic-a1-first' }))
    )
    expect(setActiveTopic).not.toHaveBeenCalledWith(expect.objectContaining({ id: 'topic-a2-first' }))
  })

  it('selects the same-assistant neighbour, not a global one, after deleting the active topic in the modern sidebar', async () => {
    mockUseInfiniteQuery.mockReturnValue({
      pages: [
        {
          items: [
            createApiTopic({
              id: 'topic-a1-first',
              name: 'A1 First',
              assistantId: 'assistant-1',
              orderKey: 'a',
              createdAt: '2026-01-03T01:00:00.000Z',
              updatedAt: '2026-01-03T01:00:00.000Z'
            }),
            createApiTopic({
              id: 'topic-a1-second',
              name: 'A1 Second',
              assistantId: 'assistant-1',
              orderKey: 'b',
              createdAt: '2026-01-02T01:00:00.000Z',
              updatedAt: '2026-01-02T01:00:00.000Z'
            }),
            createApiTopic({
              id: 'topic-a2-first',
              name: 'A2 First',
              assistantId: 'assistant-2',
              orderKey: 'c',
              createdAt: '2026-01-01T01:00:00.000Z',
              updatedAt: '2026-01-01T01:00:00.000Z'
            })
          ]
        }
      ],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate: vi.fn()
    })

    const { setActiveTopic } = renderTopicList({
      activeTopic: createRendererTopic({ id: 'topic-a1-second', assistantId: 'assistant-1', name: 'A1 Second' })
    })

    const topicRow = getByRowText('A1 Second').closest('[role="option"]')
    deleteTopicRow(topicRow as HTMLElement)

    await vi.waitFor(() => expect(topicDataMocks.deleteTopic).toHaveBeenCalledWith('topic-a1-second'))
    await vi.waitFor(() =>
      expect(setActiveTopic).toHaveBeenCalledWith(expect.objectContaining({ id: 'topic-a1-first' }))
    )
    expect(setActiveTopic).not.toHaveBeenCalledWith(expect.objectContaining({ id: 'topic-a2-first' }))
  })

  it('uses the pre-delete topic snapshot when refresh completes before deletion resolves', async () => {
    const topics = [
      createApiTopic({
        id: 'topic-a1-first',
        name: 'A1 First',
        assistantId: 'assistant-1',
        orderKey: 'a'
      }),
      createApiTopic({
        id: 'topic-a1-second',
        name: 'A1 Second',
        assistantId: 'assistant-1',
        orderKey: 'b'
      })
    ]
    const assistantTopicsSource = createAssistantTopicsSource(topics)
    let resolveDelete: (() => void) | undefined
    topicDataMocks.deleteTopic.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveDelete = resolve
        })
    )
    const { onNewTopic, rerenderTopicList, setActiveTopic } = renderTopicList({
      activeTopic: createRendererTopic({ id: 'topic-a1-second', assistantId: 'assistant-1', name: 'A1 Second' }),
      assistantTopicsSource
    })

    const topicRow = getByRowText('A1 Second').closest('[role="option"]')
    deleteTopicRow(topicRow as HTMLElement)
    await vi.waitFor(() => expect(topicDataMocks.deleteTopic).toHaveBeenCalledWith('topic-a1-second'))

    const refreshedTopics = topics.filter((topic) => topic.id !== 'topic-a1-second')
    Object.assign(assistantTopicsSource, {
      pages: [{ items: refreshedTopics }],
      topics: refreshedTopics
    })
    rerenderTopicList()
    await act(async () => {
      resolveDelete?.()
    })

    await vi.waitFor(() =>
      expect(setActiveTopic).toHaveBeenCalledWith(expect.objectContaining({ id: 'topic-a1-first' }))
    )
    expect(onNewTopic).not.toHaveBeenCalled()
  })

  it('reselects the pre-delete neighbour when the active topic collapses while deletion is in flight', async () => {
    // #19583: the deleted topic's broadcast-triggered by-id refetch 404s while DELETE is
    // still resolving, activeTopic collapses to undefined and the ref mirror becomes ''.
    // The post-delete guard must judge with the selection captured at delete start, not
    // with the mid-race mirror value, otherwise the selection strands on the deleted id
    // and the 404 recovery chain redirects to another assistant.
    const topics = [
      createApiTopic({
        id: 'topic-a1-first',
        name: 'A1 First',
        assistantId: 'assistant-1',
        orderKey: 'a'
      }),
      createApiTopic({
        id: 'topic-a1-second',
        name: 'A1 Second',
        assistantId: 'assistant-1',
        orderKey: 'b'
      })
    ]
    const assistantTopicsSource = createAssistantTopicsSource(topics)
    let resolveDelete: (() => void) | undefined
    topicDataMocks.deleteTopic.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveDelete = resolve
        })
    )
    const { rerenderTopicList, setActiveTopic } = renderTopicList({
      activeTopic: createRendererTopic({ id: 'topic-a1-second', assistantId: 'assistant-1', name: 'A1 Second' }),
      assistantTopicsSource
    })

    const topicRow = getByRowText('A1 Second').closest('[role="option"]')
    deleteTopicRow(topicRow as HTMLElement)
    await vi.waitFor(() => expect(topicDataMocks.deleteTopic).toHaveBeenCalledWith('topic-a1-second'))

    // Simulate the broadcast-race: by-id refetch 404s → activeTopic collapses mid-delete.
    rerenderTopicList(undefined, undefined, { collapseActiveTopic: true })
    await act(async () => {
      resolveDelete?.()
    })

    await vi.waitFor(() =>
      expect(setActiveTopic).toHaveBeenCalledWith(expect.objectContaining({ id: 'topic-a1-first' }))
    )
  })

  it('keeps the empty selection a no-op when deleting an inactive topic', async () => {
    // No selection at all (e.g. a cross-window deletion collapsed the active topic):
    // deleting a background topic must not navigate anywhere.
    const topics = [
      createApiTopic({
        id: 'topic-a1-first',
        name: 'A1 First',
        assistantId: 'assistant-1',
        orderKey: 'a'
      }),
      createApiTopic({
        id: 'topic-a1-second',
        name: 'A1 Second',
        assistantId: 'assistant-1',
        orderKey: 'b'
      })
    ]
    const { clearActiveTopic, setActiveTopic } = renderTopicList({
      assistantTopicsSource: createAssistantTopicsSource(topics),
      initiallyCollapsed: true
    })

    const topicRow = getByRowText('A1 First').closest('[role="option"]')
    deleteTopicRow(topicRow as HTMLElement)

    await vi.waitFor(() => expect(topicDataMocks.deleteTopic).toHaveBeenCalledWith('topic-a1-first'))
    await act(async () => {
      await Promise.resolve()
    })

    expect(setActiveTopic).not.toHaveBeenCalled()
    expect(clearActiveTopic).not.toHaveBeenCalled()
  })

  it('switches to the latest topic from another assistant after deleting an assistant last topic', async () => {
    mockUseInfiniteQuery.mockReturnValue({
      pages: [
        {
          items: [
            createApiTopic({
              id: 'topic-a1',
              name: 'A1 Only',
              assistantId: 'assistant-1',
              orderKey: 'a',
              createdAt: '2026-01-02T01:00:00.000Z',
              updatedAt: '2026-01-02T01:00:00.000Z'
            }),
            createApiTopic({
              id: 'topic-b-old',
              name: 'B Old',
              assistantId: 'assistant-2',
              orderKey: 'b',
              createdAt: '2026-01-01T01:00:00.000Z',
              updatedAt: '2026-01-01T01:00:00.000Z'
            }),
            createApiTopic({
              id: 'topic-b-latest',
              name: 'B Latest',
              assistantId: 'assistant-2',
              orderKey: 'c',
              createdAt: '2026-01-04T01:00:00.000Z',
              updatedAt: '2026-01-04T01:00:00.000Z'
            })
          ]
        }
      ],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate: vi.fn()
    })

    const { onNewTopic, setActiveTopic } = renderTopicList({
      activeTopic: createRendererTopic({ id: 'topic-a1', assistantId: 'assistant-1', name: 'A1 Only' })
    })

    const topicRow = getByRowText('A1 Only').closest('[role="option"]')
    deleteTopicRow(topicRow as HTMLElement)

    await vi.waitFor(() => expect(topicDataMocks.deleteTopic).toHaveBeenCalledWith('topic-a1'))
    await vi.waitFor(() =>
      expect(setActiveTopic).toHaveBeenCalledWith(expect.objectContaining({ id: 'topic-b-latest' }))
    )
    expect(onNewTopic).not.toHaveBeenCalled()
  })

  it('reselects a live replacement when the selection switches into the assistant delete set mid-delete', async () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    mockUseInfiniteQuery.mockReturnValue({
      pages: [
        {
          items: [
            createApiTopic({
              id: 'topic-a1-first',
              name: 'A1 First',
              assistantId: 'assistant-1',
              orderKey: 'a',
              createdAt: '2026-01-02T01:00:00.000Z',
              updatedAt: '2026-01-02T01:00:00.000Z'
            }),
            createApiTopic({
              id: 'topic-a1-second',
              name: 'A1 Second',
              assistantId: 'assistant-1',
              orderKey: 'b',
              createdAt: '2026-01-03T01:00:00.000Z',
              updatedAt: '2026-01-03T01:00:00.000Z'
            }),
            createApiTopic({
              id: 'topic-b-live',
              name: 'B Live',
              assistantId: 'assistant-2',
              orderKey: 'c',
              createdAt: '2026-01-04T01:00:00.000Z',
              updatedAt: '2026-01-04T01:00:00.000Z'
            })
          ]
        }
      ],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate: vi.fn()
    })
    let resolveDelete!: (value: { deletedIds: string[]; deletedCount: number }) => void
    topicDataMocks.deleteTopicsByAssistantId.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDelete = resolve
        })
    )

    const { rerenderTopicList, setActiveTopic } = renderTopicList({
      activeTopic: createRendererTopic({ id: 'topic-a1-second', assistantId: 'assistant-1', name: 'A1 Second' })
    })

    const assistantHeader = screen.getByRole('button', { name: 'Alpha Assistant' }).closest('div')
    await userEvent.setup().click(within(assistantHeader as HTMLElement).getByRole('button', { name: 'More' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete all assistant conversations' }))
    await vi.waitFor(() => expect(topicDataMocks.deleteTopicsByAssistantId).toHaveBeenCalledWith('assistant-1'))

    // Mid-delete switch to another topic of the same (deleted) set — it dies with the batch.
    rerenderTopicList(
      undefined,
      createRendererTopic({ id: 'topic-a1-first', assistantId: 'assistant-1', name: 'A1 First' })
    )
    await act(async () => {
      resolveDelete({ deletedIds: ['topic-a1-first', 'topic-a1-second'], deletedCount: 2 })
    })

    await vi.waitFor(() => expect(setActiveTopic).toHaveBeenCalledWith(expect.objectContaining({ id: 'topic-b-live' })))
  })

  it('switches to another assistant latest topic after deleting the active assistant last topic in the right panel', async () => {
    mockUseInfiniteQuery.mockReturnValue({
      pages: [
        {
          items: [
            createApiTopic({
              id: 'topic-a1-only',
              name: 'A1 Only',
              assistantId: 'assistant-1',
              orderKey: 'a',
              createdAt: '2026-01-03T01:00:00.000Z',
              updatedAt: '2026-01-03T01:00:00.000Z'
            }),
            createApiTopic({
              id: 'topic-a2-first',
              name: 'A2 First',
              assistantId: 'assistant-2',
              orderKey: 'b',
              createdAt: '2026-01-02T01:00:00.000Z',
              updatedAt: '2026-01-02T01:00:00.000Z'
            })
          ]
        }
      ],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate: vi.fn()
    })

    const { onNewTopic, setActiveTopic } = renderTopicList({
      assistantIdFilter: 'assistant-1',
      presentation: 'right-panel',
      activeTopic: createRendererTopic({ id: 'topic-a1-only', assistantId: 'assistant-1', name: 'A1 Only' })
    })

    const topicRow = getByRowText('A1 Only').closest('[role="option"]')
    deleteTopicRow(topicRow as HTMLElement)

    await vi.waitFor(() => expect(topicDataMocks.deleteTopic).toHaveBeenCalledWith('topic-a1-only'))
    await vi.waitFor(() =>
      expect(setActiveTopic).toHaveBeenCalledWith(expect.objectContaining({ id: 'topic-a2-first' }))
    )
    expect(onNewTopic).not.toHaveBeenCalled()
  })

  it.each(['time', 'assistant'] as const)('rerenders only the changed topic row in %s mode', (mode) => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({ 'topic.tab.display_mode': mode })
    const exportMenuOptions = { docx: true, image: true, markdown: true }
    MockUsePreference.useMultiplePreferences.mockImplementation(() => [exportMenuOptions, vi.fn()] as never)
    cacheHookMocks.values.set('topic.renaming', [])
    cacheHookMocks.values.set('topic.newly_renamed', [])
    const query = {
      data: [],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      refetch: vi.fn(),
      mutate: vi.fn()
    }
    const assistantsQuery = { ...query, data: { items: [createAssistant()], total: 1 } }
    const emptyQuery = { ...query, data: undefined }
    mockUseQuery.mockImplementation((path) => {
      if (path === '/assistants') return assistantsQuery
      return path === '/pins' ? query : emptyQuery
    })
    const items = createTopicPageItems(3)
    const assistantTopicsSource = createAssistantTopicsSource(items)
    const { rerenderTopicList } = renderTopicList({
      activeTopic: createRendererTopic({ id: 'topic-1', name: 'Topic 1' }),
      assistantTopicsSource,
      panePosition: 'left'
    })
    const initialRenderCounts = new Map(topicRowRenderMocks.counts)

    Object.assign(
      assistantTopicsSource,
      createAssistantTopicsSource(
        items.map((item) => (item.id === 'topic-2' ? { ...item, name: 'Renamed topic' } : { ...item }))
      )
    )
    rerenderTopicList()

    expect(topicRowRenderMocks.counts.get('topic-2')).toBeGreaterThan(initialRenderCounts.get('topic-2') ?? 0)
    expect(topicRowRenderMocks.counts.get('topic-1')).toBe(initialRenderCounts.get('topic-1'))
    expect(topicRowRenderMocks.counts.get('topic-3')).toBe(initialRenderCounts.get('topic-3'))
  })

  it('keeps inactive topic stream indicator visible and opens fulfilled topics', () => {
    setTopicStreamCacheStatus('topic-c', 'pending')
    let view = renderTopicList()
    let setActiveTopic = view.setActiveTopic

    let topicRow = getTopicRow('Gamma topic')
    let indicatorRoot = topicRow.querySelector('[data-testid="topic-stream-indicator"]')
    expect(indicatorRoot).toHaveAccessibleName('Running')
    const runningDeleteButton = getTopicArchiveAction(topicRow)
    expect(runningDeleteButton).toBeDisabled()
    fireEvent.click(runningDeleteButton)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(topicDataMocks.deleteTopic).not.toHaveBeenCalled()
    expect(topicRow.querySelector('[data-deleting="true"]')).not.toBeInTheDocument()
    expect(topicStreamStatusMocks.markSeen).not.toHaveBeenCalled()

    setTopicStreamCacheStatus('topic-c', 'done')
    view.unmount()
    view = renderTopicList()
    setActiveTopic = view.setActiveTopic

    topicRow = getTopicRow('Gamma topic')
    indicatorRoot = topicRow.querySelector('[data-testid="topic-stream-indicator"]')
    expect(indicatorRoot).toHaveAccessibleName('Done')
    expect(getTopicArchiveAction(topicRow)).toBeEnabled()
    expect(topicRow.querySelector('[data-deleting="true"]')).not.toBeInTheDocument()

    fireEvent.click(topicRow)
    expect(setActiveTopic).toHaveBeenCalledWith(expect.objectContaining({ id: 'topic-c' }))
    expect(topicStreamStatusMocks.markSeen).not.toHaveBeenCalled()

    clearTopicStreamCache('topic-c')
    view.unmount()
    view = renderTopicList()

    topicRow = getTopicRow('Gamma topic')
  })

  it('keeps stream status and pin actions inside the shared trailing slot', () => {
    setTopicStreamCacheStatus('topic-c', 'pending')
    let view = renderTopicList()

    let row = getTopicRow('Gamma topic')
    let slot = row.querySelector('[data-resource-list-trailing-slot="true"]')
    expect(slot).toBeInTheDocument()
    expect(
      slot?.querySelector('[data-resource-list-trailing-slot-layer="base"] [data-testid="topic-stream-indicator"]')
    ).toBeInTheDocument()
    expect(
      slot?.querySelector('[data-resource-list-trailing-slot-layer="actions"] [aria-label="Pin Conversation"]')
    ).toBeInTheDocument()
    // Hover and focus actions replace the base layer without changing the slot width.
    expect(slot?.querySelector('[data-resource-list-trailing-slot-layer="base"]')).toHaveClass('group-hover:opacity-0')
    expect(slot?.querySelector('[data-resource-list-trailing-slot-layer="actions"]')).toHaveClass(
      'group-hover:opacity-100'
    )

    view.unmount()
    clearTopicStreamCache('topic-c')
    view = renderTopicList()
    act(() => setTopicDraft('topic-c', 'Draft'))

    row = getTopicRow('Gamma topic')
    slot = row.querySelector('[data-resource-list-trailing-slot="true"]')
    expect(slot?.querySelector('[data-testid="topic-draft-prefix"]')).not.toBeInTheDocument()
    expect(row.querySelector('[data-testid="topic-draft-prefix"]')).toBeInTheDocument()
    act(() => setTopicDraft('topic-c', ''))
    view.unmount()
  })

  it('keeps the approval badge outside the shared trailing slot', () => {
    setTopicStreamCacheStatus('topic-c', 'awaiting-approval')
    const view = renderTopicList()

    const row = getTopicRow('Gamma topic')
    const badge = row.querySelector('[data-testid="topic-awaiting-approval-badge"]')
    expect(badge).toBeInTheDocument()
    expect(badge?.closest('[data-resource-list-trailing-slot="true"]')).toBeNull()

    view.unmount()
    clearTopicStreamCache('topic-c')
  })

  it('lays out a pinned topic action rail beside its slot base content', () => {
    const view = renderTopicList()
    const pinnedRow = getByRowText('Beta pinned').closest('[data-testid="topic-list-row"]')
    const slot = pinnedRow?.querySelector('[data-resource-list-trailing-slot="true"]')
    expect(slot).toHaveClass('gap-1')
    const actions = slot?.querySelector('[data-resource-list-trailing-slot-layer="actions"]')
    expect(actions).toHaveAttribute('data-pinned', 'true')
    expect(actions).toHaveClass('static')
    view.unmount()
  })

  it('shows and clears the draft prefix before the title as draft content changes', () => {
    renderTopicList()

    let topicRow = getTopicRow('Gamma topic')
    expect(within(topicRow).queryByTestId('topic-draft-prefix')).not.toBeInTheDocument()

    act(() => setTopicDraft('topic-c', 'First draft'))

    topicRow = getTopicRow('Gamma topic')
    let prefix = within(topicRow).getByTestId('topic-draft-prefix')
    expect(prefix).toHaveTextContent('Draft:')
    expect(prefix.textContent).toBe('Draft: ')
    expect(prefix).toHaveClass('text-warning-subtle-foreground')
    expect(prefix.parentElement).toHaveTextContent('Draft: Gamma topic')
    expect(prefix.nextSibling?.textContent).toBe('Gamma topic')

    act(() => setTopicDraft('topic-c', 'Updated draft'))

    prefix = within(getTopicRow('Gamma topic')).getByTestId('topic-draft-prefix')
    expect(prefix).toHaveTextContent('Draft:')

    act(() => setTopicDraft('topic-c', ''))

    expect(within(getTopicRow('Gamma topic')).queryByTestId('topic-draft-prefix')).not.toBeInTheDocument()
  })

  it('shows the draft prefix on the active topic alongside a stream status', () => {
    const activeTopic = createRendererTopic({ id: 'topic-a', assistantId: 'assistant-1', name: 'Alpha topic' })

    setTopicStreamCacheStatus('topic-a', 'pending')
    act(() => setTopicDraft('topic-a', 'Draft'))
    const view = renderTopicList({ activeTopic })

    const topicRow = getTopicRow('Alpha topic')
    expect(within(topicRow).getByTestId('topic-draft-prefix').textContent).toBe('Draft: ')
    expect(topicRow.querySelector('[data-testid="topic-stream-indicator"]')).toBeInTheDocument()

    view.unmount()
  })

  it('keeps running and error indicators on the active topic but suppresses its completion dot', () => {
    const activeTopic = createRendererTopic({ id: 'topic-a', assistantId: 'assistant-1', name: 'Alpha topic' })

    setTopicStreamCacheStatus('topic-a', 'pending')
    let view = renderTopicList({ activeTopic })

    let topicRow = getTopicRow('Alpha topic')
    expect(topicRow.querySelector('[data-testid="topic-stream-indicator"]')).toHaveAccessibleName('Running')

    act(() => setTopicStreamCacheStatus('topic-a', 'error'))
    view.unmount()
    view = renderTopicList({ activeTopic })

    topicRow = getTopicRow('Alpha topic')
    const errorIndicator = topicRow.querySelector('[data-testid="topic-stream-indicator"]')
    expect(errorIndicator).toHaveAccessibleName('Error')

    act(() => setTopicStreamCacheStatus('topic-a', 'done'))
    view.unmount()
    renderTopicList({ activeTopic })

    topicRow = getTopicRow('Alpha topic')
  })

  it('announces an errored topic stream and hides aborted streams', () => {
    setTopicStreamCacheStatus('topic-c', 'error')
    let view = renderTopicList()

    let topicRow = getTopicRow('Gamma topic')
    const indicator = topicRow.querySelector('[data-testid="topic-stream-indicator"]')
    expect(indicator).toHaveAccessibleName('Error')

    setTopicStreamCacheStatus('topic-c', 'aborted')
    view.unmount()
    view = renderTopicList()

    topicRow = getTopicRow('Gamma topic')
  })

  it('marks only completed active topic streams as seen', () => {
    topicStreamStatusMocks.statuses.set('topic-a', { isPending: true })
    const { rerenderTopicList } = renderTopicList()

    expect(topicStreamStatusMocks.markSeen).not.toHaveBeenCalled()

    topicStreamStatusMocks.statuses.set('topic-a', { isFulfilled: true })
    rerenderTopicList()

    expect(topicStreamStatusMocks.markSeen).toHaveBeenCalledTimes(1)
    expect(topicStreamStatusMocks.markSeen).toHaveBeenCalledWith('topic-a')
  })

  it('shows every topic in the right panel without clicking Show more', () => {
    renderTopicList({
      assistantIdFilter: 'assistant-1',
      assistantTopicsSource: createAssistantTopicsSource(withEarlierTopic(createTopicPageItems(56))),
      presentation: 'right-panel'
    })

    for (let index = 1; index <= 56; index++) {
      expect(getByRowText(`Topic ${index}`)).toBeInTheDocument()
    }
    expect(getByRowText('Earlier topic')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Show more conversations' })).not.toBeInTheDocument()
  })

  it.each(['time', 'assistant'])(
    'expands all topics in %s groups with one click and collapses back',
    async (displayMode) => {
      const user = userEvent.setup()
      MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, displayMode)
      mockUseQuery.mockImplementation((path) => {
        if (path === '/pins') {
          return {
            data: [],
            isLoading: false,
            isRefreshing: false,
            error: undefined,
            refetch: vi.fn().mockResolvedValue(undefined),
            mutate: vi.fn().mockResolvedValue(undefined)
          }
        }
        return {
          data: undefined,
          isLoading: false,
          isRefreshing: false,
          error: undefined,
          refetch: vi.fn().mockResolvedValue(undefined),
          mutate: vi.fn().mockResolvedValue(undefined)
        }
      })
      mockUseInfiniteQuery.mockReturnValue({
        pages: [{ items: withEarlierTopic(createTopicPageItems(56)) }],
        isLoading: false,
        isRefreshing: false,
        error: undefined,
        hasNext: false,
        loadNext: vi.fn(),
        refresh: vi.fn(),
        reset: vi.fn(),
        mutate: vi.fn()
      })

      renderTopicList()

      expect(getByRowText(displayMode === 'time' ? 'Topic 50' : 'Topic 5')).toBeInTheDocument()
      expect(queryByRowText(displayMode === 'time' ? 'Topic 51' : 'Topic 6')).not.toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: 'Show more conversations' }))

      expect(getByRowText('Topic 56')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Show more conversations' })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Collapse conversations' })).toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: 'Collapse conversations' }))

      expect(getByRowText(displayMode === 'time' ? 'Topic 50' : 'Topic 5')).toBeInTheDocument()
      expect(queryByRowText(displayMode === 'time' ? 'Topic 51' : 'Topic 6')).not.toBeInTheDocument()
    }
  )

  it('keeps the expanded topic window after selecting a topic revealed by show more', () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'time')
    mockUseQuery.mockImplementation((path) => {
      if (path === '/pins') {
        return {
          data: [],
          isLoading: false,
          isRefreshing: false,
          error: undefined,
          refetch: vi.fn().mockResolvedValue(undefined),
          mutate: vi.fn().mockResolvedValue(undefined)
        }
      }
      return {
        data: [],
        isLoading: false,
        isRefreshing: false,
        error: undefined,
        refetch: vi.fn().mockResolvedValue(undefined),
        mutate: vi.fn().mockResolvedValue(undefined)
      }
    })
    mockUseInfiniteQuery.mockReturnValue({
      pages: [{ items: createTopicPageItems(51) }],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate: vi.fn()
    })

    const { rerenderTopicList, setActiveTopic } = renderTopicList()

    fireEvent.click(screen.getByRole('button', { name: 'Show more conversations' }))
    fireEvent.click(getTopicRow('Topic 51'))

    expect(setActiveTopic).toHaveBeenCalledWith(expect.objectContaining({ id: 'topic-51' }))

    rerenderTopicList(undefined, createRendererTopic({ id: 'topic-51', name: 'Topic 51' }))

    expect(getByRowText('Topic 51')).toBeInTheDocument()
  })

  it('shows assistant group bulk actions in the topic options menu', async () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    mockUseInfiniteQuery.mockReturnValue({
      pages: [
        {
          items: [
            ...Array.from({ length: 6 }, (_, index) =>
              createApiTopic({
                id: `assistant-1-topic-${index + 1}`,
                name: `Alpha topic ${index + 1}`,
                assistantId: 'assistant-1',
                orderKey: String(index + 1).padStart(3, '0')
              })
            ),
            ...Array.from({ length: 6 }, (_, index) =>
              createApiTopic({
                id: `assistant-2-topic-${index + 1}`,
                name: `Beta topic ${index + 1}`,
                assistantId: 'assistant-2',
                orderKey: String(index + 1).padStart(3, '0')
              })
            )
          ]
        }
      ],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate: vi.fn()
    })

    renderTopicList({
      activeTopic: createRendererTopic({
        id: 'assistant-1-topic-1',
        assistantId: 'assistant-1',
        name: 'Alpha topic 1'
      })
    })

    expect(getByRowText('Alpha topic 1')).toBeInTheDocument()
    expect(getByRowText('Beta topic 1')).toBeInTheDocument()

    await userEvent.setup().click(screen.getByRole('button', { name: 'List options' }))
    const displayModeMenu = screen.getByRole('menu')

    fireEvent.click(within(displayModeMenu).getByRole('menuitem', { name: 'Collapse all' }))

    expect(getTopicGroupExpansionCache().assistant).toEqual([
      'topic:assistant:assistant-1',
      'topic:assistant:assistant-2'
    ])
  })

  it('collapses assistant groups across multiple group sections when any group is expanded', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'assistant.tab.sort_type': 'tags',
      'topic.tab.display_mode': 'assistant'
    })
    setTopicGroupExpansionCache({
      ...createExpandedTopicGroupExpansionFixture(),
      assistant: ['topic:assistant:assistant-1']
    })

    renderTopicList()

    expect(groupChevron(screen.getByRole('button', { name: 'Alpha Assistant' }))).toHaveAttribute(
      'aria-expanded',
      'false'
    )
    expect(groupChevron(screen.getByRole('button', { name: 'Beta Assistant' }))).toHaveAttribute(
      'aria-expanded',
      'true'
    )
    await userEvent.setup().click(screen.getByRole('button', { name: 'List options' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Collapse all' }))

    expect(getTopicGroupExpansionCache().assistant).toEqual([
      'topic:assistant:assistant-1',
      'topic:assistant:assistant-2'
    ])
  })

  it('selects the first topic from an assistant group while pinned topics stay in Pinned', () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    setTopicGroupExpansionCache({
      ...createExpandedTopicGroupExpansionFixture(),
      assistant: ['topic:assistant:assistant-1']
    })
    const { setActiveTopic } = renderTopicList({
      activeTopic: createRendererTopic({
        id: 'topic-b',
        assistantId: 'assistant-1',
        name: 'Beta pinned',
        pinned: true
      }),
      historyRecordsActive: true
    })

    fireEvent.click(screen.getByRole('button', { name: 'Alpha Assistant' }))

    expect(setActiveTopic).toHaveBeenCalledWith(expect.objectContaining({ id: 'topic-a' }))
  })

  it('keeps the pinned group first and lets each group collapse independently', () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'time')
    setTopicGroupExpansionCache(createExpandedTopicGroupExpansionFixture())
    const { rerenderTopicList } = renderTopicList()

    fireEvent.click(screen.getByRole('button', { name: 'Pinned' }))
    rerenderTopicList()

    expect(screen.getByRole('button', { name: 'Pinned' })).toHaveAttribute('aria-expanded', 'false')
    expect(queryByRowText('Beta pinned')).not.toBeInTheDocument()
    expect(getByRowText('Alpha topic')).toBeInTheDocument()
  })

  it('restores and persists collapsed topic groups from cache', () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'time')
    setTopicGroupExpansionCache({
      ...createExpandedTopicGroupExpansionFixture(),
      // Collapse everything except "today".
      time: ALL_TOPIC_TIME_GROUP_IDS.filter((id) => id !== 'topic:time:today')
    })

    const { rerenderTopicList } = renderTopicList()

    expect(screen.getByRole('button', { name: 'Today' })).toHaveAttribute('aria-expanded', 'true')
    expect(getByRowText('Alpha topic')).toBeInTheDocument()
    expect(queryByRowText('Beta pinned')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Today' }))
    expect(getTopicGroupExpansionCache().time).toContain('topic:time:today')
    rerenderTopicList()
    expect(screen.getByRole('button', { name: 'Today' })).toHaveAttribute('aria-expanded', 'false')

    fireEvent.click(screen.getByRole('button', { name: 'Pinned' }))
    expect(getTopicGroupExpansionCache().time).not.toContain('topic:pinned')
    rerenderTopicList()
    expect(screen.getByRole('button', { name: 'Pinned' })).toHaveAttribute('aria-expanded', 'true')
  })

  it('renders the topic header display mode and history actions in the shared menu', async () => {
    const { onOpenHistoryRecords } = renderTopicList()

    await userEvent.setup().click(screen.getByRole('button', { name: 'List options' }))

    const user = userEvent.setup()
    await user.click(screen.getByRole('menuitem', { name: /^Group by/ }))
    await user.keyboard('{ArrowRight}{Enter}')
    await vi.waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('topic.tab.display_mode' as never)).toBe('time')
    })

    await userEvent.setup().click(screen.getByRole('button', { name: 'List options' }))
    const reopenedDisplayModeMenu = screen.getByRole('menu')

    fireEvent.click(within(reopenedDisplayModeMenu).getByRole('menuitem', { name: 'History' }))
    expect(onOpenHistoryRecords).toHaveBeenCalledTimes(1)
  })

  it('only expands the active assistant topic group when switching to assistant display mode from the menu', async () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'time')
    setTopicGroupExpansionCache({
      time: ['topic:time:yesterday'],
      assistant: ['topic:assistant:assistant-1']
    })
    mockUseInfiniteQuery.mockReturnValue({
      pages: [
        {
          items: [
            createApiTopic({ id: 'topic-a', name: 'Alpha topic', assistantId: 'assistant-1', orderKey: 'a' }),
            createApiTopic({ id: 'topic-beta', name: 'Beta topic', assistantId: 'assistant-2', orderKey: 'b' }),
            createApiTopic({ id: 'topic-default', name: 'Default topic', assistantId: undefined, orderKey: 'c' })
          ]
        }
      ],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate: vi.fn()
    })

    renderTopicList()

    await userEvent.setup().click(screen.getByRole('button', { name: 'List options' }))
    const displayModeMenu = screen.getByRole('menu')
    expect(displayModeMenu).not.toBeNull()

    const user = userEvent.setup()
    await user.click(screen.getByRole('menuitem', { name: /^Group by/ }))
    await user.keyboard('{ArrowRight}{ArrowDown}{Enter}')

    await vi.waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('topic.tab.display_mode' as never)).toBe('assistant')
      expect(getTopicGroupExpansionCache().assistant).toHaveLength(2)
      expect(getTopicGroupExpansionCache().assistant).toEqual(
        expect.arrayContaining(['topic:assistant:unknown', 'topic:assistant:assistant-2'])
      )
    })
    expect(getTopicGroupExpansionCache().time).toEqual(['topic:time:yesterday'])
  })

  it('shows the first assistant topic page while the remaining pages load', () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    mockUseInfiniteQuery.mockReturnValue({
      pages: [
        {
          items: [
            createApiTopic({
              id: 'topic-first-page',
              name: 'First page topic',
              assistantId: 'assistant-1',
              orderKey: 'a'
            })
          ]
        }
      ],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: true,
      loadNext: vi.fn(),
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate: vi.fn()
    })

    renderTopicList()

    expect(getByRowText('First page topic')).toBeInTheDocument()
    expect(getByRowText('Loading...')).toBeInTheDocument()
  })

  it('reveals a history-selected topic hidden by show-more', async () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'time')
    setTopicGroupExpansionCache({
      ...createExpandedTopicGroupExpansionFixture(),
      // Collapse everything except "today".
      time: ALL_TOPIC_TIME_GROUP_IDS.filter((id) => id !== 'topic:time:today')
    })
    mockUseInfiniteQuery.mockReturnValue({
      pages: [
        {
          items: withEarlierTopic(createTopicPageItems(51))
        }
      ],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate: vi.fn()
    })

    const { rerenderTopicList } = renderTopicList()

    expect(screen.getByRole('button', { name: 'Today' })).toHaveAttribute('aria-expanded', 'true')
    expect(queryByRowText('Topic 51')).not.toBeInTheDocument()

    rerenderTopicList({ itemId: 'topic-51', requestId: 1, clearFilters: true, clearQuery: true })

    expect(await findByRowText('Topic 51')).toBeInTheDocument()
    const revealedRow = getByRowText('Topic 51').closest('[role="option"]')
    expect(revealedRow).not.toBeNull()
    expect(revealedRow!).toHaveAttribute('data-reveal-focus', 'true')

    expect(screen.getByRole('button', { name: 'Today' })).toHaveAttribute('aria-expanded', 'true')
    expect(virtualMocks.scrollToIndex).toHaveBeenCalledWith(expect.any(Number), { align: 'center' })
  })

  it('adds a new topic from the header create action', () => {
    const { onNewTopic } = renderTopicList()

    const assistantHeader = screen.getByRole('button', { name: 'Alpha Assistant' }).closest('div')
    expect(assistantHeader).toBeInTheDocument()

    const createButton = within(assistantHeader as HTMLElement).getByRole('button', { name: 'chat.conversation.new' })
    expect(createButton).toBeInTheDocument()

    fireEvent.click(createButton)

    expect(onNewTopic).toHaveBeenCalledWith({ assistantId: 'assistant-1' })
  })

  it('uses a generic header create action in time display mode', () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'time')
    const { onNewTopic } = renderTopicList()

    const createButton = screen.getByRole('button', { name: 'chat.conversation.new' })

    fireEvent.click(createButton)

    expect(onNewTopic).toHaveBeenCalledWith(undefined)
  })

  it('renders assistant groups and creates topics with the selected assistant payload', () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    setTopicGroupExpansionCache({
      ...createExpandedTopicGroupExpansionFixture(),
      // Collapse all assistant groups; sections stay expanded.
      assistant: [TOPIC_UNLINKED_ASSISTANT_GROUP_ID, 'topic:assistant:assistant-1', 'topic:assistant:assistant-2']
    })
    mockUseQuery.mockImplementation((path) => {
      if (path === '/pins') {
        return {
          data: [{ id: 'pin-topic-b', entityId: 'topic-b', entityType: 'topic' }],
          isLoading: false,
          isRefreshing: false,
          error: undefined,
          refetch: vi.fn().mockResolvedValue(undefined),
          mutate: vi.fn().mockResolvedValue(undefined)
        }
      }
      if (path === '/assistants') {
        return {
          data: {
            items: [
              {
                id: 'assistant-1',
                name: 'Alpha Assistant',
                emoji: '🧪',
                createdAt: '2026-01-01T00:00:00.000Z',
                updatedAt: '2026-01-01T00:00:00.000Z'
              },
              {
                id: 'assistant-2',
                name: 'Beta Assistant',
                emoji: '✍️',
                createdAt: '2026-01-01T00:00:00.000Z',
                updatedAt: '2026-01-01T00:00:00.000Z'
              },
              {
                id: 'assistant-3',
                name: 'Gamma Assistant',
                emoji: '🧭',
                createdAt: '2026-01-01T00:00:00.000Z',
                updatedAt: '2026-01-01T00:00:00.000Z'
              }
            ],
            total: 3
          },
          isLoading: false,
          isRefreshing: false,
          error: undefined,
          refetch: vi.fn().mockResolvedValue(undefined),
          mutate: vi.fn().mockResolvedValue(undefined)
        }
      }
      return {
        data: undefined,
        isLoading: false,
        isRefreshing: false,
        error: undefined,
        refetch: vi.fn().mockResolvedValue(undefined),
        mutate: vi.fn().mockResolvedValue(undefined)
      }
    })
    mockUseInfiniteQuery.mockReturnValue({
      pages: [
        {
          items: [
            createApiTopic({
              id: 'topic-a',
              name: 'Known alpha',
              assistantId: 'assistant-1',
              orderKey: 'a'
            }),
            createApiTopic({
              id: 'topic-b',
              name: 'Pinned unknown',
              assistantId: 'missing-assistant',
              orderKey: 'b'
            }),
            createApiTopic({
              id: 'topic-c',
              name: 'Default topic',
              assistantId: undefined,
              orderKey: 'c'
            }),
            createApiTopic({
              id: 'topic-d',
              name: 'Known beta',
              assistantId: 'assistant-2',
              orderKey: 'd'
            }),
            createApiTopic({
              id: 'topic-e',
              name: 'Unknown topic',
              assistantId: 'missing-assistant',
              orderKey: 'e'
            })
          ]
        }
      ],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate: vi.fn()
    })

    const { onNewTopic, rerenderTopicList } = renderTopicList()

    fireEvent.click(screen.getByRole('button', { name: 'Alpha Assistant' }))

    // Sections stay expanded; expanding Alpha removes it from the collapsed list.

    const assistantHeader = screen.getByRole('button', { name: 'Alpha Assistant' }).closest('div')

    fireEvent.click(within(assistantHeader as HTMLElement).getByRole('button', { name: 'chat.conversation.new' }))
    expect(onNewTopic).toHaveBeenCalledWith({ assistantId: 'assistant-1' })

    const defaultTopic = createRendererTopic({ id: 'topic-c', name: 'Default topic', assistantId: undefined })
    rerenderTopicList(undefined, defaultTopic)
    fireEvent.click(screen.getByRole('button', { name: 'Unlinked Assistant' }))
    rerenderTopicList(undefined, defaultTopic)
  })

  it('keeps pinned assistants ahead of group order when assistant topics move back to the left panel', () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'assistant.tab.sort_type': 'tags',
      'topic.tab.display_mode': 'assistant',
      'topic.tab.position': 'left'
    })
    const defaultUseQuery = mockUseQuery.getMockImplementation()
    mockUseQuery.mockImplementation((path, options) => {
      const entityType = options?.query?.entityType
      if (path === '/pins' && entityType === 'assistant') {
        return {
          data: [
            createTopicPin({
              id: 'pin-assistant-2',
              entityId: 'assistant-2',
              entityType: 'assistant'
            })
          ],
          isLoading: false,
          isRefreshing: false,
          error: undefined,
          refetch: vi.fn().mockResolvedValue(undefined),
          mutate: vi.fn().mockResolvedValue(undefined)
        }
      }
      return defaultUseQuery!(path, options)
    })

    renderTopicList()

    const workSection = screen.getByRole('button', { name: 'Work' }).closest('div')
    const homeSection = screen.getByRole('button', { name: 'Home' }).closest('div')
    const alphaAssistant = screen.getByRole('button', { name: 'Alpha Assistant' })
    const betaAssistant = screen.getByRole('button', { name: 'Beta Assistant' })

    expect(workSection).toBeInTheDocument()
    expect(homeSection).toBeInTheDocument()
    expect(alphaAssistant).toBeInTheDocument()
    expect(betaAssistant).toBeInTheDocument()
    expect(homeSection!.compareDocumentPosition(workSection!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(workSection!.compareDocumentPosition(alphaAssistant) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(homeSection!.compareDocumentPosition(betaAssistant) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('keeps empty assistant group sections in the assistant list order', () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'assistant.tab.sort_type': 'tags',
      'topic.tab.display_mode': 'assistant'
    })
    const assistantTopicsSource = createAssistantTopicsSource([
      createApiTopic({
        id: 'topic-home',
        name: 'Home topic',
        assistantId: 'assistant-2',
        orderKey: 'a'
      })
    ])

    renderTopicList({ assistantTopicsSource })

    const workSection = screen.getByRole('button', { name: 'Work' }).closest('div')
    const homeSection = screen.getByRole('button', { name: 'Home' }).closest('div')
    expect(workSection).toBeInTheDocument()
    expect(homeSection).toBeInTheDocument()
    expect(workSection!.compareDocumentPosition(homeSection!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('moves assistant group actions into the more menu', async () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    const { onNewTopic, setActiveTopic } = renderTopicList()

    const assistantGroupButton = screen.getByRole('button', { name: 'Alpha Assistant' })
    const assistantHeader = assistantGroupButton.closest('div')
    expect(assistantHeader).toBeInTheDocument()

    const moreButton = within(assistantHeader as HTMLElement).getByRole('button', { name: 'More' })
    await userEvent.setup().click(moreButton)

    const animationFrameCallbacks: FrameRequestCallback[] = []
    const requestAnimationFrameSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      animationFrameCallbacks.push(callback)
      return animationFrameCallbacks.length
    })

    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit Assistant' }))

    await act(async () => {
      for (const callback of animationFrameCallbacks.splice(0)) {
        callback(0)
      }
    })
    const editDialogHost = await screen.findByTestId('resource-edit-dialog-host')
    expect(editDialogHost).toHaveAttribute('data-kind', 'assistant')
    expect(editDialogHost).toHaveAttribute('data-id', 'assistant-1')

    expect(tabsContextMocks.openTab).not.toHaveBeenCalledWith(
      '/app/library?resourceType=assistant&action=edit&id=assistant-1',
      expect.anything()
    )
    requestAnimationFrameSpy.mockRestore()

    const closeEditor = within(editDialogHost).getByRole('button', { name: 'Close editor' })
    closeEditor.focus()
    fireEvent.click(closeEditor)
    expect(moreButton).toHaveFocus()

    await userEvent.setup().click(moreButton)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Pin Assistant' }))
    await vi.waitFor(() =>
      expect(pinMutationMocks.createPin).toHaveBeenCalledWith({
        body: { entityType: 'assistant', entityId: 'assistant-1' }
      })
    )

    await userEvent.setup().click(moreButton)
    const deleteAssistantChatsButton = screen.getByRole('menuitem', {
      name: 'Delete all assistant conversations'
    })
    topicDataMocks.deleteTopicsByAssistantId.mockResolvedValueOnce({
      deletedIds: ['topic-a'],
      deletedCount: 1
    })
    fireEvent.click(deleteAssistantChatsButton)

    await vi.waitFor(() => expect(topicDataMocks.deleteTopicsByAssistantId).toHaveBeenCalledWith('assistant-1'))
    expect(popup.confirm).not.toHaveBeenCalled()
    expect(topicDataMocks.deleteTopic).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(topicDataMocks.refreshTopics).toHaveBeenCalled())
    expect(setActiveTopic).toHaveBeenCalledWith(expect.objectContaining({ id: 'topic-e' }))
    expect(onNewTopic).not.toHaveBeenCalled()
    expect(recycleBinFeedbackMocks.showRecycleBinBatchUndo).toHaveBeenCalledWith({
      itemCount: 1,
      onUndo: expect.any(Function)
    })

    topicDataMocks.restoreTopic.mockRejectedValueOnce(DataApiErrorFactory.notFound('Topic', 'topic-a'))
    const getActiveTopic = vi.spyOn(dataApiService, 'get').mockResolvedValue({ id: 'topic-a' })
    const refreshCountBeforeUndo = topicDataMocks.refreshTopics.mock.calls.length
    await expect(recycleBinFeedbackMocks.showRecycleBinBatchUndo.mock.calls.at(-1)?.[0].onUndo()).resolves.toEqual({
      restored: ['topic-a'],
      failed: []
    })

    expect(topicDataMocks.restoreTopic).toHaveBeenCalledExactlyOnceWith('topic-a')
    expect(topicDataMocks.restoreTopic).not.toHaveBeenCalledWith('topic-b')
    expect(getActiveTopic).toHaveBeenCalledWith('/topics/topic-a')
    expect(topicDataMocks.refreshTopics).toHaveBeenCalledTimes(refreshCountBeforeUndo + 1)
    getActiveTopic.mockRestore()

    fireEvent.click(within(assistantHeader as HTMLElement).getByRole('button', { name: 'chat.conversation.new' }))
    expect(onNewTopic).toHaveBeenCalledWith({ assistantId: 'assistant-1' })

    await userEvent.setup().click(moreButton)
    await userEvent.setup().click(screen.getByRole('menuitem', { name: 'Assistant icon' }))
    await userEvent.setup().click(screen.getByRole('menuitem', { name: 'Model' }))
    await vi.waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('assistant.icon_type' as never)).toBe('model')
    )

    await userEvent.setup().click(moreButton)
    await userEvent.setup().click(screen.getByRole('menuitem', { name: 'Show in groups' }))
    await vi.waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('assistant.tab.sort_type' as never)).toBe('tags')
    )
  })

  it('offers exact Topic Undo when the post-delete refresh rejects', async () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    topicDataMocks.deleteTopicsByAssistantId.mockResolvedValueOnce({
      deletedIds: ['topic-a'],
      deletedCount: 1
    })
    topicDataMocks.refreshTopics.mockRejectedValueOnce(new Error('refresh failed'))
    renderTopicList()

    const assistantHeader = screen.getByRole('button', { name: 'Alpha Assistant' }).closest('div')
    await userEvent.setup().click(within(assistantHeader as HTMLElement).getByRole('button', { name: 'More' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete all assistant conversations' }))

    await vi.waitFor(() => expect(recycleBinFeedbackMocks.showRecycleBinBatchUndo).toHaveBeenCalledTimes(1))
    expect(recycleBinFeedbackMocks.showRecycleBinBatchUndo).toHaveBeenCalledWith({
      itemCount: 1,
      onUndo: expect.any(Function)
    })
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('reports already moved when Assistant Topic deletion changes no rows', async () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    topicDataMocks.deleteTopicsByAssistantId.mockResolvedValueOnce({ deletedIds: [], deletedCount: 0 })
    renderTopicList()

    const assistantHeader = screen.getByRole('button', { name: 'Alpha Assistant' }).closest('div')
    await userEvent.setup().click(within(assistantHeader as HTMLElement).getByRole('button', { name: 'More' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete all assistant conversations' }))

    await vi.waitFor(() => expect(toast.info).toHaveBeenCalledExactlyOnceWith('Already in Recycle Bin'))
    expect(topicDataMocks.refreshTopics).toHaveBeenCalledOnce()
    expect(recycleBinFeedbackMocks.showRecycleBinBatchUndo).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('keeps repeated add commands pinned with the assistant name', async () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    MockUsePreferenceUtils.setPreferenceValue('ui.sidebar_shortcut' as never, [])

    renderTopicList()

    const assistantHeader = screen.getByRole('button', { name: 'Alpha Assistant' }).closest('div')
    const moreButton = within(assistantHeader as HTMLElement).getByRole('button', { name: 'More' })
    await userEvent.setup().click(moreButton)

    const addButton = screen.getByRole('menuitem', { name: 'Add to sidebar' })
    fireEvent.click(addButton)
    await userEvent.setup().click(moreButton)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add to sidebar' }))

    await vi.waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('ui.sidebar_shortcut' as never)).toEqual([
        { ...sidebarShortcut('core.assistant', 'assistant-1'), fallbackLabel: 'Alpha Assistant' }
      ])
    )
  })

  it('unpins an already pinned assistant from the assistant group menu', async () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    MockUsePreferenceUtils.setPreferenceValue('ui.sidebar_shortcut' as never, [
      sidebarShortcut('core.assistant', 'assistant-1')
    ])

    renderTopicList()

    const assistantHeader = screen.getByRole('button', { name: 'Alpha Assistant' }).closest('div')
    const moreButton = within(assistantHeader as HTMLElement).getByRole('button', { name: 'More' })
    await userEvent.setup().click(moreButton)

    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove from sidebar' }))

    await vi.waitFor(() =>
      expect(MockUsePreferenceUtils.getPreferenceValue('ui.sidebar_shortcut' as never)).toEqual([])
    )
  })

  it('deletes an assistant without its topics by default and keeps the active topic', async () => {
    const onActiveAssistantDeleted = vi.fn()
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')

    renderTopicList({ onActiveAssistantDeleted })

    const assistantHeader = screen.getByRole('button', { name: 'Alpha Assistant' }).closest('div')
    expect(assistantHeader).toBeInTheDocument()

    const moreButton = within(assistantHeader as HTMLElement).getByRole('button', { name: 'More' })
    await userEvent.setup().click(moreButton)
    expect(screen.getByRole('menuitem', { name: /Delete Permanently/ })).toBeEnabled()
    const deleteAssistantButton = screen.getByRole('menuitem', {
      name: 'Archive'
    })

    fireEvent.click(deleteAssistantButton)

    await vi.waitFor(() =>
      expect(assistantMutationMocks.deleteAssistant).toHaveBeenCalledWith({
        assistantId: 'assistant-1',
        deleteTopics: false
      })
    )
    expect(onActiveAssistantDeleted).not.toHaveBeenCalled()
    expect(tabsContextMocks.closeConversationTabs).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(topicDataMocks.refreshTopics).toHaveBeenCalled())
    expect(recycleBinFeedbackMocks.showRecycleBinUndo).toHaveBeenCalledWith({
      itemName: 'Alpha Assistant',
      onUndo: expect.any(Function)
    })

    assistantMutationMocks.restoreAssistant.mockRejectedValueOnce(
      DataApiErrorFactory.notFound('Assistant', 'assistant-1')
    )
    const getActiveAssistant = vi.spyOn(dataApiService, 'get').mockResolvedValue({ id: 'assistant-1' })
    assistantQueryMocks.refetchAssistants.mockRejectedValueOnce(new Error('Assistant refresh failed'))
    topicDataMocks.refreshTopics.mockRejectedValueOnce(new Error('Topic refresh failed'))
    const assistantRefreshCount = assistantQueryMocks.refetchAssistants.mock.calls.length
    const topicRefreshCount = topicDataMocks.refreshTopics.mock.calls.length

    await expect(recycleBinFeedbackMocks.showRecycleBinUndo.mock.calls.at(-1)?.[0].onUndo()).resolves.toBeUndefined()

    expect(assistantMutationMocks.restoreAssistant).toHaveBeenCalledWith({ params: { id: 'assistant-1' } })
    expect(getActiveAssistant).toHaveBeenCalledWith('/assistants/assistant-1')
    expect(assistantQueryMocks.refetchAssistants).toHaveBeenCalledTimes(assistantRefreshCount + 1)
    expect(topicDataMocks.refreshTopics).toHaveBeenCalledTimes(topicRefreshCount + 1)
    getActiveAssistant.mockRestore()
  })

  it('cascades an assistant delete only to returned topics and switches when the active topic is returned', async () => {
    const onActiveAssistantDeleted = vi.fn()
    conversationOwnerPopupMocks.show.mockImplementationOnce(
      async ({ action }: { action: (deleteChildren: boolean) => void | Promise<void> }) => {
        await action(true)
        return true
      }
    )
    assistantMutationMocks.deleteAssistant.mockResolvedValueOnce({
      deleted: true,
      deletedTopicIds: ['topic-a', 'topic-not-loaded']
    })
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    renderTopicList({ onActiveAssistantDeleted })

    const assistantHeader = screen.getByRole('button', { name: 'Alpha Assistant' }).closest('div')
    await userEvent.setup().click(within(assistantHeader as HTMLElement).getByRole('button', { name: 'More' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Archive' }))

    await vi.waitFor(() =>
      expect(assistantMutationMocks.deleteAssistant).toHaveBeenCalledWith({
        assistantId: 'assistant-1',
        deleteTopics: true
      })
    )
    await vi.waitFor(() =>
      expect(tabsContextMocks.closeConversationTabs).toHaveBeenCalledWith('assistants', ['topic-a', 'topic-not-loaded'])
    )
    await vi.waitFor(() => expect(onActiveAssistantDeleted).toHaveBeenCalledWith('assistant-1'))

    await recycleBinFeedbackMocks.showRecycleBinUndo.mock.calls.at(-1)?.[0].onUndo()

    expect(assistantMutationMocks.restoreAssistant).toHaveBeenCalledWith({ params: { id: 'assistant-1' } })
    expect(topicDataMocks.restoreTopic).toHaveBeenCalledWith('topic-a')
    expect(topicDataMocks.restoreTopic).toHaveBeenCalledWith('topic-not-loaded')
  })

  it('offers Assistant Undo when active reconciliation and post-delete refreshes reject', async () => {
    conversationOwnerPopupMocks.show.mockImplementationOnce(
      async ({ action }: { action: (deleteChildren: boolean) => void | Promise<void> }) => {
        await action(true)
        return true
      }
    )
    assistantMutationMocks.deleteAssistant.mockResolvedValueOnce({ deleted: true, deletedTopicIds: ['topic-a'] })
    const onActiveAssistantDeleted = vi.fn().mockRejectedValue(new Error('reconcile failed'))
    assistantQueryMocks.refetchAssistants.mockRejectedValueOnce(new Error('Assistant refresh failed'))
    topicDataMocks.refreshTopics.mockRejectedValueOnce(new Error('Topic refresh failed'))
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    renderTopicList({ onActiveAssistantDeleted })

    const assistantHeader = screen.getByRole('button', { name: 'Alpha Assistant' }).closest('div')
    await userEvent.setup().click(within(assistantHeader as HTMLElement).getByRole('button', { name: 'More' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Archive' }))

    await vi.waitFor(() => expect(recycleBinFeedbackMocks.showRecycleBinUndo).toHaveBeenCalledTimes(1))
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('permanently deletes an assistant without children until that choice is confirmed', async () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    const onActiveAssistantDeleted = vi.fn()
    renderTopicList({ onActiveAssistantDeleted })

    const assistantHeader = screen.getByRole('button', { name: 'Alpha Assistant' }).closest('div')
    await userEvent.setup().click(within(assistantHeader as HTMLElement).getByRole('button', { name: 'More' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Delete Permanently/ }))

    await vi.waitFor(() => expect(permanentDeletePopupMocks.show).toHaveBeenCalledOnce())
    expect(ipcMocks.request).not.toHaveBeenCalledWith('trash.assistant.delete_permanently', expect.anything())
    expect(recycleBinFeedbackMocks.showRecycleBinUndo).not.toHaveBeenCalled()

    permanentDeletePopupMocks.show.mockImplementationOnce(
      async ({ action }: { action: (deleteChildren?: boolean) => Promise<void> }) => {
        await action(false)
        return true
      }
    )
    await userEvent.setup().click(within(assistantHeader as HTMLElement).getByRole('button', { name: 'More' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Delete Permanently/ }))

    await vi.waitFor(() =>
      expect(ipcMocks.request).toHaveBeenCalledWith('trash.assistant.delete_permanently', {
        assistantId: 'assistant-1',
        deleteTopics: false
      })
    )
    expect(onActiveAssistantDeleted).not.toHaveBeenCalled()
    expect(tabsContextMocks.closeConversationTabs).not.toHaveBeenCalled()
    expect(recycleBinFeedbackMocks.showRecycleBinUndo).not.toHaveBeenCalled()
  })

  it('permanently deletes returned assistant topics only when that choice is checked', async () => {
    const pins = mockUseQuery.getMockImplementation()
    if (!pins) throw new Error('mockUseQuery implementation is not configured')
    mockUseQuery.mockImplementation((path, options) => {
      const result = pins(path, options)
      if (path === '/pins' && options?.query?.entityType === 'assistant') {
        return {
          ...result,
          data: [{ id: 'pin-assistant-1', entityId: 'assistant-1', entityType: 'assistant' }]
        }
      }
      return result
    })
    permanentDeletePopupMocks.show.mockImplementation(
      async ({ action }: { action: (deleteChildren?: boolean) => Promise<void> }) => {
        await action(true)
        return true
      }
    )
    assistantMutationMocks.deleteAssistant.mockResolvedValueOnce({
      deleted: true,
      deletedTopicIds: ['topic-a']
    })
    const onActiveAssistantDeleted = vi.fn()
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    renderTopicList({ onActiveAssistantDeleted })

    const assistantHeader = screen.getByRole('button', { name: 'Alpha Assistant' }).closest('div')
    await userEvent.setup().click(within(assistantHeader as HTMLElement).getByRole('button', { name: 'More' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Delete Permanently/ }))

    await vi.waitFor(() =>
      expect(ipcMocks.request).toHaveBeenCalledWith('trash.assistant.delete_permanently', {
        assistantId: 'assistant-1',
        deleteTopics: true
      })
    )
    await vi.waitFor(() =>
      expect(tabsContextMocks.closeConversationTabs).toHaveBeenCalledWith('assistants', ['topic-a'])
    )
    expect(onActiveAssistantDeleted).toHaveBeenCalledWith('assistant-1')
    expect(recycleBinFeedbackMocks.showRecycleBinUndo).not.toHaveBeenCalled()
  })

  it('does not reconcile a permanent assistant delete from a stale result or a moved selection', async () => {
    const onActiveAssistantDeleted = vi.fn()
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    const { rerenderTopicList } = renderTopicList({ onActiveAssistantDeleted })
    const assistantHeader = screen.getByRole('button', { name: 'Alpha Assistant' }).closest('div')
    const openPermanentDelete = async () => {
      await userEvent.setup().click(within(assistantHeader as HTMLElement).getByRole('button', { name: 'More' }))
      fireEvent.click(screen.getByRole('menuitem', { name: /Delete Permanently/ }))
    }

    let failure: unknown
    assistantMutationMocks.deleteAssistant.mockResolvedValueOnce({
      deleted: false,
      deletedTopicIds: ['topic-a']
    })
    permanentDeletePopupMocks.show.mockImplementationOnce(
      async ({ action }: { action: (deleteChildren?: boolean) => Promise<void> }) => {
        try {
          await action(false)
        } catch (error) {
          failure = error
          return false
        }
        return true
      }
    )
    await openPermanentDelete()
    await vi.waitFor(() =>
      expect(failure).toEqual(
        expect.objectContaining({
          message: 'This item has already been deleted or archived. Refresh the list and try again.'
        })
      )
    )
    expect(tabsContextMocks.closeConversationTabs).not.toHaveBeenCalled()
    expect(onActiveAssistantDeleted).not.toHaveBeenCalled()
    expect(assistantQueryMocks.refetchAssistants).toHaveBeenCalled()
    expect(recycleBinFeedbackMocks.showRecycleBinUndo).not.toHaveBeenCalled()

    let resolveDelete: (result: { deleted: boolean; deletedTopicIds: string[] }) => void = () => undefined
    assistantMutationMocks.deleteAssistant.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDelete = resolve
        })
    )
    permanentDeletePopupMocks.show.mockImplementationOnce(
      async ({ action }: { action: (deleteChildren?: boolean) => Promise<void> }) => {
        await action(false)
        return true
      }
    )
    await openPermanentDelete()
    await vi.waitFor(() =>
      expect(ipcMocks.request).toHaveBeenCalledWith('trash.assistant.delete_permanently', {
        assistantId: 'assistant-1',
        deleteTopics: false
      })
    )
    await act(async () => {
      rerenderTopicList(
        undefined,
        createRendererTopic({ id: 'topic-c', assistantId: 'assistant-2', name: 'Gamma topic' })
      )
    })
    resolveDelete({ deleted: true, deletedTopicIds: ['topic-a'] })
    await vi.waitFor(() =>
      expect(tabsContextMocks.closeConversationTabs).toHaveBeenCalledWith('assistants', ['topic-a'])
    )
    expect(onActiveAssistantDeleted).not.toHaveBeenCalled()
    expect(recycleBinFeedbackMocks.showRecycleBinUndo).not.toHaveBeenCalled()
  })

  it('keeps a successful permanent assistant delete when the later refresh fails', async () => {
    permanentDeletePopupMocks.show.mockImplementation(
      async ({ action }: { action: (deleteChildren?: boolean) => Promise<void> }) => {
        await action(false)
        return true
      }
    )
    assistantMutationMocks.deleteAssistant.mockResolvedValueOnce({
      deleted: true,
      deletedTopicIds: ['topic-a']
    })
    assistantQueryMocks.refetchAssistants.mockRejectedValueOnce(new Error('Assistant refresh failed'))
    topicDataMocks.refreshTopics.mockRejectedValueOnce(new Error('Topic refresh failed'))
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    renderTopicList()

    const assistantHeader = screen.getByRole('button', { name: 'Alpha Assistant' }).closest('div')
    await userEvent.setup().click(within(assistantHeader as HTMLElement).getByRole('button', { name: 'More' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Delete Permanently/ }))

    await vi.waitFor(() =>
      expect(tabsContextMocks.closeConversationTabs).toHaveBeenCalledWith('assistants', ['topic-a'])
    )
    expect(recycleBinFeedbackMocks.showRecycleBinUndo).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('blocks a busy assistant delete and still cascades pinned children after generation stops', async () => {
    let confirm: ((deleteChildren?: boolean) => Promise<void>) | undefined
    permanentDeletePopupMocks.show.mockImplementation(
      (params: { action: (deleteChildren?: boolean) => Promise<void> }) => {
        confirm = params.action
        return new Promise(() => undefined)
      }
    )
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    renderTopicList()

    const assistantHeader = screen.getByRole('button', { name: 'Alpha Assistant' }).closest('div')
    await userEvent.setup().click(within(assistantHeader as HTMLElement).getByRole('button', { name: 'More' }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Delete Permanently/ }))
    await vi.waitFor(() => expect(confirm).toEqual(expect.any(Function)))

    setTopicStreamCacheStatus('topic-a', 'pending')
    await expect(confirm?.(false)).rejects.toThrow('Stop generation before permanently deleting this conversation.')
    expect(ipcMocks.request).not.toHaveBeenCalledWith('trash.assistant.delete_permanently', expect.anything())

    clearTopicStreamCache('topic-a')
    assistantMutationMocks.deleteAssistant.mockResolvedValueOnce({
      deleted: true,
      deletedTopicIds: ['topic-a', 'topic-b']
    })
    await confirm?.(true)
    await vi.waitFor(() =>
      expect(ipcMocks.request).toHaveBeenCalledWith('trash.assistant.delete_permanently', {
        assistantId: 'assistant-1',
        deleteTopics: true
      })
    )
    expect(tabsContextMocks.closeConversationTabs).toHaveBeenCalledWith('assistants', ['topic-a', 'topic-b'])
    expect(recycleBinFeedbackMocks.showRecycleBinUndo).not.toHaveBeenCalled()
  })

  it('treats a stale Assistant group delete as already moved and refreshes once', async () => {
    assistantMutationMocks.deleteAssistant.mockRejectedValueOnce(
      new IpcError(trashErrorCodes.TRASH_TARGET_NOT_FOUND, 'Assistant already archived')
    )
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    renderTopicList()

    const assistantHeader = screen.getByRole('button', { name: 'Alpha Assistant' }).closest('div')
    await userEvent.setup().click(within(assistantHeader as HTMLElement).getByRole('button', { name: 'More' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Archive' }))

    await vi.waitFor(() => expect(toast.info).toHaveBeenCalledExactlyOnceWith('Already in Recycle Bin'))
    expect(assistantQueryMocks.refetchAssistants).toHaveBeenCalledOnce()
    expect(topicDataMocks.refreshTopics).toHaveBeenCalledOnce()
    expect(recycleBinFeedbackMocks.showRecycleBinUndo).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('reports a failed assistant conversation delete with its caption and the original cause', async () => {
    const failure = new Error('disk locked')
    topicDataMocks.deleteTopicsByAssistantId.mockRejectedValueOnce(failure)
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    renderTopicList()

    const alphaHeader = screen.getByRole('button', { name: 'Alpha Assistant' }).closest('div')
    await userEvent.setup().click(within(alphaHeader as HTMLElement).getByRole('button', { name: 'More' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete all assistant conversations' }))

    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'chat.topics.manage.delete.error',
          cause: failure,
          data: expect.objectContaining({
            errorContext: expect.objectContaining({
              message: 'disk locked',
              source: 'chat',
              operation: 'topic.delete'
            })
          })
        })
      )
    )
  })

  it('blocks concurrent assistant group deletes while one is pending', async () => {
    let resolveDelete!: (value: { deletedIds: string[]; deletedCount: number }) => void
    const deletePromise = new Promise<{ deletedIds: string[]; deletedCount: number }>((resolve) => {
      resolveDelete = resolve
    })
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    topicDataMocks.deleteTopicsByAssistantId.mockReturnValueOnce(deletePromise)

    renderTopicList()

    const alphaHeader = screen.getByRole('button', { name: 'Alpha Assistant' }).closest('div')
    const betaHeader = screen.getByRole('button', { name: 'Beta Assistant' }).closest('div')
    expect(alphaHeader).toBeInTheDocument()
    expect(betaHeader).toBeInTheDocument()
    await userEvent.setup().click(within(alphaHeader as HTMLElement).getByRole('button', { name: 'More' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete all assistant conversations' }))

    await vi.waitFor(() => expect(topicDataMocks.deleteTopicsByAssistantId).toHaveBeenCalledTimes(1))
    await userEvent.setup().click(within(betaHeader as HTMLElement).getByRole('button', { name: 'More' }))
    const betaDeleteButton = screen.getByRole('menuitem', {
      name: 'Delete all assistant conversations'
    })
    await vi.waitFor(() => expect(betaDeleteButton).toHaveAttribute('aria-disabled', 'true'))
    fireEvent.click(betaDeleteButton)

    expect(popup.confirm).not.toHaveBeenCalled()
    expect(topicDataMocks.deleteTopicsByAssistantId).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveDelete({ deletedIds: ['topic-a', 'topic-b'], deletedCount: 2 })
      await deletePromise
    })

    await vi.waitFor(() => expect(topicDataMocks.deleteTopicsByAssistantId).toHaveBeenCalledTimes(1))
    expect(topicDataMocks.deleteTopicsByAssistantId).toHaveBeenCalledWith('assistant-1')
  })

  it('selects the first topic from an assistant group before toggling that selected group', () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    const { rerenderTopicList, setActiveTopic } = renderTopicList()

    const betaGroupButton = screen.getByRole('button', { name: 'Beta Assistant' })
    expect(groupChevron(betaGroupButton)).toHaveAttribute('aria-expanded', 'true')

    fireEvent.click(betaGroupButton)

    expect(setActiveTopic).toHaveBeenCalledWith(expect.objectContaining({ id: 'topic-c' }))
    expect(groupChevron(betaGroupButton)).toHaveAttribute('aria-expanded', 'true')
    expect(getTopicGroupExpansionCache().assistant).not.toContain('topic:assistant:assistant-2')

    rerenderTopicList(
      undefined,
      createRendererTopic({ id: 'topic-c', assistantId: 'assistant-2', name: 'Gamma topic' })
    )

    const selectedBetaGroupButton = screen.getByRole('button', { name: 'Beta Assistant' })
    // With the group open the row announces the selection; the header stays quiet so screen readers
    // hear one "current", not two.
    expect(selectedBetaGroupButton).not.toHaveAttribute('aria-current')
    expect(selectedBetaGroupButton.closest('[data-selected]')).toHaveAttribute('data-selected', 'true')

    fireEvent.click(selectedBetaGroupButton)
    expect(getTopicGroupExpansionCache().assistant).toContain('topic:assistant:assistant-2')

    rerenderTopicList(
      undefined,
      createRendererTopic({ id: 'topic-c', assistantId: 'assistant-2', name: 'Gamma topic' })
    )
    expect(groupChevron(screen.getByRole('button', { name: 'Beta Assistant' }))).toHaveAttribute(
      'aria-expanded',
      'false'
    )
  })

  it('keeps assistant management in the topic options menu and suppresses conversation selection while active', async () => {
    const onSelect = vi.fn()
    renderTopicList({
      activeTopic: createRendererTopic({ id: 'topic-a', name: 'Alpha topic' }),
      manageAssistantsActive: true,
      onManageAssistants: onSelect
    })

    expect(getTopicRow('Alpha topic')).not.toHaveAttribute('data-selected')

    await userEvent.setup().click(screen.getByRole('button', { name: 'List options' }))
    const displayModeMenu = screen.getByRole('menu')
    expect(displayModeMenu).not.toBeNull()

    fireEvent.click(within(displayModeMenu).getByRole('menuitem', { name: 'Manage Assistants' }))

    expect(onSelect).toHaveBeenCalledTimes(1)
  })

  it('clears the active topic after clearing the only assistant group topics', async () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    mockUseInfiniteQuery.mockReturnValue({
      pages: [
        {
          items: [
            createApiTopic({
              id: 'topic-a',
              name: 'Alpha topic',
              assistantId: 'assistant-1',
              orderKey: 'a'
            }),
            createApiTopic({
              id: 'topic-b',
              name: 'Beta pinned',
              assistantId: 'assistant-1',
              orderKey: 'b'
            })
          ]
        }
      ],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate: vi.fn()
    })

    const { clearActiveTopic } = renderTopicList()
    topicDataMocks.deleteTopicsByAssistantId.mockResolvedValueOnce({
      deletedIds: ['topic-a', 'topic-b'],
      deletedCount: 2
    })

    const assistantHeader = screen.getByRole('button', { name: 'Alpha Assistant' }).closest('div')
    expect(assistantHeader).toBeInTheDocument()

    const moreButton = within(assistantHeader as HTMLElement).getByRole('button', { name: 'More' })
    await userEvent.setup().click(moreButton)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete all assistant conversations' }))

    expect(topicDataMocks.deleteTopic).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(topicDataMocks.deleteTopicsByAssistantId).toHaveBeenCalledWith('assistant-1'))
    await vi.waitFor(() => expect(topicDataMocks.refreshTopics).toHaveBeenCalled())
    expect(clearActiveTopic).toHaveBeenCalledOnce()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('persists assistant group collapse without affecting time groups', () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    setTopicGroupExpansionCache({
      ...createExpandedTopicGroupExpansionFixture(),
      // Collapse assistant-1; assistant-2 stays expanded.
      assistant: ['topic:assistant:assistant-1']
    })

    renderTopicList()

    expect(groupChevron(screen.getByRole('button', { name: 'Alpha Assistant' }))).toHaveAttribute(
      'aria-expanded',
      'false'
    )
    expect(queryByRowText('Alpha topic')).not.toBeInTheDocument()
    expect(groupChevron(screen.getByRole('button', { name: 'Beta Assistant' }))).toHaveAttribute(
      'aria-expanded',
      'true'
    )
    expect(getByRowText('Gamma topic')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Alpha Assistant' }))
    // Expanding Alpha clears the assistant collapse list; time groups stay untouched.
    expect(getTopicGroupExpansionCache().assistant).not.toContain('topic:assistant:assistant-1')
    expect(getTopicGroupExpansionCache().assistant).not.toContain('topic:assistant:assistant-2')
    expect(getTopicGroupExpansionCache().time).toEqual([])
  })

  it('persists assistant group reorder and applies the assistant order optimistically', async () => {
    const patchSpy = vi.spyOn(dataApiService, 'patch').mockResolvedValue(undefined)
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')

    renderTopicList()

    await dragRow({
      source: 'group:topic:assistant:assistant-1',
      target: 'group:topic:assistant:assistant-2',
      side: 'after'
    })

    await vi.waitFor(() => {
      const rowTexts = screen.getAllByTestId('topic-list-row').map((row) => row.textContent ?? '')
      expect(rowTexts.findIndex((text) => text.includes('Alpha topic'))).toBeGreaterThan(
        rowTexts.findIndex((text) => text.includes('Gamma topic'))
      )
    })
    await vi.waitFor(() =>
      expect(patchSpy).toHaveBeenCalledWith('/assistants/assistant-1/order', { body: { after: 'assistant-2' } })
    )
    expect(patchSpy).toHaveBeenCalledTimes(1)
  })

  it('rejects assistant section drops across different group ids in group mode', async () => {
    const patchSpy = vi.spyOn(dataApiService, 'patch').mockResolvedValue(undefined)
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'assistant.tab.sort_type': 'tags',
      'topic.tab.display_mode': 'assistant'
    })

    renderTopicList()

    await dragRow({
      source: 'group:topic:assistant:assistant-1',
      target: 'group:topic:assistant:assistant-2',
      side: 'after'
    })

    expect(patchSpy).not.toHaveBeenCalled()
  })

  it('persists canonical assistant group section reorder in group mode', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'assistant.tab.sort_type': 'tags',
      'topic.tab.display_mode': 'assistant'
    })

    renderTopicList()

    const workSectionId = 'group:topic:section:assistant-group:group-work'
    const homeSectionId = 'group:topic:section:assistant-group:group-home'

    await dragRow({ source: workSectionId, target: homeSectionId, side: 'after' })

    await vi.waitFor(() =>
      expect(groupReorderMocks.reorderGroup).toHaveBeenCalledWith('group-work', { after: 'group-home' })
    )
  })

  it('shows a toast when assistant group reorder persistence fails', async () => {
    const patchSpy = vi.spyOn(dataApiService, 'patch').mockRejectedValue(new Error('order failed'))
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')

    renderTopicList()

    await dragRow({
      source: 'group:topic:assistant:assistant-1',
      target: 'group:topic:assistant:assistant-2',
      side: 'after'
    })

    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to reorder assistants: order failed'))
    expect(patchSpy).toHaveBeenCalledWith('/assistants/assistant-1/order', { body: { after: 'assistant-2' } })
  })

  it('treats the default assistant database row as a normal draggable assistant group', async () => {
    const patchSpy = vi.spyOn(dataApiService, 'patch').mockResolvedValue(undefined)
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    mockUseQuery.mockImplementation((path) => {
      if (path === '/pins') {
        return {
          data: [],
          isLoading: false,
          isRefreshing: false,
          error: undefined,
          refetch: vi.fn().mockResolvedValue(undefined),
          mutate: vi.fn().mockResolvedValue(undefined)
        }
      }
      if (path === '/assistants') {
        return {
          data: {
            items: [
              {
                id: 'assistant-default',
                name: 'Default Assistant',
                emoji: '😀',
                orderKey: 'a',
                createdAt: '2026-01-01T00:00:00.000Z',
                updatedAt: '2026-01-01T00:00:00.000Z'
              },
              {
                id: 'assistant-2',
                name: 'Beta Assistant',
                emoji: '✍️',
                orderKey: 'b',
                createdAt: '2026-01-01T00:00:00.000Z',
                updatedAt: '2026-01-01T00:00:00.000Z'
              }
            ],
            total: 2
          },
          isLoading: false,
          isRefreshing: false,
          error: undefined,
          refetch: vi.fn().mockResolvedValue(undefined),
          mutate: vi.fn().mockResolvedValue(undefined)
        }
      }
      return {
        data: undefined,
        isLoading: false,
        isRefreshing: false,
        error: undefined,
        refetch: vi.fn().mockResolvedValue(undefined),
        mutate: vi.fn().mockResolvedValue(undefined)
      }
    })
    mockUseInfiniteQuery.mockReturnValue({
      pages: [
        {
          items: [
            createApiTopic({
              id: 'topic-default',
              name: 'Default row topic',
              assistantId: 'assistant-default',
              orderKey: 'a'
            }),
            createApiTopic({ id: 'topic-beta', name: 'Beta row topic', assistantId: 'assistant-2', orderKey: 'b' })
          ]
        }
      ],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate: vi.fn()
    })

    renderTopicList()

    await dragRow({
      source: 'group:topic:assistant:assistant-default',
      target: 'group:topic:assistant:assistant-2',
      side: 'after'
    })

    await vi.waitFor(() =>
      expect(patchSpy).toHaveBeenCalledWith('/assistants/assistant-default/order', {
        body: { after: 'assistant-2' }
      })
    )
    expect(patchSpy).toHaveBeenCalledTimes(1)
  })

  it('does not allow the unknown group to participate in assistant group reorder', async () => {
    const patchSpy = vi.spyOn(dataApiService, 'patch').mockResolvedValue(undefined)
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    mockUseInfiniteQuery.mockReturnValue({
      pages: [
        {
          items: [
            createApiTopic({ id: 'topic-a', name: 'Known alpha', assistantId: 'assistant-1', orderKey: 'a' }),
            createApiTopic({ id: 'topic-b', name: 'Pinned topic', assistantId: 'assistant-1', orderKey: 'b' }),
            createApiTopic({
              id: 'topic-e',
              name: 'Unknown topic',
              assistantId: 'missing-assistant',
              orderKey: 'e'
            })
          ]
        }
      ],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate: vi.fn()
    })

    renderTopicList()

    await dragRow({
      source: 'group:topic:assistant:assistant-1',
      target: 'group:topic:assistant:unknown',
      side: 'after'
    })

    expect(patchSpy).not.toHaveBeenCalled()
  })

  it('moves only the active topic in the optimistic display overlay without rewriting order keys', () => {
    const topics = [
      createRendererTopic({ id: 'topic-a', name: 'Known alpha', assistantId: 'assistant-1', orderKey: 'a' }),
      createRendererTopic({ id: 'topic-c', name: 'Known beta', assistantId: 'assistant-2', orderKey: 'c' }),
      createRendererTopic({ id: 'topic-d', name: 'Beta tail', assistantId: 'assistant-2', orderKey: 'd' })
    ]
    const groupBy = (topic: Topic) => ({
      id: topic.assistantId ? `topic:assistant:${topic.assistantId}` : 'topic:assistant:unknown',
      label: topic.assistantId ?? 'unlinked'
    })

    const next = applyOptimisticTopicDisplayMove(
      topics,
      {
        type: 'item',
        activeId: 'topic-a',
        overId: 'topic-c',
        overType: 'item',
        position: 'after',
        sourceGroupId: 'topic:assistant:assistant-1',
        targetGroupId: 'topic:assistant:assistant-2',
        sourceIndex: 0,
        targetIndex: 0
      },
      'assistant-2',
      groupBy
    )

    expect(next.map((topic) => topic.id)).toEqual(['topic-c', 'topic-a', 'topic-d'])
    expect(next.find((topic) => topic.id === 'topic-a')).toMatchObject({
      assistantId: 'assistant-2',
      orderKey: 'a'
    })

    expect(next.map((topic) => topic.orderKey)).toEqual(['c', 'a', 'd'])
  })

  it('uses the drag rect fallback when dropping without a prior insertion line', async () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')

    renderTopicList()

    await dragRow({ source: 'item:topic-d', target: 'item:topic-c', side: 'before' })

    await vi.waitFor(() => {
      const rowTexts = screen.getAllByTestId('topic-list-row').map((row) => row.textContent ?? '')
      expect(rowTexts.findIndex((text) => text.includes('Delta archive'))).toBeLessThan(
        rowTexts.findIndex((text) => text.includes('Gamma topic'))
      )
    })
    // Same-group drop: no assistant re-home, just the order anchor.
    await vi.waitFor(() =>
      expect(topicDataMocks.moveTopic).toHaveBeenCalledWith('topic-d', {
        assistantId: undefined,
        anchor: { before: 'topic-c' }
      })
    )
    expect(topicDataMocks.moveTopic).toHaveBeenCalledTimes(1)
  })

  it('keeps multi-topic same-group drops at the fallback insertion index', async () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    mockUseInfiniteQuery.mockReturnValue({
      pages: [
        {
          items: [
            createApiTopic({ id: 'topic-a', name: 'Alpha topic', assistantId: 'assistant-2', orderKey: 'a' }),
            createApiTopic({ id: 'topic-c', name: 'Gamma topic', assistantId: 'assistant-2', orderKey: 'c' }),
            createApiTopic({ id: 'topic-d', name: 'Delta archive', assistantId: 'assistant-2', orderKey: 'd' })
          ]
        }
      ],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate: vi.fn()
    })

    renderTopicList()

    await dragRow({ source: 'item:topic-c', target: 'item:topic-a', side: 'before' })

    await vi.waitFor(() => {
      const rowTexts = screen.getAllByTestId('topic-list-row').map((row) => row.textContent ?? '')
      expect(rowTexts.findIndex((text) => text.includes('Gamma topic'))).toBeLessThan(
        rowTexts.findIndex((text) => text.includes('Alpha topic'))
      )
      expect(rowTexts.findIndex((text) => text.includes('Alpha topic'))).toBeGreaterThan(
        rowTexts.findIndex((text) => text.includes('Gamma topic'))
      )
    })
    await vi.waitFor(() =>
      expect(topicDataMocks.moveTopic).toHaveBeenCalledWith('topic-c', {
        assistantId: undefined,
        anchor: { before: 'topic-a' }
      })
    )
    expect(topicDataMocks.moveTopic).toHaveBeenCalledTimes(1)
  })

  it('keeps topic order and persists nothing when dropped on its own assistant header', async () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    renderTopicList()
    const originalRows = listedRowTexts()

    await dragRow({ source: 'item:topic-c', target: 'group:topic:assistant:assistant-2', side: 'before' })

    expect(topicDataMocks.moveTopic).not.toHaveBeenCalled()
    expect(listedRowTexts()).toEqual(originalRows)
  })

  it('appends a topic dropped on another assistant header using the last topic anchor', async () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    renderTopicList({
      assistantTopicsSource: createAssistantTopicsSource([
        createApiTopic(),
        createApiTopic({ id: 'topic-c', name: 'Gamma topic', assistantId: 'assistant-2', orderKey: 'c' }),
        createApiTopic({ id: 'topic-d', name: 'Delta archive', assistantId: 'assistant-2', orderKey: 'd' })
      ])
    })

    await dragRow({ source: 'item:topic-a', target: 'group:topic:assistant:assistant-2', side: 'before' })

    await vi.waitFor(() =>
      expect(topicDataMocks.moveTopic).toHaveBeenCalledExactlyOnceWith('topic-a', {
        assistantId: 'assistant-2',
        anchor: { after: 'topic-d' }
      })
    )
    const targetHeader = getByRowText('Beta Assistant')
    for (const name of ['Gamma topic', 'Delta archive', 'Alpha topic']) {
      const row = getTopicRow(name)
      expect(targetHeader.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
    }
    const rows = listedRowTexts()
    expect(rows.findIndex((text) => text.includes('Delta archive'))).toBeLessThan(
      rows.findIndex((text) => text.includes('Alpha topic'))
    )
  })

  it('keeps assistant grouped topics stable during cross-group drag hover', async () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')

    renderTopicList()

    const beforeHoverRows = listedRowTexts()

    await startRowDrag('item:topic-a')
    await hoverRow('item:topic-d', 'after')

    expect(topicDataMocks.moveTopic).not.toHaveBeenCalled()
    expect(listedRowTexts()).toEqual(beforeHoverRows)
  })

  it('keeps assistant grouped topics stable during same-group drag hover', async () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')

    renderTopicList()

    const beforeHoverRows = listedRowTexts()

    await startRowDrag('item:topic-d')
    await hoverRow('item:topic-c', 'before')

    expect(topicDataMocks.moveTopic).not.toHaveBeenCalled()
    expect(listedRowTexts()).toEqual(beforeHoverRows)
  })

  it('persists same-group drops using the last insertion line position', async () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')

    renderTopicList()

    await startRowDrag('item:topic-d')
    await hoverRow('item:topic-c', 'before')
    await dropRow()

    await vi.waitFor(() => {
      const rowTexts = screen.getAllByTestId('topic-list-row').map((row) => row.textContent ?? '')
      expect(rowTexts.findIndex((text) => text.includes('Delta archive'))).toBeLessThan(
        rowTexts.findIndex((text) => text.includes('Gamma topic'))
      )
    })
    await vi.waitFor(() =>
      expect(topicDataMocks.moveTopic).toHaveBeenCalledWith('topic-d', {
        assistantId: undefined,
        anchor: { before: 'topic-c' }
      })
    )
    expect(topicDataMocks.moveTopic).toHaveBeenCalledTimes(1)
  })

  it('moves topics across assistant groups before ordering them at the target position', async () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')

    renderTopicList()

    await dragRow({ source: 'item:topic-a', target: 'item:topic-d', side: 'after' })

    await vi.waitFor(() => {
      const rowTexts = screen.getAllByTestId('topic-list-row').map((row) => row.textContent ?? '')
      expect(rowTexts.findIndex((text) => text.includes('Gamma topic'))).toBeLessThan(
        rowTexts.findIndex((text) => text.includes('Delta archive'))
      )
      expect(rowTexts.findIndex((text) => text.includes('Delta archive'))).toBeLessThan(
        rowTexts.findIndex((text) => text.includes('Alpha topic'))
      )
    })
    // Cross-assistant drop: the re-home + order + cache-follow orchestration is delegated to
    // `moveTopic` (covered in useTopic.test.ts) in a single call.
    await vi.waitFor(() =>
      expect(topicDataMocks.moveTopic).toHaveBeenCalledWith('topic-a', {
        assistantId: 'assistant-2',
        anchor: { after: 'topic-d' }
      })
    )
    expect(topicDataMocks.moveTopic).toHaveBeenCalledTimes(1)
  })

  it('rolls back the optimistic row order when a cross-assistant move fails', async () => {
    topicDataMocks.moveTopic.mockRejectedValueOnce(new Error('order failed'))
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')

    renderTopicList()

    const beforeDropRows = screen.getAllByTestId('topic-list-row').map((row) => row.textContent ?? '')

    await dragRow({ source: 'item:topic-a', target: 'item:topic-d', side: 'after' })

    await vi.waitFor(() => expect(topicDataMocks.moveTopic).toHaveBeenCalledTimes(1))
    // The failed move clears the optimistic overlay, snapping rows back to server order.
    await vi.waitFor(() =>
      expect(screen.getAllByTestId('topic-list-row').map((row) => row.textContent ?? '')).toEqual(beforeDropRows)
    )
  })

  it('does not drop topics into the unlinked assistant group for empty assistant ids', async () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    mockUseQuery.mockImplementation((path) => {
      if (path === '/pins') {
        return {
          data: [],
          isLoading: false,
          isRefreshing: false,
          error: undefined,
          refetch: vi.fn().mockResolvedValue(undefined),
          mutate: vi.fn().mockResolvedValue(undefined)
        }
      }
      if (path === '/assistants') {
        return {
          data: {
            items: [
              {
                id: 'assistant-1',
                name: 'Alpha Assistant',
                emoji: '🧪',
                createdAt: '2026-01-01T00:00:00.000Z',
                updatedAt: '2026-01-01T00:00:00.000Z'
              }
            ],
            total: 1
          },
          isLoading: false,
          isRefreshing: false,
          error: undefined,
          refetch: vi.fn().mockResolvedValue(undefined),
          mutate: vi.fn().mockResolvedValue(undefined)
        }
      }
      return {
        data: undefined,
        isLoading: false,
        isRefreshing: false,
        error: undefined,
        refetch: vi.fn().mockResolvedValue(undefined),
        mutate: vi.fn().mockResolvedValue(undefined)
      }
    })
    mockUseInfiniteQuery.mockReturnValue({
      pages: [
        {
          items: [
            createApiTopic({ id: 'topic-a', name: 'Known alpha', assistantId: 'assistant-1', orderKey: 'a' }),
            createApiTopic({ id: 'topic-c', name: 'Default topic', assistantId: undefined, orderKey: 'c' })
          ]
        }
      ],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate: vi.fn()
    })

    renderTopicList()

    await dragRow({ source: 'item:topic-a', target: 'item:topic-c', side: 'after' })

    expect(topicDataMocks.moveTopic).not.toHaveBeenCalled()
  })

  it('allows unlinked assistant topics to move into known assistant groups', async () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    mockUseInfiniteQuery.mockReturnValue({
      pages: [
        {
          items: [
            createApiTopic({ id: 'topic-a', name: 'Known alpha', assistantId: 'assistant-1', orderKey: 'a' }),
            createApiTopic({
              id: 'topic-e',
              name: 'Unknown topic',
              assistantId: 'missing-assistant',
              orderKey: 'e'
            })
          ]
        }
      ],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate: vi.fn()
    })

    renderTopicList()

    await dragRow({ source: 'item:topic-e', target: 'item:topic-a', side: 'after' })

    await vi.waitFor(() =>
      expect(topicDataMocks.moveTopic).toHaveBeenCalledWith('topic-e', {
        assistantId: 'assistant-1',
        anchor: { after: 'topic-a' }
      })
    )
  })

  it('does not drop topics into pinned or unlinked assistant groups', async () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
    mockUseInfiniteQuery.mockReturnValue({
      pages: [
        {
          items: [
            createApiTopic({ id: 'topic-a', name: 'Known alpha', assistantId: 'assistant-1', orderKey: 'a' }),
            createApiTopic({ id: 'topic-b', name: 'Pinned topic', assistantId: 'assistant-1', orderKey: 'b' }),
            createApiTopic({
              id: 'topic-e',
              name: 'Unknown topic',
              assistantId: 'missing-assistant',
              orderKey: 'e'
            })
          ]
        }
      ],
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      hasNext: false,
      loadNext: vi.fn(),
      refresh: vi.fn(),
      reset: vi.fn(),
      mutate: vi.fn()
    })

    renderTopicList()

    await dragRow({ source: 'item:topic-a', target: 'item:topic-b', side: 'after' })
    await dragRow({ source: 'item:topic-a', target: 'item:topic-e', side: 'after' })

    expect(topicDataMocks.moveTopic).not.toHaveBeenCalled()
  })

  it('offers error details when the topic list fails to load', () => {
    const assistantTopicsSource = createAssistantTopicsSource([])
    Object.assign(assistantTopicsSource, { error: new Error('topics unavailable') })

    renderTopicList({ assistantTopicsSource })

    expect(screen.getByText('error.boundary.default.message')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'common.detail' })).toBeInTheDocument()
  })

  it('offers a retry entry point when a background refresh fails behind a served list', () => {
    const assistantTopicsSource = createAssistantTopicsSource(createTopicPageItems(3))
    Object.assign(assistantTopicsSource, { refreshError: new Error('refresh failed') })

    renderTopicList({ assistantTopicsSource })

    // The stale list stays on screen; the failure gets its own non-destructive strip.
    expect(getTopicRow('Topic 1')).not.toBeNull()
    const retryButton = screen.getByRole('button', { name: 'common.retry' })

    fireEvent.click(retryButton)

    expect(assistantTopicsSource.refetch).toHaveBeenCalled()
  })

  describe('custom groups', () => {
    const TOPIC_GROUP_A = {
      id: 'topic-group-a',
      entityType: 'topic' as const,
      name: 'Focus Group',
      orderKey: 'a0',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    }
    const TOPIC_GROUP_B = {
      id: 'topic-group-b',
      entityType: 'topic' as const,
      name: 'Later Group',
      orderKey: 'a1',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    }

    it.each(['time', 'assistant'] as const)(
      'renders custom groups (including empty ones) below Pinned and above regular groups exclusively in %s mode',
      (mode) => {
        MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, mode)
        groupReorderMocks.topicGroups = [TOPIC_GROUP_A, TOPIC_GROUP_B]
        mockUseInfiniteQuery.mockReturnValue({
          pages: [
            {
              items: [
                createApiTopic({
                  id: 'topic-b',
                  name: 'Beta pinned',
                  assistantId: 'assistant-1',
                  groupId: TOPIC_GROUP_A.id,
                  orderKey: 'a0'
                }),
                createApiTopic({
                  id: 'topic-grouped',
                  name: 'Grouped topic',
                  assistantId: 'assistant-1',
                  groupId: TOPIC_GROUP_A.id,
                  orderKey: 'a1'
                }),
                createApiTopic({
                  id: 'topic-regular',
                  name: 'Regular topic',
                  assistantId: 'assistant-1',
                  orderKey: 'a2'
                })
              ]
            }
          ],
          isLoading: false,
          isRefreshing: false,
          error: undefined,
          hasNext: false,
          loadNext: vi.fn(),
          refresh: vi.fn(),
          reset: vi.fn(),
          mutate: vi.fn()
        })

        renderTopicList()

        const pinnedItem = getByRowText('Beta pinned')
        const focusHeader = screen.getByRole('button', { name: 'Focus Group' })
        const groupedItem = getByRowText('Grouped topic')
        const emptyHeader = screen.getByRole('button', { name: 'Later Group' })
        const regularItem = getByRowText('Regular topic')

        expect(pinnedItem.compareDocumentPosition(focusHeader) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
        expect(focusHeader.compareDocumentPosition(groupedItem) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
        expect(groupedItem.compareDocumentPosition(emptyHeader) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
        expect(emptyHeader.compareDocumentPosition(regularItem) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
        expect(
          screen.getAllByTestId('topic-list-row').filter((row) => row.textContent?.includes('Grouped topic'))
        ).toHaveLength(1)
      }
    )

    it('keeps custom group rename open on invalid input and write failure, then saves on retry', async () => {
      const user = userEvent.setup()
      const groupId = '103e4567-e89b-42d3-a456-426614174000'
      MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'time')
      groupReorderMocks.topicGroups = [{ ...TOPIC_GROUP_A, id: groupId }]
      renderTopicList()

      const groupHeader = screen
        .getAllByRole('button', { name: 'Focus Group' })
        .find((element) => element.hasAttribute('aria-expanded'))!
        .closest('div')!
      await user.click(within(groupHeader).getByRole('button', { name: 'More' }))
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }))
      const dialog = await screen.findByRole('dialog', { name: 'Rename Group' })
      const input = within(dialog).getByRole('textbox')
      const save = within(dialog).getByRole('button', { name: 'Save' })
      const validName = 'A'.repeat(64)
      const longName = validName + 'A'
      await user.clear(input)
      await user.paste(longName)
      await user.click(save)
      expect(groupReorderMocks.updateGroup).toHaveBeenCalledTimes(0)
      await user.click(save)
      expect(groupReorderMocks.updateGroup).toHaveBeenCalledTimes(0)
      await user.click(input)
      await user.keyboard('{Enter}')

      expect(groupReorderMocks.updateGroup).toHaveBeenCalledTimes(0)
      expect(dialog).toBeInTheDocument()
      expect(input).toHaveValue(longName)
      expect(within(dialog).getByRole('alert')).toHaveTextContent('Group name must be 64 characters or fewer')
      expect(toast.error).not.toHaveBeenCalled()

      groupReorderMocks.updateGroup.mockRejectedValueOnce(new Error(`Validation failed in PATCH /groups/${groupId}`))
      await user.keyboard('{End}{Backspace}')
      await user.click(save)

      const request = { params: { id: groupId }, body: { name: validName } }
      expect(groupReorderMocks.updateGroup).toHaveBeenCalledExactlyOnceWith(request)
      expect(toast.error).toHaveBeenCalledExactlyOnceWith('Failed to rename group')
      expect(dialog).toBeInTheDocument()
      expect(input).toHaveValue(validName)
      expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument()

      await user.click(save)

      expect(groupReorderMocks.updateGroup).toHaveBeenNthCalledWith(2, request)
      await waitFor(() => expect(dialog).not.toBeInTheDocument())
    })

    it('creates, renames, deletes custom groups, and moves topics via context menu', async () => {
      const user = userEvent.setup()
      MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'time')
      groupReorderMocks.topicGroups = [TOPIC_GROUP_A]
      mockUseInfiniteQuery.mockReturnValue({
        pages: [
          {
            items: [
              createApiTopic({
                id: 'topic-grouped',
                name: 'Grouped topic',
                assistantId: 'assistant-1',
                groupId: TOPIC_GROUP_A.id,
                orderKey: 'a0'
              }),
              createApiTopic({
                id: 'topic-regular',
                name: 'Regular topic',
                assistantId: 'assistant-1',
                orderKey: 'a1'
              })
            ]
          }
        ],
        isLoading: false,
        isRefreshing: false,
        error: undefined,
        hasNext: false,
        loadNext: vi.fn(),
        refresh: vi.fn(),
        reset: vi.fn(),
        mutate: vi.fn()
      })

      renderTopicList()

      // Create via List options menu
      await user.click(screen.getByRole('button', { name: 'List options' }))
      fireEvent.click(await screen.findByRole('menuitem', { name: 'New Group' }))
      const createDialog = await screen.findByRole('dialog')
      const createInput = within(createDialog).getByRole('textbox')
      fireEvent.change(createInput, { target: { value: 'Ideas' } })
      fireEvent.submit(createInput.closest('form')!)
      await waitFor(() =>
        expect(groupReorderMocks.createGroup).toHaveBeenCalledWith({
          body: { entityType: 'topic', name: 'Ideas' }
        })
      )
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

      // Rename custom group from header More menu
      const customGroupHeader = screen
        .getAllByRole('button', { name: 'Focus Group' })
        .find((el) => el.hasAttribute('aria-expanded'))!
        .closest('div')!
      await user.click(within(customGroupHeader).getByRole('button', { name: 'More' }))
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }))
      const renameDialog = await screen.findByRole('dialog')
      const renameInput = within(renameDialog).getByRole('textbox')
      await waitFor(() => expect(renameInput).toHaveValue('Focus Group'))
      fireEvent.change(renameInput, { target: { value: 'Renamed Focus' } })
      fireEvent.submit(renameInput.closest('form')!)
      await waitFor(() =>
        expect(groupReorderMocks.updateGroup).toHaveBeenCalledWith({
          params: { id: TOPIC_GROUP_A.id },
          body: { name: 'Renamed Focus' }
        })
      )
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

      // Delete custom group from header More menu
      await user.click(within(customGroupHeader).getByRole('button', { name: 'More' }))
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete Group' }))
      await waitFor(() => {
        expect(confirmActionShow).toHaveBeenCalledWith(
          expect.objectContaining({
            content: 'Conversations in "Focus Group" will be preserved and returned to their default group.'
          })
        )
        expect(groupReorderMocks.deleteGroup).toHaveBeenCalledWith({
          params: { id: TOPIC_GROUP_A.id }
        })
      })
      await waitFor(() => expect(toast.success).toHaveBeenLastCalledWith('Deleted'))

      // Context menu Move to Group on regular topic + Remove from Group on grouped topic + New Group
      fireEvent.contextMenu(getByRowText('Regular topic'))
      const regularMenu = getByRowText('Regular topic').closest('[data-testid="context-menu"]')
      const regularMenuContent = regularMenu?.querySelector('[data-testid="context-menu-content"]') as HTMLElement
      fireEvent.click(within(regularMenuContent).getByText('Focus Group'))
      await waitFor(() =>
        expect(topicDataMocks.updateTopic).toHaveBeenCalledWith('topic-regular', { groupId: TOPIC_GROUP_A.id })
      )

      fireEvent.contextMenu(getByRowText('Grouped topic'))
      const groupedMenu = getByRowText('Grouped topic').closest('[data-testid="context-menu"]')
      const groupedMenuContent = groupedMenu?.querySelector('[data-testid="context-menu-content"]') as HTMLElement
      fireEvent.click(within(groupedMenuContent).getByText('Remove from Group'))
      await waitFor(() => expect(topicDataMocks.updateTopic).toHaveBeenCalledWith('topic-grouped', { groupId: null }))

      // Context menu New Group creates group then assigns topic
      groupReorderMocks.createGroup.mockResolvedValueOnce({
        ...TOPIC_GROUP_B,
        id: 'created-topic-group',
        name: 'Sprint Group'
      })
      fireEvent.contextMenu(getByRowText('Regular topic'))
      const createSubMenuContent = getByRowText('Regular topic')
        .closest('[data-testid="context-menu"]')
        ?.querySelector('[data-testid="context-menu-content"]') as HTMLElement
      fireEvent.click(within(createSubMenuContent).getByText('New Group'))
      const assignDialog = await screen.findByRole('dialog')
      const assignInput = within(assignDialog).getByRole('textbox')
      await user.clear(assignInput)
      await user.type(assignInput, 'Sprint Group')
      fireEvent.submit(assignInput.closest('form')!)
      await waitFor(() =>
        expect(topicDataMocks.updateTopic).toHaveBeenCalledWith('topic-regular', { groupId: 'created-topic-group' })
      )
    })

    it('supports custom group item DnD, empty custom group drops, header reorder, and time-mode pinned reorder', async () => {
      MockUsePreferenceUtils.setMultiplePreferenceValues({
        'topic.tab.display_mode': 'time',
        'chat.topics.sort': { by: 'lastActivityAt', direction: 'desc' }
      })
      groupReorderMocks.topicGroups = [TOPIC_GROUP_A, TOPIC_GROUP_B]
      const nowIso = new Date(2026, 0, 3, 10).toISOString()
      const earlierIso = new Date(2025, 11, 1, 10).toISOString()

      const baseQueryImpl = mockUseQuery.getMockImplementation()
      mockUseQuery.mockImplementation((path, options) => {
        if (path === '/pins' && options?.query?.entityType === 'topic') {
          return {
            data: [
              { id: 'pin-1', entityId: 'topic-pin-1', entityType: 'topic', orderKey: 'a0' },
              { id: 'pin-2', entityId: 'topic-pin-2', entityType: 'topic', orderKey: 'a1' }
            ],
            isLoading: false,
            isRefreshing: false,
            error: undefined,
            refetch: vi.fn().mockResolvedValue(undefined),
            mutate: vi.fn().mockResolvedValue(undefined)
          }
        }
        return baseQueryImpl!(path, options)
      })

      // Custom A -> Custom B (when Group B has an item)
      mockUseInfiniteQuery.mockReturnValue({
        pages: [
          {
            items: [
              createApiTopic({
                id: 'topic-a1',
                name: 'Custom A1',
                assistantId: 'assistant-1',
                groupId: TOPIC_GROUP_A.id,
                lastActivityAt: nowIso,
                orderKey: 'a0'
              }),
              createApiTopic({
                id: 'topic-b1',
                name: 'Custom B1',
                assistantId: 'assistant-1',
                groupId: TOPIC_GROUP_B.id,
                lastActivityAt: nowIso,
                orderKey: 'a1'
              }),
              createApiTopic({
                id: 'topic-reg',
                name: 'Regular Topic',
                assistantId: 'assistant-1',
                lastActivityAt: nowIso,
                orderKey: 'a2'
              }),
              createApiTopic({
                id: 'topic-earlier-sep',
                name: 'Earlier Sep',
                assistantId: 'assistant-1',
                lastActivityAt: earlierIso,
                orderKey: 'a3'
              })
            ]
          }
        ],
        isLoading: false,
        isRefreshing: false,
        error: undefined,
        hasNext: false,
        loadNext: vi.fn(),
        refresh: vi.fn(),
        reset: vi.fn(),
        mutate: vi.fn()
      })

      const view = renderTopicList()

      // Custom A1 -> Custom B1
      await dragRow({
        source: 'item:topic-a1',
        target: 'item:topic-b1',
        side: 'after'
      })
      await waitFor(() =>
        expect(topicDataMocks.moveTopic).toHaveBeenCalledWith('topic-a1', {
          assistantId: undefined,
          groupId: TOPIC_GROUP_B.id,
          anchor: { after: 'topic-b1' }
        })
      )
      view.unmount()
      topicDataMocks.moveTopic.mockClear()

      // Re-mount cleanly so optimistic move from the previous mock call doesn't linger
      const view2 = renderTopicList()

      // Custom A1 -> Regular item (clears groupId: null)
      await dragRow({
        source: 'item:topic-a1',
        target: 'item:topic-reg',
        side: 'before'
      })
      await waitFor(() =>
        expect(topicDataMocks.moveTopic).toHaveBeenCalledWith('topic-a1', {
          assistantId: undefined,
          groupId: null,
          anchor: { before: 'topic-reg' }
        })
      )

      // Custom group header reorder
      await dragRow({
        source: `group:topic:custom:${TOPIC_GROUP_A.id}`,
        target: `group:topic:custom:${TOPIC_GROUP_B.id}`,
        side: 'after'
      })
      await waitFor(() =>
        expect(groupReorderMocks.reorderGroup).toHaveBeenCalledWith(TOPIC_GROUP_A.id, { after: TOPIC_GROUP_B.id })
      )
      view2.unmount()
      topicDataMocks.moveTopic.mockClear()

      // Regular -> empty custom group B & Pinned <-> pinned reorder in time mode despite lastActivityAt sort
      mockUseInfiniteQuery.mockReturnValue({
        pages: [
          {
            items: [
              createApiTopic({
                id: 'topic-pin-1',
                name: 'Pinned One',
                assistantId: 'assistant-1',
                lastActivityAt: nowIso,
                orderKey: 'a0'
              }),
              createApiTopic({
                id: 'topic-pin-2',
                name: 'Pinned Two',
                assistantId: 'assistant-1',
                lastActivityAt: nowIso,
                orderKey: 'a1'
              }),
              createApiTopic({
                id: 'topic-reg',
                name: 'Regular Topic',
                assistantId: 'assistant-1',
                lastActivityAt: nowIso,
                orderKey: 'a2'
              }),
              createApiTopic({
                id: 'topic-earlier-sep',
                name: 'Earlier Sep',
                assistantId: 'assistant-1',
                lastActivityAt: earlierIso,
                orderKey: 'a3'
              })
            ]
          }
        ],
        isLoading: false,
        isRefreshing: false,
        error: undefined,
        hasNext: false,
        loadNext: vi.fn(),
        refresh: vi.fn(),
        reset: vi.fn(),
        mutate: vi.fn()
      })

      renderTopicList()

      // Regular -> empty custom group B
      await dragRow({
        source: 'item:topic-reg',
        target: `group:topic:custom:${TOPIC_GROUP_B.id}`,
        side: 'after'
      })
      await waitFor(() =>
        expect(topicDataMocks.moveTopic).toHaveBeenCalledWith('topic-reg', {
          assistantId: undefined,
          groupId: TOPIC_GROUP_B.id,
          anchor: { position: 'last' }
        })
      )

      // Pinned <-> pinned reorder in time mode despite lastActivityAt sort
      await dragRow({
        source: 'item:topic-pin-1',
        target: 'item:topic-pin-2',
        side: 'after'
      })
      await waitFor(() =>
        expect(pinMutationMocks.reorderPin).toHaveBeenCalledWith({
          params: { id: 'pin-1' },
          body: { after: 'pin-2' }
        })
      )
    })

    it('preserves collapsed custom group state when switching from time back to assistant view', async () => {
      const user = userEvent.setup()
      MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'assistant')
      groupReorderMocks.topicGroups = [TOPIC_GROUP_A]
      mockUseInfiniteQuery.mockReturnValue({
        pages: [
          {
            items: [
              createApiTopic({
                id: 'topic-a1',
                name: 'Custom A1',
                assistantId: 'assistant-1',
                groupId: TOPIC_GROUP_A.id,
                orderKey: 'a0'
              }),
              createApiTopic({
                id: 'topic-reg',
                name: 'Regular Topic',
                assistantId: 'assistant-1',
                orderKey: 'a1'
              })
            ]
          }
        ],
        isLoading: false,
        isRefreshing: false,
        error: undefined,
        hasNext: false,
        loadNext: vi.fn(),
        refresh: vi.fn(),
        reset: vi.fn(),
        mutate: vi.fn()
      })

      renderTopicList({
        activeTopic: createRendererTopic({ id: 'topic-reg', name: 'Regular Topic', assistantId: 'assistant-1' })
      })

      const focusBtn = screen.getByRole('button', { name: 'Focus Group' })
      expect(focusBtn).toHaveAttribute('aria-expanded', 'true')
      fireEvent.click(focusBtn)
      expect(getTopicGroupExpansionCache().assistant).toContain(`topic:custom:${TOPIC_GROUP_A.id}`)

      await user.click(screen.getByRole('button', { name: 'List options' }))
      await user.hover(await screen.findByRole('menuitem', { name: /Group by/ }))
      fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Time' }))

      await user.click(screen.getByRole('button', { name: 'List options' }))
      await user.hover(await screen.findByRole('menuitem', { name: /Group by/ }))
      fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Assistant' }))

      expect(getTopicGroupExpansionCache().assistant).toContain(`topic:custom:${TOPIC_GROUP_A.id}`)
    })

    it('rejects dropping a custom-group topic into a mismatched time bucket while allowing its own resolved bucket', async () => {
      MockUsePreferenceUtils.setMultiplePreferenceValues({
        'topic.tab.display_mode': 'time',
        'chat.topics.sort': { by: 'lastActivityAt', direction: 'desc' }
      })
      groupReorderMocks.topicGroups = [TOPIC_GROUP_A]
      const nowIso = new Date().toISOString()
      const earlierIso = new Date(2025, 1, 1, 10).toISOString()

      mockUseInfiniteQuery.mockReturnValue({
        pages: [
          {
            items: [
              createApiTopic({
                id: 'topic-today-custom',
                name: 'Today Custom',
                assistantId: 'assistant-1',
                groupId: TOPIC_GROUP_A.id,
                lastActivityAt: nowIso,
                orderKey: 'a0'
              }),
              createApiTopic({
                id: 'topic-today-reg',
                name: 'Today Regular',
                assistantId: 'assistant-1',
                lastActivityAt: nowIso,
                orderKey: 'a1'
              }),
              createApiTopic({
                id: 'topic-earlier-reg',
                name: 'Earlier Regular',
                assistantId: 'assistant-1',
                lastActivityAt: earlierIso,
                orderKey: 'a2'
              })
            ]
          }
        ],
        isLoading: false,
        isRefreshing: false,
        error: undefined,
        hasNext: false,
        loadNext: vi.fn(),
        refresh: vi.fn(),
        reset: vi.fn(),
        mutate: vi.fn()
      })

      renderTopicList()

      await dragRow({
        source: 'item:topic-today-custom',
        target: 'item:topic-earlier-reg',
        side: 'before'
      })
      expect(topicDataMocks.moveTopic).not.toHaveBeenCalled()

      await dragRow({
        source: 'item:topic-today-custom',
        target: 'item:topic-today-reg',
        side: 'after'
      })
      await waitFor(() =>
        expect(topicDataMocks.moveTopic).toHaveBeenCalledWith('topic-today-custom', {
          assistantId: undefined,
          groupId: null,
          anchor: { after: 'topic-today-reg' }
        })
      )
    })

    it('keeps topics visible when the custom groups query errors and retries groups on Retry', () => {
      MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'time')
      const refetchGroups = vi.fn().mockResolvedValue(undefined)
      const baseQueryImpl = mockUseQuery.getMockImplementation()
      mockUseQuery.mockImplementation((path, options) => {
        if (path === '/groups' && options?.query?.entityType === 'topic') {
          return {
            data: [],
            isLoading: false,
            isRefreshing: false,
            error: new Error('groups failed'),
            refetch: refetchGroups,
            mutate: vi.fn().mockResolvedValue(undefined)
          }
        }
        return baseQueryImpl!(path, options)
      })
      mockUseInfiniteQuery.mockReturnValue({
        pages: [{ items: [createApiTopic({ id: 'topic-1', name: 'Visible Topic', assistantId: 'assistant-1' })] }],
        isLoading: false,
        isRefreshing: false,
        error: undefined,
        hasNext: false,
        loadNext: vi.fn(),
        refresh: vi.fn(),
        reset: vi.fn(),
        mutate: vi.fn()
      })

      renderTopicList()

      expect(getByRowText('Visible Topic')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'common.retry' }))
      expect(refetchGroups).toHaveBeenCalled()
    })

    it('omits empty custom group headers in an empty filtered right panel', () => {
      groupReorderMocks.topicGroups = [TOPIC_GROUP_A]
      mockUseInfiniteQuery.mockReturnValue({
        pages: [
          {
            items: [
              createApiTopic({
                id: 'topic-1',
                name: 'Assistant 1 Custom',
                assistantId: 'assistant-1',
                groupId: TOPIC_GROUP_A.id
              })
            ]
          }
        ],
        isLoading: false,
        isRefreshing: false,
        error: undefined,
        hasNext: false,
        loadNext: vi.fn(),
        refresh: vi.fn(),
        reset: vi.fn(),
        mutate: vi.fn()
      })

      renderTopicList({ assistantIdFilter: 'assistant-2', presentation: 'right-panel' })

      expect(screen.queryByRole('button', { name: 'Focus Group' })).not.toBeInTheDocument()
      expect(screen.getByText('No conversations')).toBeInTheDocument()
    })

    it('warns instead of showing Saved when New Group creates the group but topic assignment fails', async () => {
      const user = userEvent.setup()
      MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode' as never, 'time')
      mockUseInfiniteQuery.mockReturnValue({
        pages: [
          { items: [createApiTopic({ id: 'topic-regular', name: 'Regular topic', assistantId: 'assistant-1' })] }
        ],
        isLoading: false,
        isRefreshing: false,
        error: undefined,
        hasNext: false,
        loadNext: vi.fn(),
        refresh: vi.fn(),
        reset: vi.fn(),
        mutate: vi.fn()
      })
      groupReorderMocks.createGroup.mockResolvedValueOnce({
        ...TOPIC_GROUP_B,
        id: 'created-topic-group',
        name: 'Sprint Group'
      })
      topicDataMocks.updateTopic.mockRejectedValueOnce(new Error('assign failed'))

      renderTopicList()

      fireEvent.contextMenu(getByRowText('Regular topic'))
      const menuContent = getByRowText('Regular topic')
        .closest('[data-testid="context-menu"]')
        ?.querySelector('[data-testid="context-menu-content"]') as HTMLElement
      fireEvent.click(within(menuContent).getByText('New Group'))
      const dialog = await screen.findByRole('dialog')
      const input = within(dialog).getByRole('textbox')
      await user.type(input, 'Sprint Group')
      fireEvent.submit(input.closest('form')!)

      await waitFor(() => expect(toast.warning).toHaveBeenCalledWith('Group "Sprint Group" created, assign failed'))
      expect(toast.success).not.toHaveBeenCalledWith('Saved')
    })
  })
})
