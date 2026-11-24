import { useTranslation } from 'react-i18next'

import { safeToString } from '@renderer/utils/error'

import { AgentToolsType, ToolSearchToolOutputSchema } from '../shared/agentToolTypes'
import { ToolArgsTable } from '../shared/ArgsTable'
import type { ToolDisclosureItem } from '../shared/ToolDisclosure'
import ToolHeader from '../ToolHeader'

function parseOutput(output: unknown) {
  if (!output) return { matches: [] }
  const result = ToolSearchToolOutputSchema.safeParse(output)

  if (!result.success) return { matches: [], message: safeToString(output, 2) }

  if (typeof result.data === 'string') return { matches: [], message: result.data }

  return { matches: result.data.map((item) => item.tool_name) }
}

export function ToolSearchTool({ input, output }: { input?: unknown; output?: unknown }): ToolDisclosureItem {
  const { t } = useTranslation()
  const { matches, message } = parseOutput(output)

  const normalizedInput = input ? Object.fromEntries<unknown>(Object.entries(input)) : null
  const normalizedOutput = matches.length > 0 ? { matches: matches.join(', ') } : message ? { value: message } : null

  return {
    key: AgentToolsType.ToolSearch,
    label: (
      <ToolHeader
        toolName={AgentToolsType.ToolSearch}
        args={input}
        stats={matches.length > 0 ? t('message.tools.units.result', { count: matches.length }) : undefined}
        variant="collapse-label"
        showStatus={false}
      />
    ),
    children: (
      <div className="space-y-1">
        {normalizedInput && <ToolArgsTable args={normalizedInput} title={t('message.tools.sections.input')} />}
        {normalizedOutput && <ToolArgsTable args={normalizedOutput} title={t('message.tools.sections.output')} />}
      </div>
    )
  }
}
