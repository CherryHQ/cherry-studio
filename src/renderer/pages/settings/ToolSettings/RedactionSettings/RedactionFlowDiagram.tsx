import { ShieldCheck } from 'lucide-react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import type { RedactionFlowEdge } from '@shared/data/types/redaction'

export interface RedactionFlowDiagramProps {
  edges: RedactionFlowEdge[]
}

interface AggregatedNode {
  key: string
  label: string
  count: number
}

const MAX_VISIBLE_NODES = 3

function formatCount(count: number): string {
  if (count >= 1000) return `${(count / 1000).toFixed(count >= 10_000 ? 0 : 1)}K`
  return String(count)
}

function aggregateTopNodes(
  edges: readonly RedactionFlowEdge[],
  keyOf: (edge: RedactionFlowEdge) => string,
  labelOf: (edge: RedactionFlowEdge) => string,
  overflowLabel: (count: number) => string
): AggregatedNode[] {
  const map = new Map<string, AggregatedNode>()
  for (const edge of edges) {
    const key = keyOf(edge)
    const existing = map.get(key)
    const weight = edge.redactedCount > 0 ? edge.redactedCount : edge.requestCount
    if (existing) {
      existing.count += weight
    } else {
      map.set(key, { key, label: labelOf(edge), count: weight })
    }
  }

  const sorted = [...map.values()].sort((a, b) => b.count - a.count)
  if (sorted.length <= MAX_VISIBLE_NODES) return sorted

  const top = sorted.slice(0, MAX_VISIBLE_NODES)
  const rest = sorted.slice(MAX_VISIBLE_NODES)
  const restCount = rest.reduce((sum, node) => sum + node.count, 0)
  return [...top, { key: '__overflow__', label: overflowLabel(rest.length), count: restCount }]
}

function computeY(index: number, total: number, height: number): number {
  if (total <= 1) return height / 2
  const padding = 22
  const usable = height - padding * 2
  return padding + (usable * index) / (total - 1)
}

export function RedactionFlowDiagram({ edges }: RedactionFlowDiagramProps) {
  const { t } = useTranslation()

  const { leftNodes, rightNodes, maxCount } = useMemo(() => {
    const left = aggregateTopNodes(
      edges,
      (e) => e.sourceName,
      (e) => e.sourceName,
      (n) => t('settings.redaction.flow.more_items', { count: n })
    )
    const right = aggregateTopNodes(
      edges,
      (e) => e.providerId,
      (e) => e.providerName,
      (n) => t('settings.redaction.flow.more_items', { count: n })
    )
    const max = Math.max(1, ...left.map((n) => n.count), ...right.map((n) => n.count))
    return { leftNodes: left, rightNodes: right, maxCount: max }
  }, [edges, t])

  if (edges.length === 0) {
    return (
      <div className="flex h-36 w-full flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border/70 bg-muted/20 px-4 text-center">
        <ShieldCheck className="size-5 text-muted-foreground" />
        <span className="text-xs text-muted-foreground">{t('settings.redaction.flow.empty')}</span>
      </div>
    )
  }

  const svgWidth = 280
  const svgHeight = 140
  const centerX = svgWidth / 2
  const centerY = svgHeight / 2

  return (
    <div className="flex w-full flex-col gap-2">
      <div className="grid grid-cols-[minmax(80px,1fr)_minmax(140px,1.8fr)_minmax(80px,1fr)] items-center gap-2">
        {/* Left sources */}
        <div className="flex flex-col gap-2">
          {leftNodes.map((node) => (
            <div key={node.key} className="flex flex-col items-end text-right">
              <span className="max-w-full truncate text-xs font-medium">{node.label}</span>
              <span className="text-[11px] text-muted-foreground tabular-nums">{formatCount(node.count)}</span>
            </div>
          ))}
        </div>

        {/* Center bezier paths + shield */}
        <div className="relative flex h-36 items-center justify-center">
          <svg viewBox={`0 0 ${svgWidth} ${svgHeight}`} className="h-full w-full overflow-visible" aria-hidden="true">
            {leftNodes.map((node, index) => {
              const y = computeY(index, leftNodes.length, svgHeight)
              const weight = 0.25 + (node.count / maxCount) * 0.65
              const strokeWidth = 1.2 + (node.count / maxCount) * 1.8
              return (
                <path
                  key={`l-${node.key}`}
                  d={`M 0 ${y} C ${centerX * 0.55} ${y}, ${centerX * 0.55} ${centerY}, ${centerX - 18} ${centerY}`}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={strokeWidth}
                  strokeOpacity={weight}
                  className="text-primary"
                />
              )
            })}
            {rightNodes.map((node, index) => {
              const y = computeY(index, rightNodes.length, svgHeight)
              const weight = 0.25 + (node.count / maxCount) * 0.65
              const strokeWidth = 1.2 + (node.count / maxCount) * 1.8
              return (
                <path
                  key={`r-${node.key}`}
                  d={`M ${centerX + 18} ${centerY} C ${centerX + (svgWidth - centerX) * 0.45} ${centerY}, ${centerX + (svgWidth - centerX) * 0.45} ${y}, ${svgWidth} ${y}`}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={strokeWidth}
                  strokeOpacity={weight}
                  className="text-primary"
                />
              )
            })}
            <line
              x1={centerX}
              y1={10}
              x2={centerX}
              y2={svgHeight - 10}
              stroke="currentColor"
              strokeDasharray="3 3"
              className="text-border"
            />
          </svg>
          <div className="pointer-events-none absolute flex size-9 items-center justify-center rounded-full border border-primary/40 bg-background shadow-sm">
            <ShieldCheck className="size-4 text-primary" />
          </div>
        </div>

        {/* Right providers */}
        <div className="flex flex-col gap-2">
          {rightNodes.map((node) => (
            <div key={node.key} className="flex flex-col items-start text-left">
              <span className="max-w-full truncate text-xs font-medium">{node.label}</span>
              <span className="text-[11px] text-muted-foreground tabular-nums">{formatCount(node.count)}</span>
            </div>
          ))}
        </div>
      </div>

      <div className="text-center text-[11px] text-muted-foreground">{t('settings.redaction.flow.center_caption')}</div>
    </div>
  )
}
