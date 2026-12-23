import React from 'react'

import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { useProjectionPart } from '@renderer/hooks/agent/useProjectionPart'

import ToolPartRenderer from '../tools/frame/ToolPartRenderer'
import { projectToolCall } from '../tools/model/projectToolCall'
import type { ToolRenderItem } from '../tools/toolResponse'
import BlockErrorFallback from './BlockErrorFallback'
import { ToolPartScopeProvider, useMessagePartsScopeId } from './MessagePartsContext'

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

export const ToolBlockGroupContent = React.memo(function ToolBlockGroupContent({ items }: { items: ToolRenderItem[] }) {
  return (
    <div className="tool-block-group-content flex w-full flex-col gap-2">
      {items.map((item) => (
        <ToolBlockGroupRow key={item.id} item={item} />
      ))}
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
