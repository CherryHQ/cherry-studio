import { ListChecks } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { StaticMarkdown } from '@renderer/components/markdown'

import type {
  ExitPlanModeToolInput,
  ExitPlanModeToolOutput,
  ResolvedAgentToolPresentation
} from '../shared/agentToolTypes'
import { AgentToolsType } from '../shared/agentToolTypes'

function PlanHeader() {
  const { t } = useTranslation()
  return (
    <span className="flex items-center gap-1.5">
      <ListChecks size={14} aria-hidden />
      {t('message.tools.labels.exitPlanMode')}
    </span>
  )
}

export function ExitPlanModeTool({
  input,
  output
}: {
  input?: ExitPlanModeToolInput
  output?: ExitPlanModeToolOutput
}): ResolvedAgentToolPresentation {
  const plan =
    (typeof output === 'object' && output?.plan?.trim()) ||
    input?.plan?.trim() ||
    (typeof output === 'string' ? output.trim() : '')

  return {
    key: AgentToolsType.ExitPlanMode,
    header: <PlanHeader />,
    bodyClassName: 'max-h-none overflow-visible rounded-none bg-transparent px-0 py-1 text-base leading-relaxed',
    renderBody: plan ? () => <StaticMarkdown>{plan}</StaticMarkdown> : undefined
  }
}
