import { getFilePreviewFileName } from '@renderer/utils/filePreview'

import type { EditToolInput, EditToolOutput, ResolvedAgentToolPresentation } from '../shared/agentToolTypes'
import { AgentToolsType } from '../shared/agentToolTypes'
import { ClickableFilePath } from '../shared/ClickableFilePath'
import ToolHeader from '../ToolHeader'
import { AgentFileDiffView } from './AgentFileDiffView'

function EditToolHeader({ input }: { input?: EditToolInput }) {
  const filename = input?.file_path ? getFilePreviewFileName(input.file_path) : undefined

  return (
    <ToolHeader
      toolName={AgentToolsType.Edit}
      args={input}
      params={
        input?.file_path ? (
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <ClickableFilePath path={input.file_path} displayName={filename} />
            {input.replace_all && (
              <span className="shrink-0 font-mono text-[11px] text-muted-foreground">replace_all</span>
            )}
          </span>
        ) : undefined
      }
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
          newString: input?.new_string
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
  return {
    key: AgentToolsType.Edit,
    header: <EditToolHeader input={input} />,
    renderBody: () => <EditToolBody input={input} output={output} />
  }
}
