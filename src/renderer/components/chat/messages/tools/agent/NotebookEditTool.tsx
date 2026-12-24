import { Badge } from '@cherrystudio/ui'
import { StaticMarkdown } from '@renderer/components/markdown'
import { getFilePreviewFileName } from '@renderer/utils/filePreview'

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
    <ToolHeader
      toolName={AgentToolsType.NotebookEdit}
      args={input}
      hideDescription={Boolean(input?.notebook_path)}
      variant="collapse-label"
      showStatus={false}
    />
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
    headerLink: input?.notebook_path ? (
      <Badge variant="secondary">
        <ClickableFilePath path={input.notebook_path} displayName={getFilePreviewFileName(input.notebook_path)} />
      </Badge>
    ) : undefined,
    renderBody: hasBody ? () => <NotebookEditBody output={output} /> : undefined
  }
}
