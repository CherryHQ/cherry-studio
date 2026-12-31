import { Check } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  ColFlex,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Flex,
  HelpTooltip,
  Label
} from '@cherrystudio/ui'
import { preferenceService } from '@data/PreferenceService'
import { loggerService } from '@logger'
import { KnowledgeBaseSelector } from '@renderer/components/KnowledgeBaseSelector'
import CustomTag from '@renderer/components/tags/CustomTag'
import { useKnowledgeBases } from '@renderer/hooks/useKnowledgeBase'
import { useAddKnowledgeItems } from '@renderer/hooks/useKnowledgeItems'
import { useReadNoteForExport } from '@renderer/hooks/useNote'
import { toastAppError } from '@renderer/services/AppErrorDetailService'
import { getMessageTitle } from '@renderer/services/ExportService'
import {
  analyzeMessagesContent,
  analyzeTopicContent,
  processMessagesContent,
  processTopicContent
} from '@renderer/services/knowledgeContent'
import { createPopup, type PopupInjectedProps } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import type { ExportableMessage } from '@renderer/types/messageExport'
import type { NotesTreeNode } from '@renderer/types/note'
import type { Topic } from '@renderer/types/topic'
import type { ContentType, MessageContentStats, TopicContentStats } from '@renderer/utils/knowledge'
import { analyzeMessageContent, CONTENT_TYPES, processMessageContent } from '@renderer/utils/knowledge'
import {
  resolveKnowledgeFileBatch,
  resolveKnowledgeFileMetadataEntryData,
  selectKnowledgeFileBatchOutcome
} from '@renderer/utils/knowledgeFileEntry'
import type { KnowledgeAddItemInput } from '@shared/data/types/knowledge'

const logger = loggerService.withContext('SaveToKnowledgePopup')

// Base Content Type Config
const CONTENT_TYPE_CONFIG = {
  [CONTENT_TYPES.TEXT]: {
    label: 'chat.save.knowledge.content.maintext.title',
    description: 'chat.save.knowledge.content.maintext.description',
    topicDescription: 'chat.save.topic.knowledge.content.maintext.description'
  },
  [CONTENT_TYPES.CODE]: {
    label: 'chat.save.knowledge.content.code.title',
    description: 'chat.save.knowledge.content.code.description'
  },
  [CONTENT_TYPES.THINKING]: {
    label: 'chat.save.knowledge.content.thinking.title',
    description: 'chat.save.knowledge.content.thinking.description'
  },
  [CONTENT_TYPES.TOOL_USE]: {
    label: 'chat.save.knowledge.content.tool_use.title',
    description: 'chat.save.knowledge.content.tool_use.description'
  },
  [CONTENT_TYPES.CITATION]: {
    label: 'chat.save.knowledge.content.citation.title',
    description: 'chat.save.knowledge.content.citation.description'
  },
  [CONTENT_TYPES.TRANSLATION]: {
    label: 'chat.save.knowledge.content.translation.title',
    description: 'chat.save.knowledge.content.translation.description'
  },
  [CONTENT_TYPES.ERROR]: {
    label: 'chat.save.knowledge.content.error.title',
    description: 'chat.save.knowledge.content.error.description'
  },
  [CONTENT_TYPES.FILE]: {
    label: 'chat.save.knowledge.content.file.title',
    description: 'chat.save.knowledge.content.file.description'
  }
} as const

// Tag 颜色常量
const TAG_COLORS = {
  SELECTED: '#008001',
  UNSELECTED: '#8c8c8c'
} as const

type ContentStats = MessageContentStats | TopicContentStats

interface ContentTypeOption {
  type: ContentType
  count: number
  enabled: boolean
  label: string
  description: string
}

type ContentSource =
  | { type: 'message'; data: ExportableMessage }
  | { type: 'messages'; data: { title: string; messages: ExportableMessage[] } }
  | { type: 'topic'; data: Topic }
  | { type: 'note'; data: NotesTreeNode }

interface ShowParams {
  dialogTitle?: string
  source: ContentSource
  sourceTitle?: string
}

interface SaveResult {
  success: boolean
  savedCount: number
}

type Props = ShowParams & PopupInjectedProps<SaveResult | null>

const getNoteSource = async (source: ContentSource, fallbackConversationTitle: string, sourceTitle?: string) => {
  const trimmedSourceTitle = sourceTitle?.trim()

  if (trimmedSourceTitle) {
    return trimmedSourceTitle
  }

  if (source.type === 'note') {
    return source.data.name.trim() || source.data.id
  }

  if (source.type === 'topic') {
    return source.data.name.trim() || source.data.id
  }

  if (source.type === 'messages') {
    return source.data.title.trim() || fallbackConversationTitle
  }

  return getMessageTitle(source.data)
}

/** Authored save checks. The name keeps them distinct from IO failures in the catch. */
class KnowledgeSaveValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'KnowledgeSaveValidationError'
  }
}

const PopupContainer: React.FC<Props> = ({ dialogTitle, source, sourceTitle, open, resolve }) => {
  const [loading, setLoading] = useState(false)
  const [analysisLoading, setAnalysisLoading] = useState(true)
  const [selectedBaseId, setSelectedBaseId] = useState<string>()
  const [selectedTypes, setSelectedTypes] = useState<ContentType[]>([])
  const [hasInitialized, setHasInitialized] = useState(false)
  const [contentStats, setContentStats] = useState<ContentStats | null>(null)
  const [lastUsedBaseId, setLastUsedBaseId] = useState<string | null>(null)
  const [lastUsedLoaded, setLastUsedLoaded] = useState(false)
  const { bases } = useKnowledgeBases()
  const { submit: submitKnowledgeItems } = useAddKnowledgeItems(selectedBaseId || '')
  const { t } = useTranslation()
  const readNote = useReadNoteForExport()

  const isTopicMode = source?.type === 'topic'
  const isMessagesMode = source?.type === 'messages'
  const isConversationMode = isTopicMode || isMessagesMode
  const isNoteMode = source?.type === 'note'

  // 异步分析内容统计
  useEffect(() => {
    const analyze = async () => {
      if (isNoteMode) {
        setAnalysisLoading(false)
        return
      }

      setAnalysisLoading(true)
      setContentStats(null)
      try {
        const stats = isTopicMode
          ? await analyzeTopicContent(source?.data)
          : isMessagesMode
            ? analyzeMessagesContent(source?.data.messages)
            : analyzeMessageContent(source?.data)
        setContentStats(stats)
      } catch (error) {
        logger.error('analyze content failed:', error as Error)
        setContentStats({
          text: 0,
          code: 0,
          thinking: 0,
          images: 0,
          files: 0,
          tools: 0,
          citations: 0,
          translations: 0,
          errors: 0,
          ...(isConversationMode && { messages: 0 })
        })
      } finally {
        setAnalysisLoading(false)
      }
    }
    void analyze()
  }, [source, isTopicMode, isMessagesMode, isConversationMode, isNoteMode])

  // 生成内容类型选项
  const contentTypeOptions: ContentTypeOption[] = useMemo(() => {
    if (!contentStats || isNoteMode) return []

    return Object.entries(CONTENT_TYPE_CONFIG)
      .map(([type, config]) => {
        const contentType = type as ContentType
        const count = contentStats[contentType] || 0
        const descriptionKey =
          isConversationMode && 'topicDescription' in config && config.topicDescription
            ? config.topicDescription
            : config.description
        return {
          type: contentType,
          count,
          enabled: count > 0,
          label: t(config.label),
          description: t(descriptionKey)
        }
      })
      .filter((option) => option.enabled)
  }, [contentStats, t, isConversationMode, isNoteMode])

  // 知识库选项
  const knowledgeBaseOptions = useMemo(
    () =>
      bases.map((base) => ({
        label: base.name,
        value: base.id,
        disabled: base.status !== 'completed'
      })),
    [bases]
  )

  // 表单状态
  const formState = useMemo(() => {
    const hasValidBase = selectedBaseId && bases.find((base) => base.id === selectedBaseId)?.status === 'completed'
    const hasContent = isNoteMode || contentTypeOptions.length > 0

    const canSubmit = hasValidBase && (isNoteMode || (selectedTypes.length > 0 && hasContent))

    const selectedCount = isNoteMode
      ? 1
      : contentTypeOptions
          .filter((option) => selectedTypes.includes(option.type))
          .reduce((sum, option) => sum + option.count, 0)

    return {
      hasValidBase,
      hasContent,
      canSubmit,
      selectedCount,
      hasNoSelection: !isNoteMode && selectedTypes.length === 0 && hasContent
    }
  }, [selectedBaseId, bases, contentTypeOptions, selectedTypes, isNoteMode])

  // Prefer the last-used base once the stored preference arrives; fall back to
  // the first available one when it is missing or no longer usable.
  useEffect(() => {
    let cancelled = false
    preferenceService
      .get('chat.save.knowledge.last_base_id')
      .then((value) => {
        if (!cancelled) {
          setLastUsedBaseId(value ?? null)
          setLastUsedLoaded(true)
        }
      })
      .catch((error) => {
        logger.warn('Failed to load last-used knowledge base:', error as Error)
        if (!cancelled) {
          setLastUsedLoaded(true)
        }
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (selectedBaseId || !lastUsedLoaded) {
      return
    }
    const lastUsedBase = bases.find((base) => base.id === lastUsedBaseId && base.status === 'completed')
    const preferredBase = lastUsedBase ?? bases.find((base) => base.status === 'completed')
    if (preferredBase) {
      setSelectedBaseId(preferredBase.id)
    }
  }, [bases, selectedBaseId, lastUsedBaseId, lastUsedLoaded])

  // 默认选择所有可用内容类型
  useEffect(() => {
    if (!hasInitialized && contentTypeOptions.length > 0 && !isNoteMode) {
      setSelectedTypes(contentTypeOptions.map((option) => option.type))
      setHasInitialized(true)
    }
  }, [contentTypeOptions, hasInitialized, isNoteMode])

  // UI状态
  const uiState = useMemo(() => {
    if (analysisLoading) {
      return { type: 'loading', message: t('chat.save.topic.knowledge.loading') }
    }

    if (!formState.hasContent && !isNoteMode) {
      return {
        type: 'empty',
        message: t(
          isConversationMode ? 'chat.save.topic.knowledge.empty.no_content' : 'chat.save.knowledge.empty.no_content'
        )
      }
    }

    if (bases.length === 0) {
      return { type: 'empty', message: t('chat.save.knowledge.empty.no_knowledge_base') }
    }

    return { type: 'form' }
  }, [analysisLoading, formState.hasContent, bases.length, t, isConversationMode, isNoteMode])

  const handleContentTypeToggle = (type: ContentType) => {
    setSelectedTypes((prev) => (prev.includes(type) ? prev.filter((t) => t !== type) : [...prev, type]))
  }

  const onOk = async () => {
    if (!formState.canSubmit) return

    setLoading(true)
    let savedCount = 0

    try {
      // Validate knowledge base configuration before proceeding
      if (!selectedBaseId) {
        throw new KnowledgeSaveValidationError(t('chat.save.knowledge.error.no_base_selected'))
      }

      const selectedBase = bases.find((base) => base.id === selectedBaseId)
      if (!selectedBase) {
        throw new KnowledgeSaveValidationError(t('chat.save.knowledge.error.base_not_found'))
      }

      if (selectedBase.status !== 'completed') {
        throw new KnowledgeSaveValidationError(t('chat.save.knowledge.error.invalid_base'))
      }

      const items: KnowledgeAddItemInput[] = []
      const noteSource = await getNoteSource(source, t('chat.save.topic.knowledge.source_fallback'), sourceTitle)

      if (isNoteMode) {
        const note = source.data
        if (!note.externalPath) {
          throw new KnowledgeSaveValidationError(t('chat.save.knowledge.error.note_path_required'))
        }

        let content = ''
        try {
          content = await readNote(note.externalPath)
        } catch (error) {
          logger.error('Failed to read note file:', error as Error)
          toastAppError(t('chat.save.knowledge.error.note_read_failed'), error, {
            source: 'knowledge.save',
            operation: 'knowledge.note.read'
          })
          resolve({ success: false, savedCount: 0 })
          return
        }

        if (!content || content.trim() === '') {
          throw new KnowledgeSaveValidationError(t('chat.save.knowledge.error.note_empty'))
        }

        logger.debug('Note content loaded', { contentLength: content.length })
        items.push({
          type: 'note',
          data: {
            source: noteSource,
            content
          }
        })
        savedCount = 1
      } else {
        // 原有的消息或主题处理逻辑
        const result = isTopicMode
          ? await processTopicContent(source?.data, selectedTypes)
          : isMessagesMode
            ? await processMessagesContent(source.data.title, source.data.messages, selectedTypes)
            : await processMessageContent(source?.data, selectedTypes)

        logger.debug('Processed content', { contentLength: result.text.length, fileCount: result.files.length })
        if (result.text.trim() && selectedTypes.some((type) => type !== CONTENT_TYPES.FILE)) {
          items.push({
            type: 'note',
            data: {
              source: noteSource,
              content: result.text
            }
          })
          savedCount++
        }

        if (result.files.length > 0 && selectedTypes.includes(CONTENT_TYPES.FILE)) {
          const fileBatch = await resolveKnowledgeFileBatch(
            result.files,
            resolveKnowledgeFileMetadataEntryData,
            (file) => file.origin_name || file.name
          )
          const fileOutcome = selectKnowledgeFileBatchOutcome(fileBatch)
          if (fileOutcome.fatal !== undefined) {
            throw fileOutcome.fatal
          }

          if (fileOutcome.skipped.length > 0) {
            logger.warn('Failed to resolve some knowledge file entries', {
              failedCount: fileOutcome.skipped.length,
              totalCount: result.files.length,
              failedFiles: fileOutcome.skipped.map(({ index, source, reason }) => ({ index, source, reason }))
            })
            toast.warning(t('chat.save.knowledge.error.file_partial_failed', { count: fileOutcome.skipped.length }))
          }

          items.push(
            ...fileOutcome.resolved.map((data) => ({
              type: 'file' as const,
              data
            }))
          )
          savedCount += fileOutcome.resolved.length
        }
      }

      if (items.length === 0) {
        // Every selected entry was skipped (e.g. all referenced files are missing).
        // Nothing was saved, so report failure instead of a zero-item success;
        // the partial-failure warning above already tells the user why.
        resolve({ success: false, savedCount: 0 })
        return
      }

      await submitKnowledgeItems(items)
      // Only remember the base when the save actually produced knowledge items;
      // a zero-item save returns early above and is not remembered as the
      // last-used base.
      preferenceService.set('chat.save.knowledge.last_base_id', selectedBaseId).catch((error) => {
        logger.warn('Failed to persist last-used knowledge base:', error as Error)
      })

      resolve({ success: true, savedCount })
    } catch (error) {
      logger.error('save failed:', error as Error)
      const summary =
        error instanceof KnowledgeSaveValidationError
          ? error.message
          : t(
              isConversationMode
                ? 'chat.save.topic.knowledge.error.save_failed'
                : 'chat.save.knowledge.error.save_failed'
            )
      toastAppError(summary, error, { source: 'knowledge.save', operation: 'knowledge.save' })
      resolve({ success: false, savedCount: 0 })
    } finally {
      setLoading(false)
    }
  }

  const onCancel = () => {
    resolve(null)
  }

  const renderEmptyState = () => (
    <div className="flex min-h-[100px] items-center justify-center text-center">
      <span className="text-sm text-muted-foreground">{uiState.message}</span>
    </div>
  )

  const renderFormContent = () => (
    <div className="space-y-4">
      <div className="space-y-2">
        <Label>{t('chat.save.knowledge.select.base.title')}</Label>
        <KnowledgeBaseSelector
          aria-label={t('chat.save.knowledge.select.base.title')}
          emptyText={t('common.no_results')}
          invalid={!formState.hasValidBase && !!selectedBaseId}
          onChange={setSelectedBaseId}
          options={knowledgeBaseOptions}
          placeholder={t('chat.save.knowledge.select.base.placeholder')}
          searchPlaceholder={t('common.search')}
          value={selectedBaseId}
        />
        {!formState.hasValidBase && selectedBaseId && (
          <p className="text-xs text-destructive">{t('chat.save.knowledge.error.invalid_base')}</p>
        )}
      </div>

      {!isNoteMode && (
        <div className="space-y-2">
          <Label>
            {t(
              isConversationMode
                ? 'chat.save.topic.knowledge.select.content.label'
                : 'chat.save.knowledge.select.content.title'
            )}
          </Label>
          <ColFlex className="gap-2">
            {contentTypeOptions.map((option) => (
              <button
                key={option.type}
                type="button"
                className="flex w-full cursor-pointer items-center justify-between rounded-md border border-border p-3 text-left transition-colors hover:border-primary"
                onClick={() => handleContentTypeToggle(option.type)}>
                <Flex className="items-center gap-2">
                  <CustomTag
                    color={selectedTypes.includes(option.type) ? TAG_COLORS.SELECTED : TAG_COLORS.UNSELECTED}
                    size={12}>
                    {option.count}
                  </CustomTag>
                  <span>{option.label}</span>
                  <HelpTooltip content={option.description} />
                </Flex>
                {selectedTypes.includes(option.type) && <Check size={16} color={TAG_COLORS.SELECTED} />}
              </button>
            ))}
          </ColFlex>
        </div>
      )}

      {!isNoteMode && (
        <div className="mt-4 flex min-h-10 items-center rounded-md bg-muted p-3">
          {formState.selectedCount > 0 && (
            <span className="text-xs text-muted-foreground">
              {t(
                isConversationMode
                  ? 'chat.save.topic.knowledge.select.content.selected_tip'
                  : 'chat.save.knowledge.select.content.tip',
                {
                  count: formState.selectedCount,
                  ...(isConversationMode && { messages: (contentStats as TopicContentStats)?.messages || 0 })
                }
              )}
            </span>
          )}
          {formState.hasNoSelection && (
            <span className="text-xs text-warning">{t('chat.save.knowledge.error.no_content_selected')}</span>
          )}
          {!formState.hasNoSelection && formState.selectedCount === 0 && (
            <span className="text-xs text-muted-foreground opacity-0">&nbsp;</span>
          )}
        </div>
      )}
    </div>
  )

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && onCancel()}>
      <DialogContent closeOnOverlayClick={false} className="sm:max-w-[500px]">
        <DialogHeader>
          <DialogTitle>
            {dialogTitle ||
              t(
                isNoteMode
                  ? 'notes.export_knowledge'
                  : isConversationMode
                    ? 'chat.save.topic.knowledge.title'
                    : 'chat.save.knowledge.title'
              )}
          </DialogTitle>
        </DialogHeader>
        {uiState.type === 'form' ? renderFormContent() : renderEmptyState()}
        <DialogFooter>
          <Button variant="outline" onClick={onCancel}>
            {t('common.cancel')}
          </Button>
          <Button onClick={onOk} loading={loading} disabled={!formState.canSubmit || analysisLoading}>
            {t('common.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

const popup = createPopup<ShowParams, SaveResult | null>(PopupContainer, { dismissResult: null })

const SaveToKnowledgePopup = {
  ...popup,
  showForMessage: (message: ExportableMessage, title?: string): Promise<SaveResult | null> =>
    popup.show({ dialogTitle: title, source: { type: 'message', data: message }, sourceTitle: title }),
  showForMessages: (messages: ExportableMessage[], title: string): Promise<SaveResult | null> =>
    popup.show({ source: { type: 'messages', data: { title, messages } }, sourceTitle: title }),
  showForTopic: (topic: Topic, title?: string): Promise<SaveResult | null> =>
    popup.show({ dialogTitle: title, source: { type: 'topic', data: topic }, sourceTitle: title }),
  showForNote: (note: NotesTreeNode, title?: string): Promise<SaveResult | null> =>
    popup.show({ dialogTitle: title, source: { type: 'note', data: note }, sourceTitle: title })
}

export default SaveToKnowledgePopup
