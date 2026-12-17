import { AlertTriangle, CheckCircle2, Clock, GitBranch, Layers, UserCheck, UserX, XCircle } from 'lucide-react'

import { Badge } from '@cherrystudio/ui'

import { PrStateIcon } from './githubVisuals'
import type { PrStackChain, PrStackItemLike, PrStackNode } from './prStackLogic'

type TranslateFn = (key: string, vars?: Record<string, unknown>) => string

export interface PrRefTarget {
  readonly host?: string
  readonly owner: string
  readonly repo: string
  readonly number: number
}

function StackCheckGlyph({ item }: { readonly item: PrStackItemLike }) {
  if (item.checksState === 'NONE' && item.checksTotal === 0) return null
  return (
    <span className="inline-flex shrink-0 items-center gap-0.5 text-[10px] tabular-nums text-muted-foreground">
      {item.checksState === 'SUCCESS' ? (
        <CheckCircle2 className="size-3 text-success" />
      ) : item.checksState === 'FAILURE' ? (
        <XCircle className="size-3 text-error" />
      ) : (
        <Clock className="size-3 text-warning" />
      )}
      {item.checksTotal > 0 && (
        <span>
          {item.checksPassed}/{item.checksTotal}
        </span>
      )}
    </span>
  )
}

function StackReviewGlyph({ decision }: { readonly decision: PrStackItemLike['reviewDecision'] }) {
  if (decision === 'APPROVED') return <UserCheck className="size-3 shrink-0 text-success" />
  if (decision === 'CHANGES_REQUESTED') return <UserX className="size-3 shrink-0 text-error" />
  return null
}

function StackNodeRow({
  node,
  active,
  onSelectPr,
  onPrefetchPr,
  t
}: {
  readonly node: PrStackNode
  readonly active: boolean
  readonly onSelectPr: (ref: PrRefTarget) => void
  readonly onPrefetchPr?: (ref: PrRefTarget) => void
  readonly t: TranslateFn
}) {
  const indentPx = Math.min(node.depth, 4) * 14
  const ref: PrRefTarget = { owner: node.item.owner, repo: node.item.repo, number: node.item.number }

  const inner = (
    <>
      <span className="w-4 shrink-0 text-right font-mono text-[10px] tabular-nums text-muted-foreground">
        {node.position}.
      </span>
      <PrStateIcon state={node.item.state} isDraft={node.item.isDraft} className="size-3.5 shrink-0" />
      <span className="shrink-0 font-mono text-xs text-muted-foreground">#{node.item.number}</span>
      <span className={`min-w-0 flex-1 truncate text-xs ${active ? 'font-medium text-foreground' : 'text-foreground'}`}>
        {node.item.title}
      </span>
      <span className="flex shrink-0 items-center gap-1.5">
        <StackCheckGlyph item={node.item} />
        <StackReviewGlyph decision={node.item.reviewDecision} />
        {active && (
          <Badge variant="outline" className="h-4 border-primary/40 bg-primary/10 px-1.5 text-[10px] text-foreground">
            {t('inbox.stack.current')}
          </Badge>
        )}
      </span>
    </>
  )

  return (
    <div style={indentPx > 0 ? { paddingLeft: `${indentPx}px` } : undefined} className="relative">
      {node.depth > 0 && (
        <span
          aria-hidden="true"
          style={{ left: `${indentPx - 7}px` }}
          className="absolute top-1 bottom-1 w-px bg-border"
        />
      )}
      {active ? (
        <div
          aria-current="page"
          className="flex w-full items-center gap-1.5 rounded-lg bg-accent/80 px-2 py-1.5 text-left">
          {inner}
        </div>
      ) : (
        <button
          type="button"
          onClick={() => onSelectPr(ref)}
          onMouseEnter={() => onPrefetchPr?.(ref)}
          onFocus={() => onPrefetchPr?.(ref)}
          className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-resource-list-row-hover">
          {inner}
        </button>
      )}
    </div>
  )
}

/** Displays the stacked PR dependency chain above Overview metadata and lets reviewers jump between PRs. */
export function GitHubPrStackBar({
  stack,
  activeKey,
  parentPr,
  onSelectPr,
  onPrefetchPr,
  t
}: {
  readonly stack: PrStackChain
  readonly activeKey: string
  readonly parentPr: PrStackItemLike | null
  readonly onSelectPr: (ref: PrRefTarget) => void
  readonly onPrefetchPr?: (ref: PrRefTarget) => void
  readonly t: TranslateFn
}) {
  const activeNode = stack.nodes.find((node) => node.key === activeKey) ?? stack.nodes[0]

  return (
    <section
      data-testid="github-pr-stack-bar"
      aria-label={t('inbox.stack.title')}
      className="rounded-xl border border-border-subtle bg-card px-3.5 py-2.5 shadow-2xs">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-xs">
          <Layers className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="font-medium text-foreground">{t('inbox.stack.title')}</span>
          {activeNode && (
            <Badge variant="outline" className="h-4 px-1.5 font-mono text-[10px] tabular-nums text-muted-foreground">
              {t('inbox.stack.badge', { position: activeNode.position, total: stack.nodes.length })}
            </Badge>
          )}
          {stack.baseBranch && (
            <span className="inline-flex min-w-0 items-center gap-1 text-[11px] text-muted-foreground">
              <GitBranch className="size-3 shrink-0" />
              <span className="truncate font-mono">{stack.baseBranch}</span>
            </span>
          )}
        </div>

        {parentPr && parentPr.state === 'OPEN' && (
          <button
            type="button"
            onClick={() => onSelectPr({ owner: parentPr.owner, repo: parentPr.repo, number: parentPr.number })}
            className="inline-flex items-center gap-1 rounded-md border border-warning-border bg-warning-subtle px-2 py-0.5 text-[11px] text-warning-subtle-foreground transition-opacity hover:opacity-85">
            <AlertTriangle className="size-3 shrink-0" />
            <span>{t('inbox.stack.parent_unmerged', { number: parentPr.number })}</span>
          </button>
        )}
      </div>

      <div className="max-h-56 space-y-0.5 overflow-y-auto pr-0.5">
        {stack.nodes.map((node) => (
          <StackNodeRow
            key={node.key}
            node={node}
            active={node.key === activeKey}
            onSelectPr={onSelectPr}
            onPrefetchPr={onPrefetchPr}
            t={t}
          />
        ))}
      </div>
    </section>
  )
}
