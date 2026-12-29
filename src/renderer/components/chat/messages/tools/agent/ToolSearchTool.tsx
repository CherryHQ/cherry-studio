import { useTranslation } from 'react-i18next'

import {
  AgentToolsType,
  type ResolvedAgentToolPresentation,
  type ToolSearchToolInput,
  ToolSearchToolOutputSchema
} from '../shared/agentToolTypes'
import { ToolArgsTable } from '../shared/ArgsTable'
import ToolHeader from '../ToolHeader'

function parseOutput(output: unknown): { matches: string[]; message?: string } {
  if (!output) return { matches: [] }
  const result = ToolSearchToolOutputSchema.safeParse(output)
  if (!result.success) return { matches: [], message: JSON.stringify(output, null, 2) }
  if (typeof result.data === 'string') return { matches: [], message: result.data }
  return { matches: result.data.map((item) => item.tool_name) }
}

function ToolSearchHeader({ input, matchCount }: { input?: ToolSearchToolInput; matchCount: number }) {
  const { t } = useTranslation()

  return (
    <ToolHeader
      toolName={AgentToolsType.ToolSearch}
      args={input}
      stats={matchCount > 0 ? t('message.tools.units.result', { count: matchCount }) : undefined}
      variant="collapse-label"
      showStatus={false}
    />
  )
}

function ToolSearchBody({
  input,
  matches,
  message
}: {
  input?: ToolSearchToolInput
  matches: string[]
  message?: string
}) {
  const { t } = useTranslation()
  const normalizedInput: Record<string, unknown> | null = input ? { ...input } : null
  const normalizedOutput: Record<string, unknown> | null =
    matches.length > 0 ? { matches: matches.join(', ') } : message ? { value: message } : null

  return (
    <div className="space-y-1">
      {normalizedInput && <ToolArgsTable args={normalizedInput} title={t('message.tools.sections.input')} />}
      {normalizedOutput && <ToolArgsTable args={normalizedOutput} title={t('message.tools.sections.output')} />}
    </div>
  )
}

export function ToolSearchTool({
  input,
  output
}: {
  input?: ToolSearchToolInput
  output?: unknown
}): ResolvedAgentToolPresentation {
  const { matches, message } = parseOutput(output)
  const hasBody = Boolean(input || matches.length > 0 || message)

  return {
    key: AgentToolsType.ToolSearch,
    header: <ToolSearchHeader input={input} matchCount={matches.length} />,
    renderBody: hasBody ? () => <ToolSearchBody input={input} matches={matches} message={message} /> : undefined
  }
}
