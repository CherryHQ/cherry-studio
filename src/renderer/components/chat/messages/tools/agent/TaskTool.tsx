import { useTranslation } from 'react-i18next'

import { StaticMarkdown } from '@renderer/components/markdown'

import { AgentToolsType, type ToolRendererProps } from '../shared/agentToolTypes'
import { SkeletonValue, TruncatedIndicator } from '../shared/GenericTools'
import type { ToolDisclosureItem } from '../shared/ToolDisclosure'
import { truncateOutput } from '../shared/truncateOutput'
import ToolHeader from '../ToolHeader'

type TaskStopOutputObject = Exclude<NonNullable<ToolRendererProps<typeof AgentToolsType.TaskStop>['output']>, string>

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isTaskStopOutputObject(
  output: ToolRendererProps<typeof AgentToolsType.TaskStop>['output']
): output is TaskStopOutputObject {
  return isObject(output) && 'message' in output
}

function getTaskTargetLabel(taskId: string | undefined, t: ReturnType<typeof useTranslation>['t']): string | undefined {
  return taskId ? t('message.tools.activity.taskId', { id: taskId }) : undefined
}

function TaskTextOutput({ text, t }: { text: string; t: ReturnType<typeof useTranslation>['t'] }) {
  return (
    <div>
      <div className="mb-1 font-medium text-muted-foreground text-xs">{t('message.tools.sections.output')}</div>
      <div className="rounded-md bg-muted/30 p-2">
        <StaticMarkdown>{text}</StaticMarkdown>
      </div>
    </div>
  )
}

export function TaskOutputTool({
  input,
  output
}: ToolRendererProps<typeof AgentToolsType.TaskOutput>): ToolDisclosureItem {
  const { t } = useTranslation()
  const { data: truncatedText, isTruncated, originalLength } = truncateOutput(output)
  const taskTarget = getTaskTargetLabel(input?.task_id, t)

  return {
    key: AgentToolsType.TaskOutput,
    label: (
      <ToolHeader
        toolName={AgentToolsType.TaskOutput}
        args={input}
        params={<SkeletonValue value={taskTarget} width="150px" />}
        variant="collapse-label"
        showStatus={false}
      />
    ),
    children: truncatedText ? (
      <div>
        <TaskTextOutput text={truncatedText} t={t} />
        {isTruncated && <TruncatedIndicator originalLength={originalLength} />}
      </div>
    ) : undefined
  }
}

export function TaskStopTool({ input, output }: ToolRendererProps<typeof AgentToolsType.TaskStop>): ToolDisclosureItem {
  const { t } = useTranslation()
  const outputData = isTaskStopOutputObject(output) ? output : undefined
  const taskId = outputData?.task_id ?? input?.task_id ?? input?.shell_id
  const taskTarget = getTaskTargetLabel(taskId, t)

  return {
    key: AgentToolsType.TaskStop,
    label: (
      <ToolHeader
        toolName={AgentToolsType.TaskStop}
        args={input}
        params={<SkeletonValue value={taskTarget} width="150px" />}
        variant="collapse-label"
        showStatus={false}
      />
    ),
    children: outputData?.message ? <TaskTextOutput text={outputData.message} t={t} /> : undefined
  }
}
