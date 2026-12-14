import { useTranslation } from 'react-i18next'

import { getFilePreviewFileName } from '@renderer/utils/filePreview'

import {
  AgentToolsType,
  type GlobToolInput as GlobToolInputType,
  type GlobToolOutput as GlobToolOutputType,
  type ResolvedAgentToolPresentation
} from '../shared/agentToolTypes'
import { ClickableFilePath } from '../shared/ClickableFilePath'
import { TruncatedIndicator } from '../shared/GenericTools'
import { countLines, truncateOutput } from '../shared/truncateOutput'
import ToolHeader from '../ToolHeader'
import { TerminalContainer } from './TerminalOutput'

const MAX_GLOB_LINES = 200
const ABSOLUTE_GLOB_LINE_RE = /^(?:\/(?!\/)|[A-Za-z]:[\\/])/

function GlobToolHeader({ input, output }: { input?: GlobToolInputType; output?: GlobToolOutputType }) {
  const { t } = useTranslation()
  const lineCount = countLines(output)
  const searchPath = input?.path?.trim()
  const params = searchPath ? (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      {input?.pattern && <span className="truncate">{input.pattern}</span>}
      <ClickableFilePath path={searchPath} displayName={getFilePreviewFileName(searchPath) || searchPath} />
    </span>
  ) : undefined

  return (
    <ToolHeader
      toolName={AgentToolsType.Glob}
      args={input}
      params={params}
      stats={output ? t('message.tools.units.file', { count: lineCount }) : undefined}
      variant="collapse-label"
      showStatus={false}
    />
  )
}

function GlobToolBody({ output }: { output?: GlobToolOutputType }) {
  const { data: truncatedOutput, isTruncated: isBudgetTruncated, originalLength } = truncateOutput(output)
  const allLines = truncatedOutput ? truncatedOutput.split(/\r?\n/) : []
  const isLineTruncated = allLines.length > MAX_GLOB_LINES
  const visibleLines = isLineTruncated ? allLines.slice(0, MAX_GLOB_LINES) : allLines
  const effectiveOriginalLength =
    originalLength || (typeof output === 'string' ? output.length : truncatedOutput.length)

  return (
    <div>
      <TerminalContainer>
        {visibleLines.map((line, i) => {
          const trimmed = line.trim()
          return ABSOLUTE_GLOB_LINE_RE.test(trimmed) ? (
            <div key={i}>
              <ClickableFilePath path={trimmed} />
            </div>
          ) : (
            <div key={i}>{line}</div>
          )
        })}
      </TerminalContainer>
      {(isBudgetTruncated || isLineTruncated) && <TruncatedIndicator originalLength={effectiveOriginalLength} />}
    </div>
  )
}

export function GlobTool({
  input,
  output
}: {
  input?: GlobToolInputType
  output?: GlobToolOutputType
}): ResolvedAgentToolPresentation {
  const hasBody = output !== undefined && output !== null && output !== ''

  return {
    key: AgentToolsType.Glob,
    header: <GlobToolHeader input={input} output={output} />,
    renderBody: hasBody ? () => <GlobToolBody output={output} /> : undefined
  }
}
