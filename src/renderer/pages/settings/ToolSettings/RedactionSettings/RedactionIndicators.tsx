import { ArrowRight, Bot, Cpu, Globe, KeyRound, MessageSquare, ScanText } from 'lucide-react'

import { resolveProviderIconRef, useIcon } from '@cherrystudio/ui/icons'
import { cn } from '@renderer/utils/style'
import { isUniqueModelId, parseUniqueModelId } from '@shared/data/types/model'
import type { RedactionAuditRecord, RedactionLayer, RedactionRequestSourceType } from '@shared/data/types/redaction'

export const layerIndicators = {
  secret: {
    icon: KeyRound,
    className: 'text-chart-1',
    label: 'settings.redaction.layers.secrets.title',
    hits: 'secretHits'
  },
  rule: { icon: ScanText, className: 'text-chart-4', label: 'settings.redaction.layers.rules.title', hits: 'ruleHits' },
  local_model: {
    icon: Cpu,
    className: 'text-chart-3',
    label: 'settings.redaction.audit.layer_local_model_short',
    hits: 'localModelHits'
  }
} as const satisfies Record<
  RedactionLayer,
  { icon: typeof Cpu; className: string; label: string; hits: keyof RedactionAuditRecord }
>

export function SourceIcon({ source, className }: { source: RedactionRequestSourceType; className?: string }) {
  const Icon = source === 'gateway' ? Globe : source === 'agent' ? Bot : MessageSquare
  return <Icon className={cn('size-4 shrink-0 text-muted-foreground', className)} aria-hidden />
}

export function ProviderIcon({ id, className }: { id: string; className?: string }) {
  const Icon = useIcon(resolveProviderIconRef(id)) ?? Globe
  return (
    <span
      aria-hidden
      className={cn(
        'inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground [&>svg]:size-full',
        className
      )}>
      <Icon className="size-full" />
    </span>
  )
}

export function RequestRoute({ request }: { request: RedactionAuditRecord }) {
  const { sourceName, sourceType, providerName, providerId, modelId } = request
  const model = isUniqueModelId(modelId) ? parseUniqueModelId(modelId).modelId : modelId

  return (
    <span className="flex min-w-0 flex-1 flex-col gap-1">
      <span className="flex min-w-0 items-center gap-1.5 text-[13px] font-medium text-foreground">
        <SourceIcon source={sourceType} className="size-3.5" />
        <span className="truncate" title={sourceName}>
          {sourceName}
        </span>
        <ArrowRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <ProviderIcon id={providerId} className="size-3.5" />
        <span className="truncate" title={providerName}>
          {providerName}
        </span>
      </span>
      <span className="truncate text-xs text-muted-foreground" title={model}>
        {model}
      </span>
    </span>
  )
}
