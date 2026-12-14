import type { ReactNode } from 'react'

import type {
  AgentToolPresenterFn,
  AgentToolsType,
  ResolvedAgentToolPresentation,
  ToolInput,
  ToolOutput
} from '../shared/agentToolTypes'
import ToolHeader from '../ToolHeader'

type StructuredAgentToolProps = {
  toolName: AgentToolsType
  input?: ToolInput | Record<string, unknown> | string
  output?: ToolOutput | unknown
}

const PRIMARY_PARAM_KEYS = ['description', 'subject', 'taskId', 'task_id', 'name', 'path', 'action', 'server', 'uri']

function getPrimaryParam(value: unknown): ReactNode {
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined

  for (const key of PRIMARY_PARAM_KEYS) {
    const fieldValue = (value as Record<string, unknown>)[key]
    if (typeof fieldValue === 'string' && fieldValue.length > 0) return fieldValue
  }

  return undefined
}

function StructuredAgentToolHeader({ toolName, input }: StructuredAgentToolProps) {
  return (
    <ToolHeader
      toolName={toolName}
      args={input}
      params={getPrimaryParam(input)}
      variant="collapse-label"
      showStatus={false}
    />
  )
}

function StructuredAgentTool({ toolName, input }: StructuredAgentToolProps): ResolvedAgentToolPresentation {
  return {
    key: toolName,
    header: <StructuredAgentToolHeader toolName={toolName} input={input} />
  }
}

export function createStructuredAgentTool(toolName: AgentToolsType): AgentToolPresenterFn {
  return ({ input, output }) => StructuredAgentTool({ toolName, input, output })
}
