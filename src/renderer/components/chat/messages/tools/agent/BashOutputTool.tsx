import { useId } from 'react'
import { useTranslation } from 'react-i18next'

import {
  type BashOutputToolInput,
  type BashOutputToolOutput,
  type ResolvedAgentToolPresentation,
  AgentToolsType
} from '../shared/agentToolTypes'
import { BashTool } from './BashTool'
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
  if (typeof output !== 'string' || !output.trimStart().startsWith('<')) return null

  try {
    const parser = new DOMParser()
    const xmlStr = output.trimStart().startsWith('<?xml') ? output : `<root>${output}</root>`
    const xmlDoc = parser.parseFromString(xmlStr, 'application/xml')
    if (xmlDoc.querySelector('parsererror')) return null

    // Wrapping fragments must not discard plain text next to a literal XML tag.
    if (xmlStr !== output) {
      const nodes = Array.from(xmlDoc.documentElement.childNodes)
      if (nodes.some((node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim())) return null
    }

    const getElementText = (tagName: string): string | undefined => {
      const element = xmlDoc.getElementsByTagName(tagName)[0]
      return element?.textContent?.trim()
    }

    if (!xmlDoc.querySelector('status, exit_code, stdout, stderr, timestamp, tool_use_error')) return null
    // Legacy history can store a hex literal (e.g. `0x10`); keep the historical radix detection.
    const rawExitCode = getElementText('exit_code') ?? ''
    const exitCode = /^0[xX]/.test(rawExitCode) ? Number.parseInt(rawExitCode, 16) : Number.parseInt(rawExitCode, 10)
    return {
      status: getElementText('status'),
      exit_code: Number.isNaN(exitCode) ? undefined : exitCode,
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

function formatTimestamp(raw: string, language: string) {
  const date = new Date(raw)
  return Number.isNaN(date.getTime()) ? raw : date.toLocaleString(language)
}

function BashOutputBody({ parsed }: { parsed: ParsedBashOutput }) {
  const { t, i18n } = useTranslation()
  const id = useId()
  return (
    <div className="space-y-2">
      {parsed.timestamp && (
        <time className="block text-xs text-muted-foreground" dateTime={parsed.timestamp}>
          {formatTimestamp(parsed.timestamp, i18n.language)}
        </time>
      )}
      {parsed.stdout && (
        <section aria-labelledby={`${id}-stdout`}>
          <div id={`${id}-stdout`} className="mb-1 text-xs font-medium text-muted-foreground">
            {t('message.tools.sections.stdout')}
          </div>
          <LazyTerminalOutput content={parsed.stdout} maxHeight="20rem" />
        </section>
      )}
      {parsed.stderr && (
        <section aria-labelledby={`${id}-stderr`}>
          <div id={`${id}-stderr`} className="mb-1 text-xs font-medium text-error">
            {t('message.tools.sections.stderr')}
          </div>
          <LazyTerminalOutput content={parsed.stderr} maxHeight="20rem" />
        </section>
      )}
      {parsed.tool_use_error && (
        <div
          role="alert"
          className="rounded-md bg-error-subtle px-2.5 py-1.5 text-xs text-error-subtle-foreground whitespace-pre-wrap break-words">
          {parsed.tool_use_error}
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
  const parsed = parseBashOutput(output)
  const task = input?.bash_id ?? input?.taskId ?? input?.task_id
  const shell = BashTool({
    input: { command: task ?? AgentToolsType.BashOutput },
    output: parsed ? [parsed.stdout, parsed.stderr, parsed.tool_use_error].filter(Boolean).join('\n') : output,
    terminal: parsed ? { exitCode: parsed.exit_code } : undefined
  })
  if (!parsed) return { ...shell, key: AgentToolsType.BashOutput }

  const status = parsed.tool_use_error ? 'failed' : parsed.status
  const hasDetails = parsed.timestamp || parsed.stdout || parsed.stderr || parsed.tool_use_error
  return {
    ...shell,
    key: AgentToolsType.BashOutput,
    headerTrailing:
      status === 'running' || status === 'failed' ? (
        <div className="flex flex-wrap items-center gap-2">
          <TaskState status={status} />
          {shell.headerTrailing}
        </div>
      ) : (
        shell.headerTrailing
      ),
    bodyClassName: 'mt-1.5 rounded-none bg-transparent p-0',
    renderBody: hasDetails ? () => <BashOutputBody parsed={parsed} /> : undefined
  }
}
