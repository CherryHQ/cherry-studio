import { getFilePreviewFileName } from '@renderer/utils/filePreview'

import type { MultiEditToolInput, MultiEditToolOutput, ResolvedAgentToolPresentation } from '../shared/agentToolTypes'
import { AgentToolsType } from '../shared/agentToolTypes'
import { ClickableFilePath } from '../shared/ClickableFilePath'
import ToolHeader from '../ToolHeader'
import { AgentFileDiffView } from './AgentFileDiffView'

function MultiEditToolHeader({ input }: { input?: MultiEditToolInput }) {
  const filename = input?.file_path ? getFilePreviewFileName(input.file_path) : undefined
  const hasReplaceAll = Array.isArray(input?.edits) && input.edits.some((edit) => edit.replace_all)

  return (
    <ToolHeader
      toolName={AgentToolsType.MultiEdit}
      args={input}
      params={
        input?.file_path ? (
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <ClickableFilePath path={input.file_path} displayName={filename} />
            {hasReplaceAll && <span className="shrink-0 font-mono text-[11px] text-muted-foreground">replace_all</span>}
          </span>
        ) : undefined
      }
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
        newString: edit.new_string
      }))}
    />
  )
}

export function MultiEditTool({
  input
}: {
  input?: MultiEditToolInput
  output?: MultiEditToolOutput
}): ResolvedAgentToolPresentation {
  return {
    key: AgentToolsType.MultiEdit,
    header: <MultiEditToolHeader input={input} />,
    renderBody: () => <MultiEditToolBody input={input} />
  }
}
