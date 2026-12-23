import { Ellipsis, Loader2, TriangleAlert } from 'lucide-react'
// 通用工具组件 - 减少重复代码
import { createContext, type ReactNode, use } from 'react'
import { useTranslation } from 'react-i18next'

import { Tooltip } from '@cherrystudio/ui'
import { SkeletonSpan } from '@renderer/components/Skeleton/InlineSkeleton'
import { technical, StreamText } from '@renderer/components/StreamText'
import { formatFileSize } from '@renderer/utils/file'

import type { ToolExecutionState } from '../model/toolCallView'

// Streaming context - 用于传递流式状态给子组件
export const StreamingContext = createContext<boolean>(false)
export const useIsStreaming = () => use(StreamingContext)

export { SkeletonSpan }

export function ToolText({ text, live }: { text: string; live?: boolean }) {
  const streaming = useIsStreaming()
  return <StreamText source={text} live={live ?? streaming} settings={technical} />
}

/**
 * SkeletonValue - 流式时显示 skeleton，否则显示值
 */
export function SkeletonValue({
  value,
  width = '60px',
  fallback
}: {
  value: ReactNode
  width?: string
  fallback?: ReactNode
}) {
  const isStreaming = useIsStreaming()

  if (value !== undefined && value !== null && value !== '') {
    return <>{value}</>
  }

  if (isStreaming) {
    return <SkeletonSpan width={width} />
  }

  return <>{fallback ?? ''}</>
}

// 纯字符串输入工具 (Task, Bash, Search)
export function StringInputTool({
  input,
  label,
  className = ''
}: {
  input: string
  label: string
  className?: string
}) {
  return (
    <div className={className}>
      <div>{label}:</div>
      <div>
        <ToolText text={input} />
      </div>
    </div>
  )
}

// 字符串输出工具 (Read, Bash, Search, Glob, WebSearch, Grep 等)
export function StringOutputTool({
  output,
  label,
  className = '',
  textColor = ''
}: {
  output: string
  label: string
  className?: string
  textColor?: string
}) {
  return (
    <div className={className}>
      <div className={textColor}>{label}:</div>
      <div>
        <ToolText text={output} />
      </div>
    </div>
  )
}

export type RawToolStatus = 'pending' | 'streaming' | 'cancelled' | 'invoking' | 'done' | 'error'

// ToolStatus extends RawToolStatus with UI-derived statuses
// 'waiting' is a UI status derived from 'pending' + needs approval
export type ToolStatus = RawToolStatus | 'waiting'

export function toolPhaseToStatus(phase: ToolExecutionState['phase']): ToolStatus {
  switch (phase) {
    case 'streaming-input':
      return 'streaming'
    case 'running':
      return 'invoking'
    case 'awaiting-approval':
      return 'waiting'
    case 'done':
      return 'done'
    case 'error':
      return 'error'
    case 'denied':
    case 'aborted':
      return 'cancelled'
  }
}

/**
 * Convert raw data layer status to UI display status
 * @param status - Raw status from RawToolStatus
 * @param isWaiting - Whether the tool is waiting for user approval
 * @returns The effective UI status
 */
export function getEffectiveStatus(status: RawToolStatus | undefined, isWaiting: boolean): ToolStatus {
  if (status === 'pending') {
    return isWaiting ? 'waiting' : 'invoking'
  }
  return status ?? 'pending'
}

// 工具状态指示器 - 显示在 Collapse 标题右侧
export function ToolStatusIndicator({
  status,
  hasError = false,
  errorText
}: {
  status: ToolStatus
  hasError?: boolean
  errorText?: string
}) {
  const { t } = useTranslation()

  const getStatusInfo = (): { label: string; icon?: ReactNode; color: StatusColor } | null => {
    switch (status) {
      case 'streaming':
        return {
          label: t('message.tools.streaming', 'Streaming'),
          icon: <Loader2 aria-hidden="true" size={12} className="shrink-0 motion-safe:animate-spin" />,
          color: 'primary'
        }
      case 'waiting':
        return { label: t('message.tools.pending', 'Awaiting Approval'), color: 'warning' }
      case 'pending':
      case 'invoking':
        return {
          label: t('message.tools.invoking'),
          icon: <Loader2 aria-hidden="true" size={12} className="shrink-0 motion-safe:animate-spin" />,
          color: 'primary'
        }
      case 'cancelled':
        return {
          label: t('message.tools.cancelled'),
          color: 'error'
        }
      case 'done':
        return hasError
          ? {
              label: t('message.tools.error'),
              icon: <TriangleAlert size={13} className="lucide-custom shrink-0" />,
              color: 'error'
            }
          : {
              label: t('message.tools.completed'),
              color: 'success'
            }
      case 'error':
        return {
          label: t('message.tools.error'),
          icon: <TriangleAlert size={13} className="lucide-custom shrink-0" />,
          color: 'error'
        }
      default:
        return null
    }
  }

  const info = getStatusInfo()
  if (!info) return null

  const indicator = (
    <StatusIndicatorContainer $color={info.color}>
      {info.icon}
      {info.label}
    </StatusIndicatorContainer>
  )

  if (!errorText || (status !== 'error' && !hasError)) return indicator

  return (
    <Tooltip
      content={<div className="max-w-96 break-words whitespace-pre-wrap">{errorText}</div>}
      delay={300}
      classNames={{ placeholder: 'inline-flex shrink-0' }}>
      <span>{indicator}</span>
    </Tooltip>
  )
}

export type StatusColor = 'primary' | 'success' | 'warning' | 'error'

const TOOL_STATUS_ERROR_COLOR = 'var(--muted-foreground)'

function getStatusColor(color: StatusColor): string {
  switch (color) {
    case 'primary':
    case 'success':
      return 'var(--primary)'
    case 'warning':
      return 'var(--warning)'
    case 'error':
      return TOOL_STATUS_ERROR_COLOR
    default:
      return 'var(--foreground)'
  }
}

export function StatusIndicatorContainer({
  $color,
  style,
  ...props
}: React.ComponentPropsWithoutRef<'span'> & { $color: StatusColor }) {
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs opacity-85"
      style={{ color: getStatusColor($color), ...style }}
      {...props}
    />
  )
}

export function TruncatedIndicator({ originalLength }: { originalLength: number }) {
  const { t } = useTranslation()
  const sizeStr = formatFileSize(originalLength)

  return (
    <div className="mt-2 flex items-center gap-1 text-xs text-muted-foreground">
      <Ellipsis size={14} />
      <span className="rounded bg-muted px-1.5 py-0.5 font-mono">
        {t('message.tools.truncated', { defaultValue: sizeStr, size: sizeStr })}
      </span>
    </div>
  )
}
