import { useTranslation } from 'react-i18next'

import { getFilePreviewFileName } from '@renderer/utils/filePreview'

import {
  AgentToolsType,
  type GrepToolInput,
  type GrepToolOutput,
  type ResolvedAgentToolPresentation
} from '../shared/agentToolTypes'
import { ClickableFilePath } from '../shared/ClickableFilePath'
import { TruncatedIndicator } from '../shared/GenericTools'
import { countLines, truncateOutput } from '../shared/truncateOutput'
import ToolHeader from '../ToolHeader'
import { TerminalContainer } from './TerminalChrome'

const MAX_GREP_LINES = 200
const GREP_FILE_LINE_RE = /^((?:\/(?!\/)|[A-Za-z]:[\\/])[^\r\n:]+?)(?::(\d+)(?::(.*))?|:(.*))?$/

function parseGrepLine(line: string): { path: string; lineNumber?: number; suffix: string } | null {
  const match = line.match(GREP_FILE_LINE_RE)
  if (!match) return null

  const path = match[1]
  if (match[2] !== undefined) {
    const parsedLine = Number(match[2])
    const lineNumber = Number.isSafeInteger(parsedLine) && parsedLine > 0 ? parsedLine : undefined
    const suffix =
      lineNumber !== undefined
        ? match[3] !== undefined
          ? `:${match[3]}`
          : ''
        : match[3] !== undefined
          ? `:${match[2]}:${match[3]}`
          : `:${match[2]}`
    return { path, lineNumber, suffix }
  }
  if (match[4] !== undefined) {
    return { path, suffix: `:${match[4]}` }
  }
  return { path, suffix: '' }
}

function GrepToolHeader({ input }: { input?: GrepToolInput }) {
  const searchPath = input?.path?.trim()
  const params = searchPath && input?.pattern ? <span className="truncate">{input.pattern}</span> : undefined

  return (
    <ToolHeader
      toolName={AgentToolsType.Grep}
      args={input}
      hideDescription={Boolean(searchPath)}
      params={params}
      variant="collapse-label"
      showStatus={false}
    />
  )
}

function GrepToolTrailing({ output }: { output?: GrepToolOutput }) {
  const { t } = useTranslation()
  if (!output) return null
  const resultLines = countLines(output)
  return (
    <span className="shrink-0 whitespace-nowrap font-normal text-[13px] text-muted-foreground">
      {t('message.tools.units.line', { count: resultLines })}
    </span>
  )
}

function GrepToolBody({ output }: { output?: GrepToolOutput }) {
  const { data: truncatedOutput, isTruncated: isBudgetTruncated, originalLength } = truncateOutput(output)
  const allLines = truncatedOutput ? truncatedOutput.split(/\r?\n/) : []
  const isLineTruncated = allLines.length > MAX_GREP_LINES
  const visibleLines = isLineTruncated ? allLines.slice(0, MAX_GREP_LINES) : allLines
  const effectiveOriginalLength =
    originalLength || (typeof output === 'string' ? output.length : truncatedOutput.length)

  return (
    <div>
      <TerminalContainer>
        {visibleLines.map((line, i) => {
          const parsed = parseGrepLine(line)
          if (parsed) {
            return (
              <div key={i}>
                <ClickableFilePath path={parsed.path} line={parsed.lineNumber} />
                {parsed.suffix}
              </div>
            )
          }
          return <div key={i}>{line}</div>
        })}
      </TerminalContainer>
      {(isBudgetTruncated || isLineTruncated) && <TruncatedIndicator originalLength={effectiveOriginalLength} />}
    </div>
  )
}

export function GrepTool({
  input,
  output
}: {
  input?: GrepToolInput
  output?: GrepToolOutput
}): ResolvedAgentToolPresentation {
  const searchPath = input?.path?.trim()
  const hasBody = output !== undefined && output !== null && output !== ''

  return {
    key: AgentToolsType.Grep,
    header: <GrepToolHeader input={input} />,
    headerLink: searchPath ? (
      <ClickableFilePath path={searchPath} displayName={getFilePreviewFileName(searchPath) || searchPath} />
    ) : undefined,
    headerTrailing: output ? <GrepToolTrailing output={output} /> : undefined,
    renderBody: hasBody ? () => <GrepToolBody output={output} /> : undefined
  }
}
