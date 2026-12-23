import { getFilePreviewFileName } from '@renderer/utils/filePreview'

import type { EditToolInput, EditToolOutput, ResolvedAgentToolPresentation } from '../shared/agentToolTypes'
import { AgentToolsType } from '../shared/agentToolTypes'
import { ClickableFilePath } from '../shared/ClickableFilePath'
import ToolHeader from '../ToolHeader'
import { AgentFileDiffView } from './AgentFileDiffView'

function getEditLocation(input?: EditToolInput) {
  const start = input?.new_start_line
  if (!start || !Number.isSafeInteger(start) || start < 1 || input?.replace_all || !input?.new_string) return undefined

  // A patch can include unchanged lines on both sides of the edit.
  const before = (input.old_string ?? '').split(/\r?\n/)
  const after = input.new_string.split(/\r?\n/)
  if (before.at(-1) === '') before.pop()
  if (after.at(-1) === '') after.pop()
  let first = 0
  while (first < after.length && before[first] === after[first]) first++
  while (after.length > first && before.length > first && before.at(-1) === after.at(-1)) {
    before.pop()
    after.pop()
  }
  if (first === after.length) return undefined

  const line = start + first
  const endLine = start + after.length - 1
  return endLine > line ? { line, endLine } : { line }
}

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
