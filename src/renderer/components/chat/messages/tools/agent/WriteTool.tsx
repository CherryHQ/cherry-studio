import { lazy, Suspense } from 'react'

import { getLanguageByFilePath } from '@renderer/utils/codeLanguage'
import { getFilePreviewFileName } from '@renderer/utils/filePreview'

import {
  AgentToolsType,
  type ResolvedAgentToolPresentation,
  type WriteToolInput,
  type WriteToolOutput
} from '../shared/agentToolTypes'
import { ClickableFilePath } from '../shared/ClickableFilePath'
import { SkeletonValue } from '../shared/GenericTools'
import ToolHeader from '../ToolHeader'

const LazyCodeViewer = lazy(() => import('@renderer/components/CodeViewer'))

function WriteToolHeader({
  input,
  output,
  hasError
}: {
  input?: WriteToolInput
  output?: WriteToolOutput
  hasError?: boolean
}) {
  const filename = input?.file_path ? getFilePreviewFileName(input.file_path) : undefined
  // Keep path inert until write succeeds; failed or streaming writes haven't produced the target file.
  const fileWritten = output !== undefined && !hasError

  return (
    <ToolHeader
      toolName={AgentToolsType.Write}
      args={input}
      params={
        <SkeletonValue
          value={
            input?.file_path ? (
              <ClickableFilePath path={input.file_path} displayName={filename} interactive={fileWritten} />
            ) : undefined
          }
          width="200px"
        />
      }
      variant="collapse-label"
      showStatus={false}
    />
  )
}

function WriteToolBody({ input }: { input?: WriteToolInput }) {
  if (!input) {
    return <SkeletonValue value={null} width="100%" fallback={null} />
  }
  const language = getLanguageByFilePath(input.file_path ?? '')
  return (
    <Suspense fallback={null}>
      <LazyCodeViewer
        value={input.content ?? ''}
        language={language}
        expanded={false}
        wrapped={false}
        maxHeight={240}
        options={{ lineNumbers: true }}
      />
    </Suspense>
  )
}

export function WriteTool({
  input,
  output,
  hasError
}: {
  input?: WriteToolInput
  output?: WriteToolOutput
  hasError?: boolean
}): ResolvedAgentToolPresentation {
  return {
    key: AgentToolsType.Write,
    header: <WriteToolHeader input={input} output={output} hasError={hasError} />,
    renderBody: input ? () => <WriteToolBody input={input} /> : undefined
  }
}
