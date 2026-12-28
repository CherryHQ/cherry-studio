import dayjs from 'dayjs'
import type { TFunction } from 'i18next'

import {
  type GraphNode,
  type GraphNodePaintContext,
  type GraphThemePalette,
  traceRoundedRect,
  truncateSingleLine,
  wrapClampedLines
} from '@renderer/components/graphCanvas'
import type { MessageRole, MessageStatus } from '@shared/data/types/message'

import type { TopicMessageFlowNodeData } from './types'

export function getModelShortLabel(modelId?: string | null): string {
  if (!modelId) return ''

  const value = modelId.trim()
  if (!value) return ''

  return value.split('/').at(-1)?.split(':').at(-1) ?? value
}

export function formatNodeTime(createdAt: string): string {
  const value = dayjs(createdAt)
  return value.isValid() ? value.format('MM/DD HH:mm') : createdAt || '-'
}

export function getRoleLabel(t: TFunction, role: MessageRole, isContextBoundary?: boolean): string {
  if (isContextBoundary) return t('chat.message.new.context')
  if (role === 'user') return t('export.user')
  if (role === 'assistant') return t('export.assistant')
  return t('globalSearch.messageSearch.roles.system')
}

export function getStatusLabel(t: TFunction, status: MessageStatus, isAwaitingInput?: boolean): string {
  if (isAwaitingInput) return t('chat.message.flow.status.awaiting_input')
  if (status === 'pending') return t('common.loading')
  if (status === 'success') return t('common.completed')
  if (status === 'error') return t('common.error')
  return t('agent.tasks.status.paused')
}

function getCardPalette(
  data: TopicMessageFlowNodeData,
  theme: GraphThemePalette
): { readonly fill: string; readonly fillAlpha?: number; readonly border: string } {
  if (data.isAwaitingInput) {
    return { fill: theme.warningSubtle, border: theme.warningBorder }
  }
  if (data.isContextBoundary || data.role === 'system' || data.role === 'root') {
    return { fill: theme.muted, fillAlpha: 0.45, border: theme.border }
  }
  if (data.role === 'user') {
    return { fill: theme.successSubtle, border: theme.successBorder }
  }
  return { fill: theme.infoSubtle, border: theme.infoBorder }
}

function getStatusDotStyle(
  data: TopicMessageFlowNodeData,
  theme: GraphThemePalette
): { readonly fill: string; readonly stroke?: string } {
  if (data.isAwaitingInput) return { fill: theme.warning }
  if (data.status === 'pending') return { fill: theme.warning }
  if (data.status === 'success') return { fill: theme.success }
  if (data.status === 'error') return { fill: theme.error }
  return { fill: theme.muted, stroke: theme.borderStrong }
}

export function paintTopicMessageFlowNode(
  node: GraphNode<TopicMessageFlowNodeData>,
  context: GraphNodePaintContext,
  t: TFunction
): void {
  const { ctx, theme, hovered, focused, selected } = context
  const { x, y, width, height, data } = node
  const radius = 8
  const padX = 12
  const padY = 8

  if (data.isInactiveBranch) {
    ctx.globalAlpha = 0.55
  }

  const cardColors = getCardPalette(data, theme)
  const borderColor =
    data.isActive && !data.isAwaitingInput
      ? theme.primary
      : hovered && !data.isActive
        ? theme.borderStrong
        : cardColors.border

  // Outer active/selection/focus halo.
  if (data.isActive || selected || focused) {
    ctx.save()
    traceRoundedRect(ctx, x - 2, y - 2, width + 4, height + 4, radius + 2)
    ctx.strokeStyle = data.isAwaitingInput ? theme.warning : theme.primary
    ctx.globalAlpha = (data.isInactiveBranch ? 0.55 : 1) * 0.25
    ctx.lineWidth = 3
    ctx.stroke()
    ctx.restore()
  }

  // Card background (opaque card base + semantic surface tint + subtle shadow-xs) and border.
  const baseAlpha = data.isInactiveBranch ? 0.55 : 1
  ctx.save()
  ctx.shadowColor = 'rgba(0, 0, 0, 0.05)'
  ctx.shadowBlur = data.isActive ? 4 : 2
  ctx.shadowOffsetY = 1
  traceRoundedRect(ctx, x, y, width, height, radius)
  ctx.fillStyle = theme.card
  ctx.fill()
  ctx.restore()

  ctx.save()
  traceRoundedRect(ctx, x, y, width, height, radius)
  ctx.globalAlpha = baseAlpha * (cardColors.fillAlpha ?? 1)
  ctx.fillStyle = cardColors.fill
  ctx.fill()
  ctx.restore()

  traceRoundedRect(ctx, x, y, width, height, radius)
  ctx.lineWidth = data.isActive ? 1.5 : 1
  ctx.strokeStyle = borderColor
  ctx.stroke()

  // Header row: role chip + optional short model identifier.
  const roleLabel = getRoleLabel(t, data.role, data.isContextBoundary)
  const modelLabel = getModelShortLabel(data.modelId)
  const headerY = y + padY
  const chipHeight = 20

  ctx.font = `500 12px ${theme.fontSans}`
  const chipTextWidth = Math.min(width - padX * 2 - 12, ctx.measureText(roleLabel).width)
  const chipWidth = chipTextWidth + 12

  traceRoundedRect(ctx, x + padX, headerY, chipWidth, chipHeight, 4)
  ctx.save()
  ctx.globalAlpha = baseAlpha * 0.7
  ctx.fillStyle = theme.background
  ctx.fill()
  ctx.restore()

  ctx.fillStyle = theme.foreground
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  ctx.fillText(truncateSingleLine(ctx, roleLabel, chipTextWidth), x + padX + 6, headerY + chipHeight / 2 + 0.5)

  if (modelLabel) {
    const modelX = x + padX + chipWidth + 6
    const maxModelWidth = x + width - padX - modelX
    if (maxModelWidth > 16) {
      ctx.font = `400 12px ${theme.fontMono}`
      ctx.fillStyle = theme.foregroundTertiary
      ctx.fillText(truncateSingleLine(ctx, modelLabel, maxModelWidth), modelX, headerY + chipHeight / 2 + 0.5)
    }
  }

  // Middle row: two-line clamped preview.
  const previewText = data.isContextBoundary ? t('chat.message.new.context') : data.preview || '-'
  ctx.font = `400 12px ${theme.fontSans}`
  ctx.fillStyle = theme.foreground
  ctx.textAlign = 'left'
  ctx.textBaseline = 'top'

  const previewLines = wrapClampedLines(ctx, previewText, width - padX * 2, 2)
  const previewTop = headerY + chipHeight + 8
  for (let i = 0; i < previewLines.length; i += 1) {
    ctx.fillText(previewLines[i], x + padX, previewTop + i * 18)
  }

  // Footer row: status dot + status label (left) and formatted time (right).
  const footerCenterY = y + height - padY - 7
  const statusLabel = getStatusLabel(t, data.status, data.isAwaitingInput)
  const timeLabel = formatNodeTime(data.createdAt)

  ctx.font = `400 12px ${theme.fontSans}`
  ctx.fillStyle = theme.foregroundTertiary
  ctx.textAlign = 'right'
  ctx.textBaseline = 'middle'
  const timeWidth = ctx.measureText(timeLabel).width
  ctx.fillText(timeLabel, x + width - padX, footerCenterY)

  const dotStyle = getStatusDotStyle(data, theme)
  const dotRadius = 3
  const dotCenterX = x + padX + dotRadius
  ctx.beginPath()
  ctx.arc(dotCenterX, footerCenterY, dotRadius, 0, Math.PI * 2)
  ctx.fillStyle = dotStyle.fill
  ctx.fill()
  if (dotStyle.stroke) {
    ctx.lineWidth = 1
    ctx.strokeStyle = dotStyle.stroke
    ctx.stroke()
  }

  const statusTextX = dotCenterX + dotRadius + 6
  const maxStatusWidth = Math.max(0, x + width - padX - timeWidth - 8 - statusTextX)
  if (maxStatusWidth > 8) {
    ctx.textAlign = 'left'
    ctx.fillStyle = theme.foregroundTertiary
    ctx.fillText(truncateSingleLine(ctx, statusLabel, maxStatusWidth), statusTextX, footerCenterY)
  }
}
