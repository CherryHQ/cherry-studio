import { ArrowLeft } from 'lucide-react'
import type { ReactNode } from 'react'
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, EmptyState, ScrollArea } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { useQuery } from '@data/hooks/useDataApi'
import { loggerService } from '@logger'
import { ErrorDetailAction } from '@renderer/components/ErrorDetailAction'
import { ErrorNotice } from '@renderer/components/ErrorNotice'
import { DynamicVirtualList } from '@renderer/components/VirtualList'
import { ipcApi } from '@renderer/ipc'
import { normalizeKnowledgeError } from '@renderer/utils/knowledgeError'
import type { KnowledgeItem, KnowledgeItemChunk } from '@shared/data/types/knowledge'

import { toKnowledgeItemRowViewModel } from './utils/selectors'

const logger = loggerService.withContext('KnowledgeItemChunkDetailPanel')
const CHUNK_ESTIMATED_HEIGHT = 92
const CHUNK_ITEM_CONTAINER_STYLE = { paddingBottom: 8 }
const estimateChunkSize = () => CHUNK_ESTIMATED_HEIGHT

interface KnowledgeItemChunkDetailPanelProps {
  baseId: string
  itemId: string
  item?: KnowledgeItem
  onBack: () => void
}

const KnowledgeItemChunkCard = ({ chunk }: { chunk: KnowledgeItemChunk }) => {
  const { t } = useTranslation()

  return (
    <div className="rounded-lg border border-border-subtle transition-colors hover:border-border-strong">
      <div className="flex items-center gap-2 px-3 py-2">
        <span className="flex size-5 shrink-0 items-center justify-center rounded bg-accent text-xs leading-4 text-foreground-tertiary">
          {chunk.metadata.chunkIndex + 1}
        </span>
        <span className="flex-1 text-xs leading-4 text-foreground-tertiary">
          {chunk.metadata.tokenCount} {t('knowledge.rag.tokens_unit')}
        </span>
      </div>
      <div className="px-3 pb-3">
        <p className="line-clamp-2 text-sm leading-relaxed text-muted-foreground">{chunk.content}</p>
      </div>
    </div>
  )
}

const renderChunk = (chunk: KnowledgeItemChunk) => <KnowledgeItemChunkCard chunk={chunk} />

const KnowledgeItemChunkState = ({ children }: { children: ReactNode }) => (
  <div className="flex min-h-full items-center justify-center px-4 py-10 text-center text-sm leading-5 text-foreground-tertiary">
    {children}
  </div>
)

const KnowledgeItemChunkDetailPanel = ({
  baseId,
  itemId,
  item: initialItem,
  onBack
}: KnowledgeItemChunkDetailPanelProps) => {
  const {
    t,
    i18n: { language }
  } = useTranslation()
  const {
    data: fetchedItem,
    isLoading: isItemLoading,
    error: itemError
  } = useQuery('/knowledge-items/:id', {
    params: { id: itemId },
    enabled: Boolean(itemId)
  })
  const [chunks, setChunks] = useState<KnowledgeItemChunk[]>([])
  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState<Error | null>(null)
  const item = fetchedItem ?? initialItem
  const viewModel = item ? toKnowledgeItemRowViewModel(item, language) : null
  const Icon = viewModel?.icon.icon
  const chunksCountMeta = t('knowledge.data_source.chunks_count', { count: chunks.length })
  const getChunkKey = useCallback((index: number) => chunks[index]?.id ?? index, [chunks])

  useEffect(() => {
    let isActive = true

    const loadChunks = async () => {
      setIsLoading(true)
      setError(null)

      try {
        const itemChunks = await ipcApi.request('knowledge.list_item_chunks', { baseId, itemId })
        if (isActive) {
          setChunks(itemChunks)
        }
      } catch (chunkError) {
        const normalizedError = normalizeKnowledgeError(chunkError)

        if (isActive) {
          logger.error('Failed to list knowledge item chunks', normalizedError, {
            baseId,
            itemId
          })
          setChunks([])
          setError(normalizedError)
        }
      } finally {
        if (isActive) {
          setIsLoading(false)
        }
      }
    }

    void loadChunks()

    return () => {
      isActive = false
    }
  }, [baseId, itemId])

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="relative flex h-11 shrink-0 items-center gap-2 px-3 after:pointer-events-none after:absolute after:right-3 after:bottom-0 after:left-3 after:border-b-[0.5px] after:border-border after:content-['']">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={t('common.back')}
          className="size-5 min-h-5 min-w-5 rounded p-0 text-muted-foreground shadow-none transition-colors hover:bg-accent hover:text-foreground"
          onClick={onBack}>
          <ArrowLeft className="size-3.5" />
        </Button>
        {Icon && viewModel ? (
          <span className="flex size-6 shrink-0 items-center justify-center rounded bg-background-subtle">
            <Icon className={cn('size-3.5', viewModel.icon.iconClassName)} />
          </span>
        ) : null}
        <div className="min-w-0 flex-1">
          <span className="block truncate text-sm leading-5 text-foreground">
            {viewModel?.title ?? t('common.loading')}
          </span>
          <div className="flex items-center gap-2 text-xs leading-4 text-foreground-tertiary">
            <span>{chunksCountMeta}</span>
          </div>
        </div>
      </div>

      {!isItemLoading && !isLoading && !itemError && !error && chunks.length > 0 ? (
        <DynamicVirtualList
          list={chunks}
          getItemKey={getChunkKey}
          estimateSize={estimateChunkSize}
          itemContainerStyle={CHUNK_ITEM_CONTAINER_STYLE}
          autoHideScrollbar={false}
          className="min-h-0 flex-1"
          contentProps={{ className: 'px-4 py-3' }}>
          {renderChunk}
        </DynamicVirtualList>
      ) : (
        <ScrollArea
          contentProps={{ className: 'px-4 py-3' }}

          type="auto"
          className="min-h-0 flex-1">
          {isItemLoading || isLoading ? <KnowledgeItemChunkState>{t('common.loading')}</KnowledgeItemChunkState> : null}
          {!isItemLoading && itemError ? (
            <ErrorNotice
              variant="inline"
              title={t('knowledge.data_source.chunks_load_failed')}
              detail={
                <ErrorDetailAction
                  error={itemError}
                  message={t('knowledge.data_source.chunks_load_failed')}
                  source="knowledge"
                  operation="knowledge.item"
                  recordId={itemId}
                />
              }
            />
          ) : null}
          {!isItemLoading && !isLoading && !itemError && error ? (
            <ErrorNotice
              variant="inline"
              title={t('knowledge.data_source.chunks_load_failed')}
              detail={
                <ErrorDetailAction
                  error={error}
                  message={t('knowledge.data_source.chunks_load_failed')}
                  source="knowledge"
                  operation="knowledge.list_item_chunks"
                  recordId={itemId}
                />
              }
            />
          ) : null}
          {!isItemLoading && !isLoading && !itemError && !error && chunks.length === 0 ? (
            <EmptyState title={t('knowledge.data_source.empty_description')} compact className="h-full" />
          ) : null}
        </ScrollArea>
      )}
    </div>
  )
}

export default KnowledgeItemChunkDetailPanel
