import { ArrowRight, Bot, Cpu, Globe, KeyRound, MessageSquare, ScanText } from 'lucide-react'

import { resolveProviderIconRef, useIcon } from '@cherrystudio/ui/icons'
import { AgentAvatarGlyph } from '@renderer/components/Avatar/AssistantAvatarImage'
import { LocalAgentIcon } from '@renderer/components/icons/LocalAgentIcon'
import { cn } from '@renderer/utils/style'
import { getLocalAgentPreset } from '@shared/data/presets/localAgents'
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

export function SourceIcon({
  source,
  agentType,
  agentPresetId,
  agentAvatar,
  size = 16,
  className
}: {
  source: RedactionRequestSourceType
  agentType?: string
  agentPresetId?: string
  agentAvatar?: string
  size?: number
  className?: string
}) {
  if (source === 'agent') {
    if (agentPresetId || agentType === 'local') {
      return <LocalAgentIcon presetId={agentPresetId} size={size} className={className} />
    }
    if (agentAvatar) {
      return <AgentAvatarGlyph avatar={agentAvatar} size={size} className={className} />
    }
  }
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
  const { sourceName, sourceType, sourceAgentType, sourceAgentPresetId, sourceAgentAvatar, providerName, providerId } =
    request
  const model = isUniqueModelId(request.modelId) ? parseUniqueModelId(request.modelId).modelId : request.modelId
  const presetName = sourceType === 'agent' ? getLocalAgentPreset(sourceAgentPresetId)?.name : undefined
  const showPresetHint = Boolean(presetName && presetName.toLowerCase() !== sourceName.trim().toLowerCase())
  const sourceTitle = showPresetHint ? `${sourceName} (${presetName})` : sourceName

  return (
    <span className="flex min-w-0 flex-1 flex-col gap-1">
      <span className="flex min-w-0 items-center gap-1.5 text-[13px] font-medium text-foreground">
        <SourceIcon
          source={sourceType}
          agentType={sourceAgentType}
          agentPresetId={sourceAgentPresetId}
          agentAvatar={sourceAgentAvatar}
          size={16}
          className="size-4 shrink-0"
        />
        <span className="inline-flex min-w-0 items-center gap-1" title={sourceTitle}>
          <span className="truncate">{sourceName}</span>
          {showPresetHint && <span className="shrink-0 text-xs font-normal text-muted-foreground">({presetName})</span>}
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
