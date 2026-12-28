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
import { TerminalContainer } from './TerminalChrome'

const MAX_GLOB_LINES = 200
const ABSOLUTE_GLOB_LINE_RE = /^(?:\/(?!\/)|[A-Za-z]:[\\/])/

function GlobToolHeader({ input }: { input?: GlobToolInputType }) {
  const searchPath = input?.path?.trim()
  const params = searchPath && input?.pattern ? <span className="truncate">{input.pattern}</span> : undefined

  return (
    <ToolHeader
      toolName={AgentToolsType.Glob}
      args={input}
      hideDescription={Boolean(searchPath)}
      params={params}
      variant="collapse-label"
      showStatus={false}
    />
  )
}

function GlobToolTrailing({ output }: { output?: GlobToolOutputType }) {
  const { t } = useTranslation()
  if (!output) return null
  const lineCount = countLines(output)
  return (
    <span className="shrink-0 whitespace-nowrap font-normal text-[13px] text-muted-foreground">
      {t('message.tools.units.file', { count: lineCount })}
    </span>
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
  const searchPath = input?.path?.trim()
  const hasBody = output !== undefined && output !== null && output !== ''

  return {
    key: AgentToolsType.Glob,
    header: <GlobToolHeader input={input} />,
    headerLink: searchPath ? (
      <ClickableFilePath path={searchPath} displayName={getFilePreviewFileName(searchPath) || searchPath} />
    ) : undefined,
    headerTrailing: output ? <GlobToolTrailing output={output} /> : undefined,
    renderBody: hasBody ? () => <GlobToolBody output={output} /> : undefined
  }
}
