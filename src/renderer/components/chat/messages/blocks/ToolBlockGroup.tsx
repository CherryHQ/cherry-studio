import { FileSearch, FileText, Globe, Search, Terminal, Wrench } from 'lucide-react'
import React from 'react'
import { useTranslation } from 'react-i18next'

import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { useProjectionPart } from '@renderer/hooks/agent/useProjectionPart'
import { collect, type Range } from '@renderer/utils/message/projectionRange'

import ToolPartRenderer from '../tools/frame/ToolPartRenderer'
import { projectToolCall } from '../tools/model/projectToolCall'
import { McpMark } from '../tools/shared/ProviderMark'
import type { ToolRenderItem } from '../tools/toolResponse'
import { useBackgroundShellPartMatcher } from './BackgroundShellContext'
import BlockErrorFallback from './BlockErrorFallback'
import { ToolPartScopeProvider, useMessagePartsScopeId } from './MessagePartsContext'
import { ProcessDisclosure } from './MessageProcessGroup'
import { PartRange } from './PartRange'
import { usePreheatedShellPrograms } from './shellCommandProgram'
import {
  collectAdjacentShellInputs,
  foldToolItems,
  formatToolSubFoldDisplay,
  type ToolDisplayFold,
  type ToolSubFoldSummary
} from './toolGroupFold'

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

function containsToolLeaf(items: readonly ToolRenderItem[] | Range<ToolRenderItem>, leafId: string): boolean {
  if ('item' in items) {
    const { item } = items
    return item.id === leafId || item.view.id === leafId || item.view.identity.toolCallId === leafId
  }
  if ('left' in items) {
    return containsToolLeaf(items.left, leafId) || containsToolLeaf(items.right, leafId)
  }
  return items.some((item) => item.id === leafId || item.view.id === leafId || item.view.identity.toolCallId === leafId)
}

function SubFoldIcon({ summary }: { summary: ToolSubFoldSummary }) {
  const { kind } = summary
  const iconClassName = 'size-3.5 shrink-0 opacity-75'
  if (kind.type === 'web') return <Globe aria-hidden="true" className={iconClassName} />
  if (kind.type === 'shell') return <Terminal aria-hidden="true" className={iconClassName} />
  if (kind.type === 'mcp') {
    return (
      <span aria-hidden="true" className="inline-flex size-3.5 shrink-0 items-center justify-center opacity-75">
        <McpMark connector={kind.connector} />
      </span>
    )
  }
  if (summary.searchCount === 0) return <FileText aria-hidden="true" className={iconClassName} />
  if (summary.readCount === 0) return <Search aria-hidden="true" className={iconClassName} />
  return <FileSearch aria-hidden="true" className={iconClassName} />
}

const renderToolRow = (item: ToolRenderItem) => <ToolBlockGroupRow key={item.id} item={item} />

export const ToolSubFold = React.memo(function ToolSubFold({
  summary,
  firstItem,
  items
}: {
  summary: ToolSubFoldSummary
  firstItem: ToolRenderItem
  items: readonly ToolRenderItem[] | Range<ToolRenderItem>
}) {
  const { t } = useTranslation()
  const containsChild = React.useCallback(
    (leafKey: string) => {
      const colon = leafKey.indexOf(':')
      return colon >= 0 && containsToolLeaf(items, leafKey.slice(colon + 1))
    },
    [items]
  )
  const renderItems = React.useCallback(
    () =>
      'item' in items || 'left' in items ? (
        <PartRange range={items} render={renderToolRow} />
      ) : (
        items.map((item) => <ToolBlockGroupRow key={item.id} item={item} />)
      ),
    [items]
  )
  const { primary, preview } = formatToolSubFoldDisplay(summary, t, firstItem)
  const stableId = firstItem.view.identity.toolCallId || firstItem.id

  return (
    <ProcessDisclosure
      variant="subfold"
      disclosureKey={`tool-subfold:${stableId}`}
      defaultExpanded={false}
      containsChild={containsChild}
      header={() => (
        <span
          data-testid="tool-subfold-header"
          data-subfold-kind={summary.kind.type}
          className="flex min-w-0 items-center gap-1.5 text-[13px] font-normal text-muted-foreground">
          <SubFoldIcon summary={summary} />
          <span className="shrink-0">{primary}</span>
          {preview && <span className="min-w-0 truncate text-foreground-tertiary">{preview}</span>}
        </span>
      )}>
      {renderItems}
    </ProcessDisclosure>
  )
})

function useFoldedToolItems(
  items: readonly ToolRenderItem[],
  isBackgroundItem?: (item: ToolRenderItem) => boolean
): ToolDisplayFold[] {
  const shellInputs = React.useMemo(
    () => collectAdjacentShellInputs(items, isBackgroundItem),
    [isBackgroundItem, items]
  )
  const shellRevision = usePreheatedShellPrograms(shellInputs)
  return React.useMemo(
    () => foldToolItems(items, isBackgroundItem),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- re-evaluate folds once main-process tree-sitter classification lands
    [isBackgroundItem, items, shellRevision]
  )
}

function renderToolFold(fold: ToolDisplayFold): React.ReactNode {
  return fold.kind === 'single' ? (
    <ToolBlockGroupRow key={fold.key} item={fold.item} />
  ) : (
    <ToolSubFold key={fold.key} summary={fold.summary} firstItem={fold.items[0]} items={fold.items} />
  )
}

/** Folds a multi-tool stretch between commentary paragraphs while keeping expanded rows flat. */
export const ToolStretchFold = React.memo(function ToolStretchFold({ items }: { items: readonly ToolRenderItem[] }) {
  const { t } = useTranslation()
  const folds = useFoldedToolItems(items)
  const summary = React.useMemo(() => {
    const subfoldDisplays = folds.flatMap((fold) =>
      fold.kind === 'subfold' ? [formatToolSubFoldDisplay(fold.summary, t, fold.items[0])] : []
    )
    if (subfoldDisplays.length === folds.length && folds.length > 0) {
      const separator = t('message.tools.digest.separator')
      return {
        primary: subfoldDisplays.map((display) => display.primary).join(separator),
        preview:
          subfoldDisplays
            .map((display) => display.preview)
            .filter((preview): preview is string => Boolean(preview))
            .join(separator) || undefined
      }
    }
    return { primary: t('message.tools.groupHeader', { count: items.length }) }
  }, [folds, items.length, t])

  const firstItem = items[0]
  const stableId = firstItem ? firstItem.view.identity.toolCallId || firstItem.id : ''
  const containsChild = React.useCallback(
    (leafKey: string) => {
      const colon = leafKey.indexOf(':')
      return colon >= 0 && containsToolLeaf(items, leafKey.slice(colon + 1))
    },
    [items]
  )
  if (!firstItem) return null

  return (
    <ProcessDisclosure
      variant="stretch"
      disclosureKey={`tool-stretch:${stableId}`}
      defaultExpanded={false}
      containsChild={containsChild}
      header={() => (
        <span
          data-testid="tool-stretch-header"
          className="flex min-w-0 items-center gap-1.5 text-[13px] font-normal text-muted-foreground">
          <Wrench aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
          <span className="min-w-0 truncate">{summary.primary}</span>
          {summary.preview && <span className="min-w-0 truncate text-foreground-tertiary">{summary.preview}</span>}
        </span>
      )}>
      {() => <div className="flex min-w-0 flex-col gap-2">{items.map(renderToolRow)}</div>}
    </ProcessDisclosure>
  )
})

/**
 * Classifies and folds a contiguous run of 2+ completed single-line shell tools
 * inside an expanded addressed live process group without invalidating `foldLayout`.
 */
export const AddressedShellRun = React.memo(function AddressedShellRun({ items }: { items: Range<ToolRenderItem> }) {
  const list = React.useMemo(() => collect(items), [items])
  const folds = useFoldedToolItems(list)
  return <>{folds.map(renderToolFold)}</>
})

export const ToolBlockGroupContent = React.memo(function ToolBlockGroupContent({ items }: { items: ToolRenderItem[] }) {
  const isBackgroundPart = useBackgroundShellPartMatcher()
  const isBackgroundItem = React.useCallback(
    (item: ToolRenderItem) => !!item.part && isBackgroundPart(item.part),
    [isBackgroundPart]
  )
  const folds = useFoldedToolItems(items, isBackgroundItem)
  return <div className="tool-block-group-content flex w-full flex-col gap-2">{folds.map(renderToolFold)}</div>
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
