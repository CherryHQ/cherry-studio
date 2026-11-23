import { useTranslation } from 'react-i18next'

import { AgentToolsType, type GrepToolInput, type GrepToolOutput } from '../shared/agentToolTypes'
import { ClickableFilePath } from '../shared/ClickableFilePath'
import { TruncatedIndicator } from '../shared/GenericTools'
import type { ToolDisclosureItem } from '../shared/ToolDisclosure'
import { countLines, truncateOutput } from '../shared/truncateOutput'
import ToolHeader from '../ToolHeader'
import { TerminalContainer } from './TerminalOutput'

const FILE_PATH_RE = /^(\/[\w./@+-][^:]*[^:])(:.*)?$/

export function GrepTool({ input, output }: { input?: GrepToolInput; output?: GrepToolOutput }): ToolDisclosureItem {
  const { t } = useTranslation()
  // 如果有输出，计算结果行数
  const resultLines = countLines(output)
  const { data: truncatedOutput, isTruncated, originalLength } = truncateOutput(output)

  return {
    key: AgentToolsType.Grep,
    label: (
      <ToolHeader
        toolName={AgentToolsType.Grep}
        args={input}
        stats={output ? t('message.tools.units.line', { count: resultLines }) : undefined}
        variant="collapse-label"
        showStatus={false}
      />
    ),
    children: (
      <div>
        <TerminalContainer>
          {truncatedOutput?.split('\n').map((line, i) => {
            const match = line.match(FILE_PATH_RE)

            if (match) {
              return (
                <div key={i}>
                  <ClickableFilePath path={match[1]} />
                  {match[2] ?? ''}
                </div>
              )
            }

            return <div key={i}>{line}</div>
          })}
        </TerminalContainer>
        {isTruncated && <TruncatedIndicator originalLength={originalLength} />}
      </div>
    )
  }
}
