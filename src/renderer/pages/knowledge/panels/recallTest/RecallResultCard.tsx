import { Check, ChevronDown, ChevronUp, Copy, FileText } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { FileIcon } from '@renderer/components/icons/FileIcon'
import { useTemporaryValue } from '@renderer/hooks/useTemporaryValue'
import { toast } from '@renderer/services/toast'
import { normalizeKnowledgeError } from '@renderer/utils/knowledgeError'

import type { RecallResultItem } from './types'
import { formatRecallPercent } from './utils'

const logger = loggerService.withContext('RecallResultCard')

interface RecallResultCardProps {
  item: RecallResultItem
  index: number
}

const RecallResultCard = ({ item, index }: RecallResultCardProps) => {
  const { t } = useTranslation()
  const [isExpanded, setIsExpanded] = useState(false)
  const [copied, setCopiedTemporarily] = useTemporaryValue(false, 2000)
  const scoreLabel =
    item.scoreKind === 'relevance'
      ? t('knowledge.recall.result_relevance', { score: formatRecallPercent(item.score) })
      : t('knowledge.recall.result_rank', { rank: item.rank })

  const copyContent = async () => {
    try {
      await navigator.clipboard.writeText(item.plainText)
      setCopiedTemporarily(true)
    } catch (error) {
      const normalizedError = normalizeKnowledgeError(error)
      logger.error('Failed to copy recall result content', normalizedError, {
        resultId: item.id,
        sourceName: item.sourceName,
        chunkIndex: item.chunkIndex
      })
      toast.error(t('message.copy.failed'))
    }
  }

  return (
    <div className="group/chunk rounded-md border border-border-subtle bg-background transition-colors hover:border-border-strong">
      <div className="flex items-center gap-2 px-3 py-2">
        <span className="flex size-5 shrink-0 items-center justify-center rounded bg-background-subtle text-xs leading-4 text-foreground-tertiary">
          {index + 1}
        </span>
        <div className="flex min-w-0 flex-1 items-center gap-1">
          {item.sourceType === 'file' ? (
            <FileIcon path={item.sourceName} className="size-3.5 shrink-0" />
          ) : (
            <FileText className="size-3.5 shrink-0 text-foreground-tertiary" />
          )}
          <span className="truncate text-xs leading-4 text-foreground-tertiary">{item.sourceName}</span>
          <span className="shrink-0 text-xs leading-3 text-foreground-tertiary">#{item.chunkIndex}</span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="w-16 text-right text-xs leading-4 text-foreground-tertiary tabular-nums">{scoreLabel}</span>
        </div>
        <Button
          type="button"
          variant="ghost"
          aria-label={t('knowledge.recall.copy')}
          className={`size-5 min-h-5 shrink-0 rounded p-0 shadow-none transition-[color,background-color,opacity] group-hover/chunk:opacity-100 hover:bg-accent hover:text-foreground focus-visible:opacity-100 ${copied ? 'text-success opacity-100' : 'text-muted-foreground opacity-0'}`}
          onClick={() => void copyContent()}>
          {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
        </Button>
        <Button
          type="button"
          variant="ghost"
          aria-label={t(isExpanded ? 'knowledge.recall.collapse' : 'knowledge.recall.expand')}
          className="size-5 min-h-5 shrink-0 rounded p-0 text-muted-foreground shadow-none transition-colors hover:bg-accent hover:text-foreground"
          onClick={() => setIsExpanded((current) => !current)}>
          {isExpanded ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
        </Button>
      </div>
      <div className="min-w-0 overflow-hidden px-3 pb-3">
        <p
          className={`min-w-0 text-sm leading-relaxed wrap-anywhere whitespace-normal text-muted-foreground ${isExpanded ? '' : 'line-clamp-2'}`}>
          {item.content}
        </p>
      </div>
    </div>
  )
}

export default RecallResultCard
