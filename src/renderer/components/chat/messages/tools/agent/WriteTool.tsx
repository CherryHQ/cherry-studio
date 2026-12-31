import { getFilePreviewFileName } from '@renderer/utils/filePreview'

import {
  AgentToolsType,
  type WriteToolInput,
  type WriteToolOutput,
  type ResolvedAgentToolPresentation
} from '../shared/agentToolTypes'
import { ClickableFilePath } from '../shared/ClickableFilePath'
import type { ToolStatus } from '../shared/GenericTools'
import ToolHeader from '../ToolHeader'

export function WriteTool({
  input,
  output,
  status,
  hasError
}: {
  input?: WriteToolInput
  output?: WriteToolOutput
  status?: ToolStatus
  hasError?: boolean
}): ResolvedAgentToolPresentation {
  const path = input?.file_path
  const completed = status === undefined ? output !== undefined : status === 'done'
  return {
    key: AgentToolsType.Write,
    header: <ToolHeader toolName={AgentToolsType.Write} hideDescription variant="collapse-label" showStatus={false} />,
    headerLink: path ? (
      <ClickableFilePath path={path} displayName={getFilePreviewFileName(path)} interactive={completed && !hasError} />
    ) : undefined
  }
}
