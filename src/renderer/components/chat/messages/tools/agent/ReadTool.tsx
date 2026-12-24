import { getFilePreviewFileName } from '@renderer/utils/filePreview'

import { AgentToolsType, type ReadToolInput, type ResolvedAgentToolPresentation } from '../shared/agentToolTypes'
import { ClickableFilePath } from '../shared/ClickableFilePath'
import ToolHeader from '../ToolHeader'

export function ReadTool({ input }: { input?: ReadToolInput }): ResolvedAgentToolPresentation {
  const path = input?.file_path
  const line = input?.offset && input.offset > 0 ? input.offset : undefined
  return {
    key: AgentToolsType.Read,
    header: <ToolHeader toolName={AgentToolsType.Read} hideDescription variant="collapse-label" showStatus={false} />,
    headerLink: path ? (
      <ClickableFilePath path={path} displayName={getFilePreviewFileName(path)} line={line} />
    ) : undefined
  }
}
