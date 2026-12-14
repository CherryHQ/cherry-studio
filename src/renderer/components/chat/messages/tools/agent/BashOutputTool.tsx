import { CheckCircle, Terminal, XCircle } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Badge } from '@cherrystudio/ui'

import type { BashOutputToolInput, BashOutputToolOutput, ResolvedAgentToolPresentation } from '../shared/agentToolTypes'
import { AgentToolsType } from '../shared/agentToolTypes'
import { TruncatedIndicator } from '../shared/GenericTools'
import { truncateOutput } from '../shared/truncateOutput'
import ToolHeader from '../ToolHeader'
import { LazyTerminalOutput } from './LazyTerminalOutput'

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

function BashOutputHeader({ input, output }: { input?: BashOutputToolInput; output?: BashOutputToolOutput }) {
  const { t } = useTranslation()
  const parsedOutput = parseBashOutput(output)

  const getStatusConfig = (parsed: ParsedBashOutput | null) => {
    if (!parsed) return null

    if (parsed.tool_use_error) {
      return {
        color: 'neutral',
        icon: <XCircle className="h-3.5 w-3.5" />,
        text: t('message.tools.status.error')
      } as const
    }

    const isCompleted = parsed.status === 'completed'
    const isSuccess = parsed.exit_code === 0

    if (isCompleted && isSuccess) {
      return {
        color: 'success',
        icon: <CheckCircle className="h-3.5 w-3.5" />,
        text: t('message.tools.status.success')
      } as const
    }

    if (isCompleted) {
      return {
        color: 'neutral',
        icon: <XCircle className="h-3.5 w-3.5" />,
        text: t('message.tools.status.failed')
      } as const
    }

    return {
      color: 'warning',
      icon: <Terminal className="h-3.5 w-3.5" />,
      text: t('message.tools.status.running')
    } as const
  }

  const statusConfig = getStatusConfig(parsedOutput)
  const targetId = input?.bash_id ?? input?.taskId ?? input?.task_id

  return (
    <ToolHeader
      toolName={AgentToolsType.BashOutput}
      params={
        <div className="flex items-center gap-2">
          <Badge variant="outline" className="py-0 font-mono text-xs">
            {targetId}
          </Badge>
          {statusConfig && (
            <Badge
              variant={statusConfig.color === 'neutral' ? 'outline' : 'secondary'}
              className="flex flex-row items-center gap-0.5">
              {statusConfig.icon}
              {statusConfig.text}
            </Badge>
          )}
        </div>
      }
      variant="collapse-label"
      showStatus={false}
    />
  )
}

function BashOutputBody({ output }: { output?: BashOutputToolOutput }) {
  const { t } = useTranslation()
  const parsedOutput = parseBashOutput(output)
  const truncatedStdout = truncateOutput(parsedOutput?.stdout)
  const truncatedStderr = truncateOutput(parsedOutput?.stderr)
  const truncatedError = truncateOutput(parsedOutput?.tool_use_error)
  const truncatedRawOutput = truncateOutput(output)

  if (!parsedOutput) {
    return truncatedRawOutput.data ? (
      <div>
        <LazyTerminalOutput content={truncatedRawOutput.data} />
        {truncatedRawOutput.isTruncated && <TruncatedIndicator originalLength={truncatedRawOutput.originalLength} />}
      </div>
    ) : null
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        {parsedOutput.exit_code !== undefined && (
          <Badge variant={parsedOutput.exit_code === 0 ? 'secondary' : 'outline'}>
            {t('message.tools.sections.exitCode')}: {parsedOutput.exit_code}
          </Badge>
        )}
        {parsedOutput.timestamp && (
          <Badge variant="outline" className="py-0 font-mono text-xs">
            {new Date(parsedOutput.timestamp).toLocaleString()}
          </Badge>
        )}
      </div>

      {truncatedStdout.data && (
        <div>
          <div className="text-default-600 mb-2 text-xs font-medium">{t('message.tools.sections.stdout')}:</div>
          <LazyTerminalOutput content={truncatedStdout.data} />
          {truncatedStdout.isTruncated && <TruncatedIndicator originalLength={truncatedStdout.originalLength} />}
        </div>
      )}

      {truncatedStderr.data && (
        <div className="border border-border-subtle">
          <div className="mb-2 text-xs font-medium text-muted-foreground">{t('message.tools.sections.stderr')}:</div>
          <LazyTerminalOutput content={truncatedStderr.data} />
          {truncatedStderr.isTruncated && <TruncatedIndicator originalLength={truncatedStderr.originalLength} />}
        </div>
      )}

      {truncatedError.data && (
        <div className="border border-border-subtle">
          <div className="mb-2 flex items-center gap-2">
            <XCircle className="h-4 w-4 text-muted-foreground" />
            <span className="text-xs font-medium text-muted-foreground">{t('message.tools.status.error')}:</span>
          </div>
          <LazyTerminalOutput content={truncatedError.data} />
          {truncatedError.isTruncated && <TruncatedIndicator originalLength={truncatedError.originalLength} />}
        </div>
      )}
    </div>
  )
}

export function BashOutputTool({
  input,
  output
}: {
  input?: BashOutputToolInput
  output?: BashOutputToolOutput
}): ResolvedAgentToolPresentation {
  const hasBody = Boolean(output)

  return {
    key: AgentToolsType.BashOutput,
    header: <BashOutputHeader input={input} output={output} />,
    renderBody: hasBody ? () => <BashOutputBody output={output} /> : undefined
  }
}
