import type { ReactElement } from 'react'

import { isDeferredToolOutput, isPersistedToolOutput } from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'

import { getAgentConfigToolKind } from '../model/agentConfigTool'
import { getAgentNavigateResult, isAgentNavigateResponse, isAgentNavigateResultPart } from '../model/navigateResult'
import {
  getPrepareDiagnosticReportResult,
  isPrepareDiagnosticReportResultPart,
  isPrepareDiagnosticReportToolResponse
} from '../model/prepareDiagnosticReportResult'
import { getResourceIdentityResult, isResourceIdentityResultPart } from '../model/resourceIdentityResult'
import {
  getScheduledTaskResult,
  isScheduledTaskResultPart,
  isTaskWriteToolResponse
} from '../model/scheduledTaskResult'
import { getToolCallRawOutput, type ToolCallView } from '../model/toolCallView'
import { NavigateToolInline } from '../NavigateTool'
import { useToolCallPreview } from '../useToolCallPreview'
import { PrepareDiagnosticReportTool } from './PrepareDiagnosticReportTool'
import { ResourceIdentityCard } from './ResourceIdentityCard'
import { ScheduledTaskToolInline } from './ScheduledTaskTool'

interface AgentInlineResultPresentation {
  readonly matches: (view: ToolCallView) => boolean
  readonly isResultPart: (part: CherryMessagePart) => boolean
  readonly renderResult: (view: ToolCallView) => ReactElement | undefined
}

const AGENT_INLINE_RESULT_PRESENTATIONS = [
  {
    isResultPart: isAgentNavigateResultPart,
    matches: isAgentNavigateResponse,
    renderResult: (view) => {
      const result = getAgentNavigateResult(view)
      return result ? <NavigateToolInline variant="card" input={result.input} output={result.output} /> : undefined
    }
  },
  {
    isResultPart: isPrepareDiagnosticReportResultPart,
    matches: isPrepareDiagnosticReportToolResponse,
    renderResult: (view) => {
      const result = getPrepareDiagnosticReportResult(view)
      return result ? <PrepareDiagnosticReportTool result={result} /> : undefined
    }
  },
  {
    isResultPart: isResourceIdentityResultPart,
    matches: (view) => Boolean(getAgentConfigToolKind(view)),
    renderResult: (view) => {
      const result = getResourceIdentityResult(view)
      return result ? <ResourceIdentityCard result={result} /> : undefined
    }
  },
  {
    isResultPart: isScheduledTaskResultPart,
    matches: isTaskWriteToolResponse,
    renderResult: (view) => {
      const result = getScheduledTaskResult(view)
      return result ? <ScheduledTaskToolInline result={result} /> : undefined
    }
  }
] satisfies readonly AgentInlineResultPresentation[]

export const agentInlineResultPresentationRegistry = {
  isResultPart(part: CherryMessagePart): boolean {
    return AGENT_INLINE_RESULT_PRESENTATIONS.some((presentation) => presentation.isResultPart(part))
  },
  renderResult(view: ToolCallView): ReactElement | undefined {
    const rawOutput = getToolCallRawOutput(view)
    for (const presentation of AGENT_INLINE_RESULT_PRESENTATIONS) {
      if (presentation.matches(view) && (isDeferredToolOutput(rawOutput) || isPersistedToolOutput(rawOutput))) {
        return <PreviewResult presentation={presentation} view={view} />
      }
      const result = presentation.renderResult(view)
      if (result) return result
    }
    return undefined
  }
}

function PreviewResult({ presentation, view }: { presentation: AgentInlineResultPresentation; view: ToolCallView }) {
  const preview = useToolCallPreview(view)
  return presentation.renderResult(preview.view) ?? null
}
