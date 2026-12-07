import { ArrowRight, MessageSquare } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { AgentSessionMessagePartDataSchema, coalesceExternalContentBlocks } from '@shared/ai/externalPart'

import { ExternalContentBlock } from './ExternalContentBlock'

export function AgentSessionMessageBlock({ data }: { data: unknown }) {
  const { t } = useTranslation()
  const parsed = AgentSessionMessagePartDataSchema.safeParse(data)
  if (!parsed.success || parsed.data.content.length === 0) return null

  const { senderTitle, senderSessionId, recipientTitle, recipientSessionId, content } = parsed.data
  const senderLabel = senderTitle?.trim() || senderSessionId?.trim()
  const recipientLabel = recipientTitle?.trim() || recipientSessionId?.trim()
  const blocks = coalesceExternalContentBlocks(content)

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
          <ExternalContentBlock key={index} content={block} />
        ))}
      </div>
    </section>
  )
}
