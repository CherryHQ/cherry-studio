import { getFilePreviewFileName } from '@renderer/utils/filePreview'

import type { EditToolInput, EditToolOutput, ResolvedAgentToolPresentation } from '../shared/agentToolTypes'
import { AgentToolsType } from '../shared/agentToolTypes'
import { ClickableFilePath } from '../shared/ClickableFilePath'
import ToolHeader from '../ToolHeader'
import { AgentFileDiffView, type AgentFileDiffHunk } from './AgentFileDiffView'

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

function EditToolBody({
  input,
  output,
  hunks
}: {
  input?: EditToolInput
  output?: EditToolOutput
  hunks?: AgentFileDiffHunk[]
}) {
  const outputText = typeof output === 'string' ? output : undefined
  const resolvedHunks =
    hunks && hunks.length > 0
      ? hunks
      : [
          {
            oldString: input?.old_string,
            newString: input?.new_string
          }
        ]

  return (
    <AgentFileDiffView filePath={input?.file_path} hunks={resolvedHunks}>
      {outputText}
    </AgentFileDiffView>
  )
}

export function EditTool({
  input,
  output,
  hunks
}: {
  input?: EditToolInput
  output?: EditToolOutput
  hunks?: AgentFileDiffHunk[]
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
    renderBody: () => <EditToolBody input={input} output={output} hunks={hunks} />
  }
}
