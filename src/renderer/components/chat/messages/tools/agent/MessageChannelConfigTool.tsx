import { useMemo } from 'react'

import ImageBlock from '@renderer/components/chat/messages/blocks/ImageBlock'

import { getChannelAuthQrResult } from '../channelConfigTool'
import { normalizeToolOutput } from '../model/normalizeToolOutput'
import type { ToolCallView, ToolExecutionState } from '../model/toolCallView'
import { useToolCallPreview } from '../useToolCallPreview'
import { AgentExecutionTimeline } from './AgentExecutionTimeline'

function withStrippedQrResponse(view: ToolCallView, strippedResponse: unknown): ToolCallView {
  const nextOutput = normalizeToolOutput({ rawOutput: strippedResponse }) ?? {
    storage: 'inline',
    raw: strippedResponse,
    isError: false
  }

  let nextExecution: ToolExecutionState
  switch (view.execution.phase) {
    case 'running':
      nextExecution = { phase: 'running', preliminaryOutput: nextOutput }
      break
    case 'done':
      nextExecution = { phase: 'done', output: nextOutput }
      break
    case 'error':
      nextExecution = {
        phase: 'error',
        ...(view.execution.errorText ? { errorText: view.execution.errorText } : {}),
        output: nextOutput
      }
      break
    case 'denied':
      nextExecution = {
        phase: 'denied',
        ...(view.execution.reason ? { reason: view.execution.reason } : {}),
        output: nextOutput
      }
      break
    case 'aborted':
      nextExecution = { phase: 'aborted', output: nextOutput }
      break
    default:
      return view
  }
  return { ...view, execution: nextExecution }
}

export function MessageChannelConfigTool({ view: originalView }: { view: ToolCallView }) {
  const { view } = useToolCallPreview(originalView)
  const qrResult = useMemo(() => getChannelAuthQrResult(view), [view])

  if (!qrResult) {
    return <AgentExecutionTimeline view={view} />
  }

  const strippedView = withStrippedQrResponse(view, qrResult.responseWithoutImages)
  return (
    <div className="group/tool my-px flex flex-col gap-1">
      <AgentExecutionTimeline view={strippedView} />
      <ImageBlock images={qrResult.images} isSingle={qrResult.images.length === 1} />
    </div>
  )
}
