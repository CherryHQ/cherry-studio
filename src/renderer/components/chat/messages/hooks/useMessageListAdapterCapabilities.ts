import type { ErrorDetailContentProps } from '@renderer/components/ErrorDetailModal'
import type { ExportMessagesToObsidian } from '@renderer/types/messageExport'
import type { MessagePartRows } from '@renderer/utils/message/messagePartRows'
import type { DoctorSubjectRef } from '@shared/types/doctor'

import type {
  MessageListActions,
  MessageListItem,
  MessageListSelectAllPagination,
  MessageStreamingLayers
} from '../types'
import { useMessageActivityState } from './useMessageActivityState'
import { useMessageErrorActions } from './useMessageErrorActions'
import { useMessageExportActions } from './useMessageExportActions'
import { useMessageHeaderCapabilities } from './useMessageHeaderCapabilities'
import { useMessageLeafCapabilities } from './useMessageLeafCapabilities'
import { useMessageListRenderConfig } from './useMessageListRenderConfig'
import { useMessageMenuConfig } from './useMessageMenuConfig'
import { useMessageSelectionController } from './useMessageSelectionController'
import { useMessageUiStateCache } from './useMessageUiStateCache'

interface UseMessageListAdapterCapabilitiesOptions {
  topicId: string
  topicName: string
  exportToObsidian: ExportMessagesToObsidian
  messages: MessageListItem[]
  partsByMessageId: MessagePartRows
  streamingLayers?: MessageStreamingLayers
  deleteMessage?: MessageListActions['deleteMessage']
  canDeleteMessage?: Parameters<typeof useMessageSelectionController>[0]['canDeleteMessage']
  diagnosticReport?: ErrorDetailContentProps['diagnosticReport']
  errorSource: 'agent' | 'chat'
  getDoctorSubject: (message: MessageListItem) => DoctorSubjectRef | undefined
  /** Load-all pagination handle for select-all; absent = fully loaded. */
  selectAllPagination?: MessageListSelectAllPagination
}

/**
 * Shared message-list adapter wiring. Domain adapters inject their own data,
 * mutations, and persistence; this hook assembles the common UI capabilities,
 * including the export/copy feed into the selection controller.
 */
export function useMessageListAdapterCapabilities({
  topicId,
  topicName,
  exportToObsidian,
  messages,
  partsByMessageId,
  streamingLayers,
  deleteMessage,
  canDeleteMessage,
  diagnosticReport,
  errorSource,
  getDoctorSubject,
  selectAllPagination
}: UseMessageListAdapterCapabilitiesOptions) {
  const messageActivity = useMessageActivityState(topicId)
  const { renderConfig, updateRenderConfig } = useMessageListRenderConfig()
  const menuConfig = useMessageMenuConfig()
  const exportActions = useMessageExportActions({ topicName, exportToObsidian })
  const leafCapabilities = useMessageLeafCapabilities({ partsByMessageId, streamingLayers })
  const headerCapabilities = useMessageHeaderCapabilities()
  const messageUiStateCache = useMessageUiStateCache()
  const errorActions = useMessageErrorActions({ diagnosticReport, errorSource, getDoctorSubject })
  const selectionController = useMessageSelectionController({
    topicId,
    exportMessages: exportActions.exportMessages,
    messages,
    multiModelMessageStyle: renderConfig.multiModelMessageStyle,
    partsByMessageId,
    deleteMessage,
    canDeleteMessage,
    saveTextFile: exportActions.saveTextFile,
    copyRichContent: leafCapabilities.copyRichContent,
    selectAllPagination
  })

  return {
    errorActions,
    exportActions,
    getMessageActivityState: messageActivity.getMessageActivityState,
    messageActivityStore: messageActivity.store,
    headerCapabilities,
    leafCapabilities,
    menuConfig,
    messageUiStateCache,
    renderConfig,
    selectionController,
    updateRenderConfig
  }
}
