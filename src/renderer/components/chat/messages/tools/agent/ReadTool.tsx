import { getFilePreviewFileName } from '@renderer/utils/filePreview'

import ImageBlock from '../../blocks/ImageBlock'
import { AgentToolsType, type ResolvedAgentToolPresentation, type ToolRendererProps } from '../shared/agentToolTypes'
import { ClickableFilePath } from '../shared/ClickableFilePath'
import ToolHeader from '../ToolHeader'
import { extractReadToolImages } from './readToolImages'

export function ReadTool({ input, output, hasError }: ToolRendererProps<'Read'>): ResolvedAgentToolPresentation {
  const path = input?.file_path
  const line = input?.offset && input.offset > 0 ? input.offset : undefined
  const images = extractReadToolImages(output, { hasError })
  return {
    key: AgentToolsType.Read,
    header: <ToolHeader toolName={AgentToolsType.Read} hideDescription variant="collapse-label" showStatus={false} />,
    headerLink: path ? (
      <ClickableFilePath path={path} displayName={getFilePreviewFileName(path)} line={line} />
    ) : undefined,
    ...(images.length > 0 ? { inlineContent: <ImageBlock images={images} thumbnail className="mt-1.5" /> } : {})
  }
}
