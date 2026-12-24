import { Globe, MessageSquare, ShieldCheck } from 'lucide-react'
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
const STRAND_OFFSETS = [-4, 0, 4] as const
const AMBIENT_STRAND_YS = [34, 52, 72, 92, 110] as const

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
  const padding = 26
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

  const isEmpty = edges.length === 0
  const svgWidth = 360
  const svgHeight = 144
  const centerX = svgWidth / 2
  const centerY = svgHeight / 2

  return (
    <div className="flex w-full flex-col gap-1.5">
      <div className="grid grid-cols-[minmax(84px,auto)_minmax(180px,1fr)_minmax(96px,auto)] items-center gap-3">
        {/* Left source column */}
        <div className="flex flex-col gap-3">
          {isEmpty ? (
            <div className="flex items-center justify-end gap-2">
              <div className="flex flex-col items-end text-right">
                <span className="text-xs font-medium text-foreground">Cherry Studio</span>
                <span className="text-[11px] text-muted-foreground tabular-nums">0</span>
              </div>
              <div className="flex size-6 shrink-0 items-center justify-center rounded-full border border-border/60 bg-background-subtle">
                <MessageSquare className="size-3 text-muted-foreground" />
              </div>
            </div>
          ) : (
            leftNodes.map((node) => (
              <div key={node.key} className="flex items-center justify-end gap-2">
                <div className="flex min-w-0 flex-col items-end text-right">
                  <span className="max-w-28 truncate text-xs font-medium text-foreground">{node.label}</span>
                  <span className="text-[11px] text-muted-foreground tabular-nums">{formatCount(node.count)}</span>
                </div>
                <div className="flex size-6 shrink-0 items-center justify-center rounded-full border border-border/60 bg-background-subtle">
                  <MessageSquare className="size-3 text-muted-foreground" />
                </div>
              </div>
            ))
          )}
        </div>

        {/* Center multi-strand bezier ribbons + shield */}
        <div className="relative flex h-36 items-center justify-center">
          <svg viewBox={`0 0 ${svgWidth} ${svgHeight}`} className="h-full w-full overflow-visible" aria-hidden="true">
            {isEmpty ? (
              <>
                {AMBIENT_STRAND_YS.map((y, idx) => {
                  const opacity = 0.1 + (idx === 2 ? 0.12 : idx === 1 || idx === 3 ? 0.06 : 0)
                  return (
                    <g key={y}>
                      <path
                        d={`M 0 ${y} C ${centerX * 0.55} ${y}, ${centerX * 0.55} ${centerY}, ${centerX - 18} ${centerY}`}
                        fill="none"
                        stroke="currentColor"
                        strokeWidth={1}
                        strokeOpacity={opacity}
                        className="text-chart-1"
                      />
                      <path
                        d={`M ${centerX + 18} ${centerY} C ${centerX + (svgWidth - centerX) * 0.45} ${centerY}, ${centerX + (svgWidth - centerX) * 0.45} ${y}, ${svgWidth} ${y}`}
                        fill="none"
                        stroke="currentColor"
                        strokeWidth={1}
                        strokeOpacity={opacity}
                        className="text-chart-1"
                      />
                    </g>
                  )
                })}
              </>
            ) : (
              <>
                {leftNodes.map((node, index) => {
                  const y = computeY(index, leftNodes.length, svgHeight)
                  const ratio = node.count / maxCount
                  const baseOpacity = 0.18 + ratio * 0.45
                  return STRAND_OFFSETS.map((offset, strandIdx) => (
                    <path
                      key={`l-${node.key}-${offset}`}
                      d={`M 0 ${y + offset} C ${centerX * 0.55} ${y + offset * 0.6}, ${centerX * 0.55} ${centerY + offset * 0.25}, ${centerX - 18} ${centerY}`}
                      fill="none"
                      stroke="currentColor"
                      strokeWidth={strandIdx === 1 ? 1.1 + ratio * 0.5 : 0.9}
                      strokeOpacity={strandIdx === 1 ? baseOpacity : baseOpacity * 0.45}
                      className="text-chart-1"
                    />
                  ))
                })}
                {rightNodes.map((node, index) => {
                  const y = computeY(index, rightNodes.length, svgHeight)
                  const ratio = node.count / maxCount
                  const baseOpacity = 0.18 + ratio * 0.45
                  return STRAND_OFFSETS.map((offset, strandIdx) => (
                    <path
                      key={`r-${node.key}-${offset}`}
                      d={`M ${centerX + 18} ${centerY} C ${centerX + (svgWidth - centerX) * 0.45} ${centerY + offset * 0.25}, ${centerX + (svgWidth - centerX) * 0.45} ${y + offset * 0.6}, ${svgWidth} ${y + offset}`}
                      fill="none"
                      stroke="currentColor"
                      strokeWidth={strandIdx === 1 ? 1.1 + ratio * 0.5 : 0.9}
                      strokeOpacity={strandIdx === 1 ? baseOpacity : baseOpacity * 0.45}
                      className="text-chart-1"
                    />
                  ))
                })}
              </>
            )}
            <line
              x1={centerX}
              y1={8}
              x2={centerX}
              y2={svgHeight - 8}
              stroke="currentColor"
              strokeWidth={1}
              strokeOpacity={0.7}
              className="text-border"
            />
          </svg>
          <div className="pointer-events-none absolute flex size-9.5 items-center justify-center rounded-full border border-border bg-card shadow-xs">
            <ShieldCheck className="size-4.5 text-chart-1" />
          </div>
        </div>

        {/* Right provider column */}
        <div className="flex flex-col gap-3">
          {isEmpty ? (
            <div className="flex items-center gap-2">
              <div className="flex size-6 shrink-0 items-center justify-center rounded-full border border-border/60 bg-background-subtle">
                <Globe className="size-3 text-muted-foreground" />
              </div>
              <div className="flex flex-col items-start text-left">
                <span className="text-xs font-medium text-foreground">
                  {t('settings.redaction.flow.cloud_providers')}
                </span>
                <span className="text-[11px] text-muted-foreground tabular-nums">0</span>
              </div>
            </div>
          ) : (
            rightNodes.map((node) => (
              <div key={node.key} className="flex items-center gap-2">
                <div className="flex size-6 shrink-0 items-center justify-center rounded-full border border-border/60 bg-background-subtle">
                  <Globe className="size-3 text-muted-foreground" />
                </div>
                <div className="flex min-w-0 flex-col items-start text-left">
                  <span className="max-w-28 truncate text-xs font-medium text-foreground">{node.label}</span>
                  <span className="text-[11px] text-muted-foreground tabular-nums">{formatCount(node.count)}</span>
                </div>
              </div>
            ))
          )}
        </div>
      </div>

      <div className="text-center text-[11px] text-muted-foreground">{t('settings.redaction.flow.center_caption')}</div>
    </div>
  )
}
