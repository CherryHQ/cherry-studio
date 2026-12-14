import { Badge } from '@cherrystudio/ui'
import { StaticMarkdown } from '@renderer/components/markdown'

import type {
  NotebookEditToolInput,
  NotebookEditToolOutput,
  ResolvedAgentToolPresentation
} from '../shared/agentToolTypes'
import { AgentToolsType } from '../shared/agentToolTypes'
import { ClickableFilePath } from '../shared/ClickableFilePath'
import { TruncatedIndicator } from '../shared/GenericTools'
import { truncateOutput } from '../shared/truncateOutput'
import ToolHeader from '../ToolHeader'

function NotebookEditHeader({ input }: { input?: NotebookEditToolInput }) {
  return (
    <div className="flex items-center gap-2">
      <ToolHeader toolName={AgentToolsType.NotebookEdit} args={input} variant="collapse-label" showStatus={false} />
      <Badge variant="secondary">
        {input?.notebook_path ? <ClickableFilePath path={input.notebook_path} /> : undefined}
      </Badge>
    </div>
  )
}

function NotebookEditBody({ output }: { output?: NotebookEditToolOutput }) {
  const { data: truncatedOutput, isTruncated, originalLength } = truncateOutput(output)

  return (
    <div>
      <StaticMarkdown>{truncatedOutput}</StaticMarkdown>
      {isTruncated && <TruncatedIndicator originalLength={originalLength} />}
    </div>
  )
}

export function NotebookEditTool({
  input,
  output
}: {
  input?: NotebookEditToolInput
  output?: NotebookEditToolOutput
}): ResolvedAgentToolPresentation {
  const hasBody = output !== undefined && output !== null && output !== ''

  return {
    key: AgentToolsType.NotebookEdit,
    header: <NotebookEditHeader input={input} />,
    renderBody: hasBody ? () => <NotebookEditBody output={output} /> : undefined
  }
}
