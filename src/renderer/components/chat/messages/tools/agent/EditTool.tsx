import { getFilePreviewFileName } from '@renderer/utils/filePreview'

import type { EditToolInput, EditToolOutput, ResolvedAgentToolPresentation } from '../shared/agentToolTypes'
import { AgentToolsType } from '../shared/agentToolTypes'
import { ClickableFilePath } from '../shared/ClickableFilePath'
import ToolHeader from '../ToolHeader'
import { AgentFileDiffView } from './AgentFileDiffView'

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

function EditToolBody({ input, output }: { input?: EditToolInput; output?: EditToolOutput }) {
  const outputText = typeof output === 'string' ? output : undefined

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
      ]}>
      {outputText}
    </AgentFileDiffView>
  )
}

export function EditTool({
  input,
  output
}: {
  input?: EditToolInput
  output?: EditToolOutput
}): ResolvedAgentToolPresentation {
  const filename = input?.file_path ? getFilePreviewFileName(input.file_path) : undefined

  return {
    key: AgentToolsType.Edit,
    header: <EditToolHeader input={input} />,
    headerLink: input?.file_path ? <ClickableFilePath path={input.file_path} displayName={filename} /> : undefined,
    headerTrailing:
      input?.file_path && input.replace_all ? (
        <span className="shrink-0 font-mono text-[11px] text-muted-foreground">replace_all</span>
      ) : undefined,
    renderBody: () => <EditToolBody input={input} output={output} />
  }
}
