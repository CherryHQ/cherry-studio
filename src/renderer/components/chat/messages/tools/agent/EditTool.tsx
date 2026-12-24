import { getFilePreviewFileName } from '@renderer/utils/filePreview'

import type { EditToolInput, EditToolOutput, ResolvedAgentToolPresentation } from '../shared/agentToolTypes'
import { AgentToolsType } from '../shared/agentToolTypes'
import { ClickableFilePath } from '../shared/ClickableFilePath'
import ToolHeader from '../ToolHeader'
import { AgentFileDiffView } from './AgentFileDiffView'
import { getEditLocation } from './editLocation'
function EditToolHeader({ input }: { input?: EditToolInput }) {
  return (
    <ToolHeader
      toolName={AgentToolsType.Edit}
      args={input}
      hideDescription={Boolean(input?.file_path)}
      variant="collapse-label"
      showStatus={false}
    />
  )
}

function EditToolBody({ input }: { input?: EditToolInput; output?: EditToolOutput }) {
  return (
    <AgentFileDiffView
      filePath={input?.file_path}
      hunks={[
        {
          oldString: input?.old_string,
          newString: input?.new_string,
          ...(input?.old_start_line !== undefined && { oldStartLine: input.old_start_line }),
          ...(input?.new_start_line !== undefined && { newStartLine: input.new_start_line })
        }
      ]}
    />
  )
}

export function EditTool({
  input,
  hasError
}: {
  input?: EditToolInput
  output?: EditToolOutput
  hasError?: boolean
}): ResolvedAgentToolPresentation {
  const path = input?.file_path
  const location = hasError ? undefined : getEditLocation(input)
  return {
    key: AgentToolsType.Edit,
    header: <EditToolHeader input={input} />,
    headerLink: path ? (
      <ClickableFilePath path={path} displayName={getFilePreviewFileName(path)} {...location} />
    ) : undefined,
    headerTrailing:
      path && input.replace_all ? (
        <span className="shrink-0 font-mono text-[11px] text-muted-foreground">replace_all</span>
      ) : undefined,
    renderBody: () => <EditToolBody input={input} />
  }
}
