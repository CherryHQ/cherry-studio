import { getFilePreviewFileName } from '@renderer/utils/filePreview'

import type { MultiEditToolInput, MultiEditToolOutput, ResolvedAgentToolPresentation } from '../shared/agentToolTypes'
import { AgentToolsType } from '../shared/agentToolTypes'
import { ClickableFilePath } from '../shared/ClickableFilePath'
import ToolHeader from '../ToolHeader'
import { AgentFileDiffView } from './AgentFileDiffView'
import { getEditLocation } from './editLocation'

function MultiEditToolHeader({ input }: { input?: MultiEditToolInput }) {
  return (
    <ToolHeader
      toolName={AgentToolsType.MultiEdit}
      args={input}
      hideDescription={Boolean(input?.file_path)}
      variant="collapse-label"
      showStatus={false}
    />
  )
}

function MultiEditToolBody({ input }: { input?: MultiEditToolInput }) {
  const edits = Array.isArray(input?.edits) ? input.edits : []

  return (
    <AgentFileDiffView
      filePath={input?.file_path}
      hunks={edits.map((edit) => ({
        oldString: edit.old_string,
        newString: edit.new_string,
        ...(edit.old_start_line !== undefined && { oldStartLine: edit.old_start_line }),
        ...(edit.new_start_line !== undefined && { newStartLine: edit.new_start_line })
      }))}
    />
  )
}

export function MultiEditTool({
  input,
  hasError
}: {
  hasError?: boolean
  input?: MultiEditToolInput
  output?: MultiEditToolOutput
}): ResolvedAgentToolPresentation {
  const location = !hasError && input?.edits?.length === 1 ? getEditLocation(input.edits[0]) : undefined
  const hasReplaceAll = Array.isArray(input?.edits) && input.edits.some((edit) => edit.replace_all)

  return {
    key: AgentToolsType.MultiEdit,
    header: <MultiEditToolHeader input={input} />,
    headerLink: input?.file_path ? (
      <ClickableFilePath path={input.file_path} displayName={getFilePreviewFileName(input.file_path)} {...location} />
    ) : undefined,
    headerTrailing:
      input?.file_path && hasReplaceAll ? (
        <span className="shrink-0 font-mono text-[11px] text-muted-foreground">replace_all</span>
      ) : undefined,
    renderBody: () => <MultiEditToolBody input={input} />
  }
}
