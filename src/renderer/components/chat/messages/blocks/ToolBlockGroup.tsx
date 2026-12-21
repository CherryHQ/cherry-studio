import { FileSearch, Globe } from 'lucide-react'
import React from 'react'
import { useTranslation } from 'react-i18next'

import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { useProjectionPart } from '@renderer/hooks/agent/useProjectionPart'
import type { Range } from '@renderer/utils/message/projectionRange'

import ToolPartRenderer from '../tools/frame/ToolPartRenderer'
import { projectToolCall } from '../tools/model/projectToolCall'
import type { ToolRenderItem } from '../tools/toolResponse'
import BlockErrorFallback from './BlockErrorFallback'
import { ToolPartScopeProvider, useMessagePartsScopeId } from './MessagePartsContext'
import { ProcessDisclosure } from './MessageProcessGroup'
import { foldToolItems, formatExploreFoldTitle, type ToolGroupDigest } from './toolGroupDigest'

// A split or promotion can move the focused row between React parents in one commit.
const movingFocus = new WeakMap<Document, { id: string; index: number }>()

function useToolRowFocus(id: string) {
  const messageId = useMessagePartsScopeId()
  return React.useCallback(
    (node: HTMLDivElement | null) => {
      if (!node || !messageId) return
      const doc = node.ownerDocument
      const key = messageId + '\0' + id
      const pending = movingFocus.get(doc)
      const controls = () => node.querySelectorAll<HTMLElement>('button, a[href], [tabindex]')
      if (pending?.id === key && doc.activeElement === doc.body) {
        movingFocus.delete(doc)
        controls()[pending.index]?.focus({ preventScroll: true })
      }
      return () => {
        if (!node.contains(doc.activeElement)) return
        const index = Array.from(controls()).findIndex((control) => control === doc.activeElement)
        if (index < 0) return
        movingFocus.set(doc, { id: key, index })
        queueMicrotask(() => movingFocus.delete(doc))
      }
    },
    [id, messageId]
  )
}

export const ToolBlockGroupRow = React.memo(function ToolBlockGroupRow({ item }: { item: ToolRenderItem }) {
  return (
    <div
      ref={useToolRowFocus(item.id)}
      data-block-id={item.id}
      className="w-full motion-safe:in-[[data-live-rows]]:transition-opacity motion-safe:in-[[data-live-rows]]:duration-[140ms] motion-safe:starting:in-[[data-live-rows]]:opacity-0">
      <ErrorBoundary fallbackComponent={BlockErrorFallback}>
        <ScopedToolItem item={item} />
      </ErrorBoundary>
    </div>
  )
})

function hasTool(range: Range<ToolRenderItem>, id: string): boolean {
  return 'item' in range ? range.item.view.id === id : hasTool(range.left, id) || hasTool(range.right, id)
}

export const ExploreToolFold = React.memo(function ExploreToolFold({
  digest,
  firstItem,
  items,
  current,
  children
}: {
  digest: ToolGroupDigest
  firstItem: ToolRenderItem
  items: ToolRenderItem[] | Range<ToolRenderItem>
  current: boolean
  children: React.ReactNode
}) {
  const { t } = useTranslation()
  const containsTool = React.useCallback(
    (id: string) => (Array.isArray(items) ? items.some((item) => item.view.id === id) : hasTool(items, id)),
    [items]
  )
  const Icon = digest.webCount ? Globe : FileSearch
  return (
    <ProcessDisclosure
      containsTool={containsTool}
      single={digest.total === 1}
      disclosureKey={`explore:${firstItem.view.identity.toolCallId || firstItem.id}`}
      defaultExpanded={current || digest.runningCount > 0}
      header={() => (
        <span className="flex min-w-0 items-center gap-1.5 text-[13px] text-muted-foreground">
          <Icon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="truncate">{formatExploreFoldTitle(digest, t)}</span>
        </span>
      )}>
      {() => children}
    </ProcessDisclosure>
  )
})
export const ToolBlockGroupContent = React.memo(function ToolBlockGroupContent({
  items,
  current = false
}: {
  items: ToolRenderItem[]
  current?: boolean
}) {
  const folds = React.useMemo(() => foldToolItems(items), [items])
  return (
    <div className="tool-block-group-content flex w-full flex-col gap-2">
      {folds.map((fold, index) =>
        fold.kind === 'single' ? (
          <ToolBlockGroupRow key={fold.key} item={fold.item} />
        ) : (
          <ExploreToolFold
            key={fold.key}
            digest={fold.digest}
            current={current && index === folds.length - 1}
            firstItem={fold.items[0]}
            items={fold.items}>
            {fold.items.map((item) => (
              <ToolBlockGroupRow key={item.id} item={item} />
            ))}
          </ExploreToolFold>
        )
      )}
    </div>
  )
})

const ScopedToolItem = React.memo(function ScopedToolItem({ item }: { item: ToolRenderItem }) {
  const messageId = useMessagePartsScopeId()
  const part = useProjectionPart(item.id, item.part)
  const view = part && part !== item.part ? (projectToolCall(part, item.id) ?? item.view) : item.view
  return (
    <ToolPartScopeProvider messageId={messageId} part={part}>
      <ToolPartRenderer view={view} />
    </ToolPartScopeProvider>
  )
})
