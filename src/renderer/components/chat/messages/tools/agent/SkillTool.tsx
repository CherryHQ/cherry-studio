import { useTranslation } from 'react-i18next'

import {
  AgentToolsType,
  type ResolvedAgentToolPresentation,
  type SkillToolInput,
  type SkillToolOutput
} from '../shared/agentToolTypes'
import { SkeletonValue, TruncatedIndicator } from '../shared/GenericTools'
import { truncateOutput } from '../shared/truncateOutput'
import ToolHeader from '../ToolHeader'

function SkillToolHeader({ input }: { input?: SkillToolInput }) {
  const skillName = input?.skill ?? input?.name

  return (
    <ToolHeader
      toolName={AgentToolsType.Skill}
      args={input}
      params={<SkeletonValue value={skillName} width="150px" />}
      variant="collapse-label"
      showStatus={false}
    />
  )
}

function SkillToolBody({ input, output }: { input?: SkillToolInput; output?: SkillToolOutput }) {
  const { t } = useTranslation()
  const { data: truncatedOutput, isTruncated, originalLength } = truncateOutput(output)

  return (
    <div className="flex flex-col gap-3">
      {input?.args && (
        <div>
          <div className="mb-1 text-xs font-medium text-muted-foreground">{t('message.tools.sections.args')}</div>
          <div className="max-h-40 overflow-y-auto rounded-md bg-muted/50 p-2">
            <code className="font-mono text-xs break-all whitespace-pre-wrap">{input.args}</code>
          </div>
        </div>
      )}

      {truncatedOutput ? (
        <div>
          <div className="mb-1 text-xs font-medium text-muted-foreground">{t('message.tools.sections.output')}</div>
          <div className="max-h-60 overflow-y-auto rounded-md bg-muted/30 p-2">
            <pre className="font-mono text-xs whitespace-pre-wrap">{truncatedOutput}</pre>
          </div>
          {isTruncated && <TruncatedIndicator originalLength={originalLength} />}
        </div>
      ) : (
        <SkeletonValue value={null} width="100%" fallback={null} />
      )}
    </div>
  )
}

export function SkillTool({
  input,
  output
}: {
  input?: SkillToolInput
  output?: SkillToolOutput
}): ResolvedAgentToolPresentation {
  const hasBody = Boolean(input?.args || (output !== undefined && output !== null && output !== ''))

  return {
    key: AgentToolsType.Skill,
    header: <SkillToolHeader input={input} />,
    renderBody: hasBody ? () => <SkillToolBody input={input} output={output} /> : undefined
  }
}
