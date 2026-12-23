import { getFilePreviewFileName } from '@renderer/utils/filePreview'

import {
  AgentToolsType,
  type WriteToolInput,
  type WriteToolOutput,
  type ResolvedAgentToolPresentation
} from '../shared/agentToolTypes'
import { ClickableFilePath } from '../shared/ClickableFilePath'
import ToolHeader from '../ToolHeader'

export function WriteTool({
  input,
  output,
  hasError
}: {
  input?: WriteToolInput
  output?: WriteToolOutput
  hasError?: boolean
}): ResolvedAgentToolPresentation {
  const path = input?.file_path
  return {
    key: AgentToolsType.Write,
    header: <ToolHeader toolName={AgentToolsType.Write} hideDescription variant="collapse-label" showStatus={false} />,
    headerLink: path ? (
      <ClickableFilePath
        path={path}
        displayName={getFilePreviewFileName(path)}
        interactive={output !== undefined && !hasError}
      />
    ) : undefined
  }
}
