import { useTranslation } from 'react-i18next'

import {
  AgentToolsType,
  type BashToolInput as BashToolInputType,
  type BashToolOutput as BashToolOutputType
} from '../shared/agentToolTypes'
import { SkeletonValue, TruncatedIndicator } from '../shared/GenericTools'
import type { ToolDisclosureItem } from '../shared/ToolDisclosure'
import { truncateOutput } from '../shared/truncateOutput'
import ToolHeader from '../ToolHeader'
import { TerminalOutput } from './TerminalOutput'

export function BashTool({
  input,
  output,
  hasError,
  terminal
}: {
  input?: BashToolInputType
  output?: BashToolOutputType
  hasError?: boolean
  terminal?: { truncated?: boolean; exitCode?: number; signal?: string }
}): ToolDisclosureItem {
  const { t } = useTranslation()
  const command = input?.command
  const { data: truncatedOutput, isTruncated, originalLength } = truncateOutput(output)

  return {
    key: AgentToolsType.Bash,
    label: <ToolHeader toolName={AgentToolsType.Bash} args={input} variant="collapse-label" showStatus={false} />,
    children: (
      <div className="flex flex-col gap-3">
        {/* Command 输入区域 */}
        {command && (
          <div>
            <div className="mb-1 font-medium text-muted-foreground text-xs">{t('message.tools.sections.command')}</div>
            <TerminalOutput content={command} commandMode maxHeight="10rem" />
          </div>
        )}

        {/* Output 输出区域 */}
        {truncatedOutput ? (
          <div>
            <div className="mb-1 font-medium text-muted-foreground text-xs">
              {t(hasError ? 'message.tools.status.error' : 'message.tools.sections.output')}
            </div>
            <TerminalOutput content={truncatedOutput} maxHeight="15rem" />
            {isTruncated && <TruncatedIndicator originalLength={originalLength} />}
          </div>
        ) : (
          <SkeletonValue value={null} width="100%" fallback={null} />
        )}
        {terminal && (terminal.exitCode !== undefined || terminal.signal || terminal.truncated) && (
          <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
            {terminal.exitCode !== undefined && <span>exit {terminal.exitCode}</span>}
            {terminal.signal && <span>signal {terminal.signal}</span>}
            {terminal.truncated && <span>{t('common.truncated', 'Truncated')}</span>}
          </div>
        )}
      </div>
    )
  }
}
