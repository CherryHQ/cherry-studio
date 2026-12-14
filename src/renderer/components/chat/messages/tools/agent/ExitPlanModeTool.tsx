import { useTranslation } from 'react-i18next'

import { StaticMarkdown } from '@renderer/components/markdown'

import type {
  ExitPlanModeToolInput,
  ExitPlanModeToolOutput,
  ResolvedAgentToolPresentation
} from '../shared/agentToolTypes'
import { AgentToolsType } from '../shared/agentToolTypes'
import { TruncatedIndicator } from '../shared/GenericTools'
import { truncateOutput } from '../shared/truncateOutput'
import ToolHeader from '../ToolHeader'

function getCombinedPlanContent(input?: ExitPlanModeToolInput, output?: ExitPlanModeToolOutput): string {
  const plan = input?.plan ?? ''
  const outputContent = typeof output === 'string' ? output : (output?.plan ?? '')
  // Deduplicate identical plan echoed in both permission input and tool result.
  return Array.from(new Set([plan, outputContent].map((content) => content.trim()).filter(Boolean))).join('\n\n')
}

function ExitPlanModeHeader({ input, hasPlan }: { input?: ExitPlanModeToolInput; hasPlan: boolean }) {
  const { t } = useTranslation()

  return (
    <ToolHeader
      toolName={AgentToolsType.ExitPlanMode}
      args={input}
      stats={t('message.tools.units.plan', { count: hasPlan ? 1 : 0 })}
      variant="collapse-label"
      showStatus={false}
    />
  )
}

function ExitPlanModeBody({ combinedContent }: { combinedContent: string }) {
  const { data: truncatedContent, isTruncated, originalLength } = truncateOutput(combinedContent)

  return (
    <div>
      <StaticMarkdown>{truncatedContent}</StaticMarkdown>
      {isTruncated && <TruncatedIndicator originalLength={originalLength} />}
    </div>
  )
}

export function ExitPlanModeTool({
  input,
  output
}: {
  input?: ExitPlanModeToolInput
  output?: ExitPlanModeToolOutput
}): ResolvedAgentToolPresentation {
  const combinedContent = getCombinedPlanContent(input, output)

  return {
    key: AgentToolsType.ExitPlanMode,
    header: <ExitPlanModeHeader input={input} hasPlan={Boolean(combinedContent)} />,
    renderBody: combinedContent ? () => <ExitPlanModeBody combinedContent={combinedContent} /> : undefined
  }
}
