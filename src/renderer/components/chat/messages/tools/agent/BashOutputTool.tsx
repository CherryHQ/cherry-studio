import { useTranslation } from 'react-i18next'

import {
  type BashOutputToolInput,
  type BashOutputToolOutput,
  type ResolvedAgentToolPresentation,
  AgentToolsType
} from '../shared/agentToolTypes'
import { BashTool } from './BashTool'

interface ParsedBashOutput {
  status?: string
  exit_code?: number
  stdout?: string
  stderr?: string
  timestamp?: string
  tool_use_error?: string
}

const parseBashOutput = (output?: BashOutputToolOutput): ParsedBashOutput | null => {
  if (!output) return null

  try {
    const parser = new DOMParser()
    const hasToolError = output.includes('<tool_use_error>')
    const xmlStr = output.includes('<status>') || hasToolError ? `<root>${output}</root>` : output
    const xmlDoc = parser.parseFromString(xmlStr, 'application/xml')
    const parserError = xmlDoc.querySelector('parsererror')
    if (parserError) return null

    const getElementText = (tagName: string): string | undefined => {
      const element = xmlDoc.getElementsByTagName(tagName)[0]
      return element?.textContent?.trim()
    }

    if (!xmlDoc.querySelector('status, exit_code, stdout, stderr, tool_use_error')) return null
    return {
      status: getElementText('status'),
      exit_code: getElementText('exit_code') ? parseInt(getElementText('exit_code')!) : undefined,
      stdout: getElementText('stdout'),
      stderr: getElementText('stderr'),
      timestamp: getElementText('timestamp'),
      tool_use_error: getElementText('tool_use_error')
    }
  } catch {
    return null
  }
}

function TaskState({ status }: { status: string }) {
  const { t } = useTranslation()
  return <span>{t(status === 'running' ? 'message.tools.status.running' : 'message.tools.status.failed')}</span>
}

export function BashOutputTool({
  input,
  output
}: {
  input?: BashOutputToolInput
  output?: BashOutputToolOutput
}): ResolvedAgentToolPresentation {
  const parsed = parseBashOutput(output)
  const task = input?.bash_id ?? input?.taskId ?? input?.task_id
  const shell = BashTool({
    input: { command: task ?? AgentToolsType.BashOutput },
    output: parsed ? [parsed.stdout, parsed.stderr, parsed.tool_use_error].filter(Boolean).join('\n') : output,
    terminal: parsed ? { exitCode: parsed.exit_code } : undefined
  })
  const status = parsed?.tool_use_error ? 'failed' : parsed?.status
  return {
    ...shell,
    key: AgentToolsType.BashOutput,
    headerTrailing: status === 'running' || status === 'failed' ? <TaskState status={status} /> : shell.headerTrailing
  }
}
