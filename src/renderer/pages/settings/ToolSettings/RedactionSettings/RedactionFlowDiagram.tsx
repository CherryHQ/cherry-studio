import { Globe, MessageSquare, ShieldCheck } from 'lucide-react'
import { useId, useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { providerIconRef, useIcon } from '@cherrystudio/ui/icons'
import type { RedactionFlowEdge } from '@shared/data/types/redaction'

export interface RedactionFlowDiagramProps {
  edges: RedactionFlowEdge[]
  enabled?: boolean
  pulseKey?: number
}

interface AggregatedNode {
  key: string
  label: string
  count: number
}

interface StrandSpec {
  id: string
  d: string
  opacity: number
  width: number
  delayMs: number
  hasParticle: boolean
  particleDur: string
  particleBegin: string
}

const MAX_VISIBLE_NODES = 3
const SVG_WIDTH = 380
const SVG_HEIGHT = 152
const CENTER_X = SVG_WIDTH / 2
const CENTER_Y = SVG_HEIGHT / 2
const TICK_YS = [10, 32, 54, 98, 120, 142] as const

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
  const padding = 28
  const usable = height - padding * 2
  return padding + (usable * index) / (total - 1)
}

function buildLeftStrands(nodes: readonly AggregatedNode[], isEmpty: boolean): StrandSpec[] {
  const strandCount = 11
  const targets = isEmpty ? [CENTER_Y] : nodes.map((_, index) => computeY(index, nodes.length, SVG_HEIGHT))
  const totalWeight = nodes.reduce((sum, n) => sum + Math.max(1, n.count), 0) || 1
  const strands: StrandSpec[] = []

  for (let i = 0; i < strandCount; i += 1) {
    const t = i / (strandCount - 1)
    const gateY = CENTER_Y - 38 + t * 76
    const nodeIndex = isEmpty ? 0 : Math.min(nodes.length - 1, Math.floor((i / strandCount) * nodes.length))
    const srcBaseY = targets[nodeIndex]
    const spread = ((i % 4) - 1.5) * 4.2
    const srcY = srcBaseY + spread
    const d = `M 0 ${srcY.toFixed(1)} C ${(CENTER_X * 0.45).toFixed(1)} ${srcY.toFixed(1)}, ${(CENTER_X * 0.55).toFixed(1)} ${gateY.toFixed(1)}, ${CENTER_X} ${gateY.toFixed(1)}`
    const share = isEmpty ? 0.5 : Math.max(1, nodes[nodeIndex].count) / totalWeight
    const isPrimary = i === 2 || i === 5 || i === 8
    strands.push({
      id: `l-${i}`,
      d,
      opacity: isEmpty ? (isPrimary ? 0.34 : 0.16) : isPrimary ? 0.34 + share * 0.25 : 0.16 + share * 0.14,
      width: isPrimary ? 1.1 : 0.85,
      delayMs: i * 16,
      hasParticle: i === 2 || i === 5 || i === 8,
      particleDur: i === 5 ? '2.8s' : i === 2 ? '3.4s' : '3.9s',
      particleBegin: i === 5 ? '0s' : i === 2 ? '1.1s' : '2.2s'
    })
  }
  return strands
}

function buildRightStrands(nodes: readonly AggregatedNode[], isEmpty: boolean): StrandSpec[] {
  const strandCount = 11
  const targets = isEmpty ? [CENTER_Y] : nodes.map((_, index) => computeY(index, nodes.length, SVG_HEIGHT))
  const totalWeight = nodes.reduce((sum, n) => sum + Math.max(1, n.count), 0) || 1
  const strands: StrandSpec[] = []

  for (let i = 0; i < strandCount; i += 1) {
    const t = i / (strandCount - 1)
    const gateY = CENTER_Y - 38 + t * 76
    const nodeIndex = isEmpty ? 0 : Math.min(nodes.length - 1, Math.floor((i / strandCount) * nodes.length))
    const dstBaseY = targets[nodeIndex]
    const spread = ((i % 4) - 1.5) * 4.6
    const dstY = dstBaseY + spread
    const d = `M ${CENTER_X} ${gateY.toFixed(1)} C ${(CENTER_X + (SVG_WIDTH - CENTER_X) * 0.45).toFixed(1)} ${gateY.toFixed(1)}, ${(CENTER_X + (SVG_WIDTH - CENTER_X) * 0.55).toFixed(1)} ${dstY.toFixed(1)}, ${SVG_WIDTH} ${dstY.toFixed(1)}`
    const share = isEmpty ? 0.5 : Math.max(1, nodes[nodeIndex].count) / totalWeight
    const isPrimary = i === 1 || i === 4 || i === 6 || i === 9
    strands.push({
      id: `r-${i}`,
      d,
      opacity: isEmpty ? (isPrimary ? 0.42 : 0.18) : isPrimary ? 0.48 + share * 0.34 : 0.2 + share * 0.18,
      width: isPrimary ? 1.25 : 0.9,
      delayMs: 460 + i * 18,
      hasParticle: i === 1 || i === 4 || i === 6 || i === 9,
      particleDur: i === 4 ? '2.6s' : i === 6 ? '3.1s' : i === 1 ? '3.6s' : '4.1s',
      particleBegin: i === 4 ? '0.2s' : i === 6 ? '1.3s' : i === 1 ? '0.8s' : '2.0s'
    })
  }
  return strands
}

function CherryGateIcon() {
  const Icon = useIcon(providerIconRef('cherry'))
  if (Icon) {
    return (
      <span className="flex size-5 items-center justify-center [&>svg]:size-5" aria-hidden="true">
        <Icon className="size-5" />
      </span>
    )
  }
  return <ShieldCheck className="size-4.5 text-primary" aria-hidden="true" />
}

function ProviderNodeIcon({ providerId }: { providerId: string }) {
  const safeId = (providerId === '__overflow__' ? 'cherry' : providerId) as Parameters<typeof providerIconRef>[0]
  const Icon = useIcon(providerId === '__overflow__' ? undefined : providerIconRef(safeId))
  if (providerId !== '__overflow__' && Icon) {
    return (
      <span className="flex size-4 items-center justify-center [&>svg]:size-4" aria-hidden="true">
        <Icon className="size-4" />
      </span>
    )
  }
  return <Globe className="size-3.5 text-muted-foreground" aria-hidden="true" />
}

export function RedactionFlowDiagram({ edges, enabled = true, pulseKey = 0 }: RedactionFlowDiagramProps) {
  const { t } = useTranslation()
  const patternId = useId()

  const { leftNodes, rightNodes, leftStrands, rightStrands } = useMemo(() => {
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
    const empty = edges.length === 0
    return {
      leftNodes: left,
      rightNodes: right,
      leftStrands: buildLeftStrands(left, empty),
      rightStrands: buildRightStrands(right, empty)
    }
  }, [edges, t])

  const isEmpty = edges.length === 0

  return (
    <div className="flex w-full flex-col gap-1.5">
      <div className="grid grid-cols-[minmax(84px,auto)_minmax(200px,1fr)_minmax(96px,auto)] items-center gap-3">
        {/* Left source column */}
        <div className="flex flex-col gap-3">
          {isEmpty ? (
            <div className="flex items-center justify-end gap-2">
              <div className="flex flex-col items-end text-right">
                <span className="text-xs font-medium text-foreground">Cherry Studio</span>
                <span className="text-[11px] text-muted-foreground tabular-nums">0</span>
              </div>
              <div className="flex size-6.5 shrink-0 items-center justify-center rounded-full border border-border/60 bg-background-subtle">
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
                <div className="flex size-6.5 shrink-0 items-center justify-center rounded-full border border-border/60 bg-background-subtle">
                  <MessageSquare className="size-3 text-muted-foreground" />
                </div>
              </div>
            ))
          )}
        </div>

        {/* Center dotted matrix + gray→Cherry Gate→accent ribbons + live particles */}
        <div className="relative flex h-38 items-center justify-center">
          <svg viewBox={`0 0 ${SVG_WIDTH} ${SVG_HEIGHT}`} className="h-full w-full overflow-visible" aria-hidden="true">
            <defs>
              <pattern id={patternId} width="14" height="14" patternUnits="userSpaceOnUse">
                <circle cx="1.5" cy="1.5" r="0.7" className="fill-border" fillOpacity="0.65" />
              </pattern>
            </defs>
            <rect width={SVG_WIDTH} height={SVG_HEIGHT} fill={`url(#${patternId})`} />

            {/* Left raw-input strands */}
            {leftStrands.map((strand) => (
              <path
                key={strand.id}
                d={strand.d}
                pathLength={1}
                fill="none"
                stroke="currentColor"
                strokeWidth={strand.width}
                strokeOpacity={strand.opacity}
                className="cherry-flow-draw-left text-muted-foreground"
                style={{ animationDelay: `${strand.delayMs}ms` }}
              />
            ))}

            {/* Right redacted-output strands */}
            {rightStrands.map((strand) => (
              <path
                key={strand.id}
                d={strand.d}
                pathLength={1}
                fill="none"
                stroke="currentColor"
                strokeWidth={strand.width}
                strokeOpacity={strand.opacity}
                className="cherry-flow-draw-right text-primary"
                style={{ animationDelay: `${strand.delayMs}ms` }}
              />
            ))}

            {/* Calibrated vertical Cherry Gate axis */}
            <g className="cherry-gate-axis-in">
              <line
                x1={CENTER_X}
                y1={8}
                x2={CENTER_X}
                y2={SVG_HEIGHT - 8}
                stroke="currentColor"
                strokeWidth={1}
                strokeOpacity={0.45}
                className="text-primary"
              />
              {TICK_YS.map((y) => (
                <line
                  key={y}
                  x1={CENTER_X - 3.5}
                  y1={y}
                  x2={CENTER_X + 3.5}
                  y2={y}
                  stroke="currentColor"
                  strokeWidth={1}
                  strokeOpacity={0.45}
                  className="text-primary"
                />
              ))}
            </g>

            {/* Live gate scanner bar */}
            {enabled && (
              <rect
                x={CENTER_X - 1.25}
                y={CENTER_Y - 12}
                width={2.5}
                height={24}
                rx={1.25}
                className="cherry-gate-scan fill-primary"
                fillOpacity={0.85}
              />
            )}

            {/* Live token transformation: raw circles (left) -> redacted squares (right) */}
            {enabled && (
              <g className="cherry-particles-layer">
                {leftStrands
                  .filter((strand) => strand.hasParticle)
                  .map((strand) => (
                    <circle key={`pl-${strand.id}`} r={2} className="fill-foreground/80">
                      <animateMotion
                        dur={strand.particleDur}
                        begin={strand.particleBegin}
                        repeatCount="indefinite"
                        path={strand.d}
                      />
                    </circle>
                  ))}
                {rightStrands
                  .filter((strand) => strand.hasParticle)
                  .map((strand) => (
                    <rect
                      key={`pr-${strand.id}`}
                      x={-2.2}
                      y={-2.2}
                      width={4.4}
                      height={4.4}
                      rx={1.1}
                      className="fill-primary">
                      <animateMotion
                        dur={strand.particleDur}
                        begin={strand.particleBegin}
                        repeatCount="indefinite"
                        path={strand.d}
                      />
                    </rect>
                  ))}
              </g>
            )}
          </svg>

          {/* Expanding ripple ring on mount & live events */}
          {enabled && (
            <div
              key={pulseKey}
              className="cherry-gate-ripple pointer-events-none absolute size-10 rounded-full border border-primary/50"
              aria-hidden="true"
            />
          )}

          {/* Centered Cherry brand medallion */}
          <div className="cherry-gate-badge-in pointer-events-none absolute flex size-10 items-center justify-center rounded-full border border-primary/35 bg-card shadow-xs ring-4 ring-primary/10">
            <CherryGateIcon />
          </div>
        </div>

        {/* Right provider column */}
        <div className="flex flex-col gap-3">
          {isEmpty ? (
            <div className="flex items-center gap-2">
              <div className="flex size-6.5 shrink-0 items-center justify-center rounded-full border border-border/60 bg-background-subtle">
                <Globe className="size-3.5 text-muted-foreground" />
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
                <div className="flex size-6.5 shrink-0 items-center justify-center rounded-full border border-border/60 bg-background-subtle">
                  <ProviderNodeIcon providerId={node.key} />
                </div>
                <div className="flex min-w-0 flex-col items-start text-left">
                  <span className="max-w-28 truncate text-xs font-medium text-foreground">{node.label}</span>
                  <span className="text-[11px] text-primary tabular-nums">{formatCount(node.count)}</span>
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
