import { ChevronDown, GitBranch, Search } from 'lucide-react'
import { useEffect, useState } from 'react'

import { usePluginRpcClient, usePluginTranslation } from '@cherrystudio/plugin-sdk/ui'
import type { AgentWorkspaceProvisionerOptionsProps } from '@cherrystudio/plugin-sdk/ui/agent'
import { Button, Input, Popover, PopoverContent, PopoverTrigger, ScrollArea } from '@cherrystudio/ui'

import type { GitRefItem, VcsRpcContract } from '../server/rpcContract'

const REF_LIST_LIMIT = 100

/**
 * Inline base-ref selector rendered beside the empty-session workspace mode
 * selector. Lists unified local and remote refs with search and status tags.
 */
export function WorktreeBaseRefPicker({
  parentPath,
  value,
  onChange,
  disabled
}: AgentWorkspaceProvisionerOptionsProps) {
  const { t } = usePluginTranslation()
  const rpc = usePluginRpcClient<VcsRpcContract>()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [currentBranch, setCurrentBranch] = useState<string | null>(null)
  const [result, setResult] = useState<{ items: readonly GitRefItem[]; totalCount: number }>({
    items: [],
    totalCount: 0
  })

  const valueObj = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
  const selectedBaseRef = typeof valueObj?.baseRef === 'string' && valueObj.baseRef ? valueObj.baseRef : undefined

  useEffect(() => {
    const controller = new AbortController()
    rpc.worktree
      .listRefs({ parentPath, limit: REF_LIST_LIMIT }, { signal: controller.signal })
      .then((res) => {
        if (!controller.signal.aborted) {
          setCurrentBranch(res.currentBranch)
          setResult({ items: res.items, totalCount: res.totalCount })
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setCurrentBranch(null)
          setResult({ items: [], totalCount: 0 })
        }
      })
    return () => controller.abort()
  }, [parentPath, rpc])

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    const timer = window.setTimeout(
      () => {
        rpc.worktree
          .listRefs(
            { parentPath, query: query.trim() || undefined, limit: REF_LIST_LIMIT },
            { signal: controller.signal }
          )
          .then((res) => {
            if (!controller.signal.aborted) {
              setResult({ items: res.items, totalCount: res.totalCount })
            }
          })
          .catch(() => {
            // Keep previous results on transient cancellation/failure
          })
      },
      query ? 120 : 0
    )
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [open, parentPath, query, rpc])

  const activeRef = selectedBaseRef ?? currentBranch ?? undefined
  const triggerText = activeRef ? t('worktree.options.based_on', { ref: activeRef }) : t('worktree.options.select_base')

  const getTag = (item: GitRefItem): string | null => {
    if (item.isCurrent) return t('worktree.ref.current')
    if (item.isDefault) return t('worktree.ref.default')
    if (item.isWorktree) return t('worktree.ref.worktree')
    if (item.kind === 'remote') return t('worktree.ref.remote')
    return null
  }

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen)
        if (!nextOpen) setQuery('')
      }}>
      <PopoverTrigger asChild disabled={disabled}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          data-testid="worktree-base-ref-trigger"
          className="h-7 max-w-64 gap-1.5 rounded-md px-2 text-xs text-muted-foreground hover:text-foreground">
          <GitBranch className="size-3.5 shrink-0" />
          <span className="truncate">{triggerText}</span>
          <ChevronDown className="size-3 shrink-0" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-0">
        <div className="flex items-center gap-2 border-b border-border px-2.5 py-2">
          <Search className="size-3.5 shrink-0 text-muted-foreground" />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('worktree.options.search_refs')}
            aria-label={t('worktree.options.search_refs')}
            className="h-7 border-0 bg-transparent px-0 text-xs shadow-none focus-visible:ring-0"
          />
        </div>
        <ScrollArea className="max-h-64">
          {result.items.length === 0 ? (
            <div className="px-3 py-4 text-center text-xs text-muted-foreground">{t('worktree.options.no_refs')}</div>
          ) : (
            <div className="p-1">
              {result.items.map((item) => {
                const tag = getTag(item)
                const isSelected = activeRef === item.ref
                return (
                  <button
                    key={`${item.kind}:${item.ref}`}
                    type="button"
                    className={`flex w-full items-center justify-between gap-2 rounded-sm px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-accent hover:text-accent-foreground ${
                      isSelected ? 'bg-accent text-accent-foreground' : 'text-foreground'
                    }`}
                    onClick={() => {
                      onChange({ ...valueObj, baseRef: item.ref })
                      setOpen(false)
                    }}>
                    <span className="truncate">{item.name}</span>
                    {tag && <span className="shrink-0 text-[11px] text-muted-foreground">{tag}</span>}
                  </button>
                )
              })}
            </div>
          )}
        </ScrollArea>
        {result.totalCount > result.items.length && (
          <div className="border-t border-border px-3 py-1.5 text-[11px] text-muted-foreground">
            {t('worktree.options.showing_refs', { shown: result.items.length, total: result.totalCount })}
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}
