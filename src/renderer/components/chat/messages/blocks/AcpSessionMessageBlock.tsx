import { ArrowRight, MessageSquare } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { LocalAcpSessionMessageSchema } from '@shared/ai/localAgent'

import { AcpContentBlock } from './AcpContentBlock'

function coalesceSessionMessageContent(blocks: readonly unknown[]): unknown[] {
  const merged: unknown[] = []
  for (const block of blocks) {
    const previous = merged.at(-1)
    if (
      previous &&
      typeof previous === 'object' &&
      'type' in previous &&
      previous.type === 'text' &&
      'text' in previous &&
      typeof previous.text === 'string' &&
      block &&
      typeof block === 'object' &&
      'type' in block &&
      block.type === 'text' &&
      'text' in block &&
      typeof block.text === 'string'
    ) {
      merged[merged.length - 1] = { ...previous, text: previous.text + block.text }
      continue
    }
    merged.push(block)
  }
  return merged
}

export function AcpSessionMessageBlock({ data }: { data: unknown }) {
  const { t } = useTranslation()
  const parsed = LocalAcpSessionMessageSchema.safeParse(data)
  if (!parsed.success || parsed.data.content.length === 0) return null

  const { senderTitle, senderSessionId, recipientTitle, recipientSessionId, content } = parsed.data
  const senderLabel = senderTitle?.trim() || senderSessionId?.trim()
  const recipientLabel = recipientTitle?.trim() || recipientSessionId?.trim()
  const blocks = coalesceSessionMessageContent(content)

  return (
    <section
      aria-label={t('local_agents.session_message')}
      className="space-y-1.5 rounded-lg border border-border-subtle bg-muted/30 px-3 py-2 text-xs">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-muted-foreground">
        <MessageSquare aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="shrink-0 font-medium">{t('local_agents.session_message')}</span>
        {(senderLabel || recipientLabel) && (
          <span className="inline-flex min-w-0 items-center gap-1 text-foreground">
            {senderLabel && <span className="truncate font-medium">{senderLabel}</span>}
            {senderLabel && recipientLabel && (
              <ArrowRight aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
            )}
            {recipientLabel && <span className="truncate font-medium">{recipientLabel}</span>}
          </span>
        )}
      </div>
      <div className="space-y-1.5">
        {blocks.map((block, index) => (
          <AcpContentBlock key={index} content={block} />
        ))}
      </div>
    </section>
  )
}
