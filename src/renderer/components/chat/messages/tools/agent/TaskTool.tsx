import { useTranslation } from 'react-i18next'

import { StaticMarkdown } from '@renderer/components/markdown'

import { AgentToolsType, type ResolvedAgentToolPresentation, type ToolRendererProps } from '../shared/agentToolTypes'
import { SkeletonValue, TruncatedIndicator } from '../shared/GenericTools'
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

function TaskTextOutput({ text }: { text: string }) {
  const { t } = useTranslation()
  return (
    <div>
      <div className="mb-1 font-medium text-muted-foreground text-xs">{t('message.tools.sections.output')}</div>
      <div className="rounded-md bg-muted/30 p-2">
        <StaticMarkdown>{text}</StaticMarkdown>
      </div>
    </div>
  )
}

function TaskOutputHeader({ input }: { input?: ToolRendererProps<typeof AgentToolsType.TaskOutput>['input'] }) {
  const { t } = useTranslation()
  const taskId = input?.taskId ?? input?.task_id
  const taskTarget = getTaskTargetLabel(taskId, t)

  return (
    <ToolHeader
      toolName={AgentToolsType.TaskOutput}
      args={input}
      params={<SkeletonValue value={taskTarget} width="150px" />}
      variant="collapse-label"
      showStatus={false}
    />
  )
}

function TaskOutputBody({ output }: { output?: ToolRendererProps<typeof AgentToolsType.TaskOutput>['output'] }) {
  const { data: truncatedText, isTruncated, originalLength } = truncateOutput(output)
  if (!truncatedText) return null

  return (
    <div>
      <TaskTextOutput text={truncatedText} />
      {isTruncated && <TruncatedIndicator originalLength={originalLength} />}
    </div>
  )
}

export function TaskOutputTool({
  input,
  output
}: ToolRendererProps<typeof AgentToolsType.TaskOutput>): ResolvedAgentToolPresentation {
  const hasBody = output !== undefined && output !== null && output !== ''

  return {
    key: AgentToolsType.TaskOutput,
    header: <TaskOutputHeader input={input} />,
    renderBody: hasBody ? () => <TaskOutputBody output={output} /> : undefined
  }
}

function TaskStopHeader({
  input,
  taskId
}: {
  input?: ToolRendererProps<typeof AgentToolsType.TaskStop>['input']
  taskId?: string
}) {
  const { t } = useTranslation()
  const taskTarget = getTaskTargetLabel(taskId, t)

  return (
    <ToolHeader
      toolName={AgentToolsType.TaskStop}
      args={input}
      params={<SkeletonValue value={taskTarget} width="150px" />}
      variant="collapse-label"
      showStatus={false}
    />
  )
}

export function TaskStopTool({
  input,
  output
}: ToolRendererProps<typeof AgentToolsType.TaskStop>): ResolvedAgentToolPresentation {
  const outputData = isTaskStopOutputObject(output) ? output : undefined
  const taskId = outputData?.task_id ?? input?.taskId ?? input?.task_id ?? input?.shell_id
  const message = outputData?.message

  return {
    key: AgentToolsType.TaskStop,
    header: <TaskStopHeader input={input} taskId={taskId} />,
    renderBody: message ? () => <TaskTextOutput text={message} /> : undefined
  }
}
