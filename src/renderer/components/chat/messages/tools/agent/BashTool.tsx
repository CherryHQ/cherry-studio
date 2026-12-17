import { useTranslation } from 'react-i18next'

import {
  AgentToolsType,
  type BashToolInput as BashToolInputType,
  type BashToolOutput as BashToolOutputType,
  type ResolvedAgentToolPresentation
} from '../shared/agentToolTypes'
import { SkeletonValue, TruncatedIndicator } from '../shared/GenericTools'
import { truncateOutput } from '../shared/truncateOutput'
import ToolHeader from '../ToolHeader'
import { LazyTerminalOutput } from './LazyTerminalOutput'
import { TerminalMetadataBadges } from './TerminalChrome'

interface BashToolProps {
  input?: BashToolInputType
  output?: BashToolOutputType
  hasError?: boolean
  terminal?: { truncated?: boolean; exitCode?: number; signal?: string }
}

function BashToolHeader({ input }: { input?: BashToolInputType }) {
  return <ToolHeader toolName={AgentToolsType.Bash} args={input} variant="collapse-label" showStatus={false} />
}

function BashToolBody({ input, output, hasError, terminal }: BashToolProps) {
  const { t } = useTranslation()
  const command = input?.command
  const { data: truncatedOutput, isTruncated, originalLength } = truncateOutput(output)

  return (
    <div className="flex flex-col gap-3">
      {command && (
        <div>
          <div className="mb-1 font-medium text-muted-foreground text-xs">{t('message.tools.sections.command')}</div>
          <LazyTerminalOutput content={command} commandMode maxHeight="10rem" />
        </div>
      )}

      {truncatedOutput ? (
        <div>
          <div className="mb-1 font-medium text-muted-foreground text-xs">
            {t(hasError ? 'message.tools.status.error' : 'message.tools.sections.output')}
          </div>
          <LazyTerminalOutput content={truncatedOutput} maxHeight="15rem" />
          {isTruncated && <TruncatedIndicator originalLength={originalLength} />}
        </div>
      ) : (
        <SkeletonValue value={null} width="100%" fallback={null} />
      )}
      {terminal && (
        <TerminalMetadataBadges exitCode={terminal.exitCode} signal={terminal.signal} truncated={terminal.truncated} />
      )}
    </div>
  )
}

export function BashTool({ input, output, hasError, terminal }: BashToolProps): ResolvedAgentToolPresentation {
  const hasBody = Boolean(input?.command || (output !== undefined && output !== null && output !== '') || terminal)

  return {
    key: AgentToolsType.Bash,
    header: <BashToolHeader input={input} />,
    renderBody: hasBody
      ? () => <BashToolBody input={input} output={output} hasError={hasError} terminal={terminal} />
      : undefined
  }
}
