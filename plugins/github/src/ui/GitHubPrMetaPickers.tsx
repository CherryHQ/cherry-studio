import { Check, Loader2, Plus } from 'lucide-react'
import { useEffect, useState } from 'react'

import { usePluginRpcClient } from '@cherrystudio/plugin-sdk/ui'
import {
  Button,
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Tooltip
} from '@cherrystudio/ui'

import type { GitHubRpcContract, PrLabelCandidate, PrUserCandidate } from '../server/rpcContract'
import { GitHubLabelBadge, SmallAvatar } from './githubVisuals'

type TranslateFn = (key: string, vars?: Record<string, unknown>) => string

function PickerTrigger({ label, disabled }: { readonly label: string; readonly disabled: boolean }) {
  return (
    <Tooltip content={label} asChild>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={label}
          disabled={disabled}
          className="size-6 rounded-full border border-dashed border-border text-muted-foreground hover:border-border-strong hover:text-foreground">
          <Plus className="size-3" />
        </Button>
      </PopoverTrigger>
    </Tooltip>
  )
}

export function GitHubPrReviewerPicker({
  owner,
  repo,
  selected,
  disabled,
  onToggle,
  t
}: {
  readonly owner: string
  readonly repo: string
  readonly selected: readonly string[]
  readonly disabled: boolean
  readonly onToggle: (login: string, requested: boolean) => void
  readonly t: TranslateFn
}) {
  const client = usePluginRpcClient<GitHubRpcContract>()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [candidates, setCandidates] = useState<readonly PrUserCandidate[]>([])
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    const timer = window.setTimeout(() => {
      setLoading(true)
      client.inbox
        .reviewerCandidates({ owner, repo, query: query.trim() || undefined })
        .then((users) => {
          if (!cancelled) setCandidates(users)
        })
        .catch(() => {
          if (!cancelled) setCandidates([])
        })
        .finally(() => {
          if (!cancelled) setLoading(false)
        })
    }, 200)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [client, open, owner, query, repo])

  const selectedSet = new Set(selected.map((login) => login.toLowerCase()))
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PickerTrigger label={t('pr.reviewers.add')} disabled={disabled} />
      <PopoverContent align="start" className="w-64 p-0">
        <Command shouldFilter={false}>
          <CommandInput value={query} onValueChange={setQuery} placeholder={t('pr.reviewers.search')} />
          <CommandList className="max-h-64">
            {loading && candidates.length === 0 ? (
              <div className="flex items-center justify-center py-4">
                <Loader2 className="size-4 animate-spin text-muted-foreground" />
              </div>
            ) : (
              <CommandEmpty>{t('pr.reviewers.empty')}</CommandEmpty>
            )}
            {candidates.map((user) => {
              const isSelected = selectedSet.has(user.login.toLowerCase())
              return (
                <CommandItem
                  key={user.login}
                  value={user.login}
                  onSelect={() => onToggle(user.login, !isSelected)}
                  className="gap-2 text-xs">
                  <SmallAvatar login={user.login} avatarUrl={user.avatarUrl} size={16} />
                  <span className="min-w-0 flex-1 truncate">
                    <span className="font-medium">{user.login}</span>
                    {user.name && <span className="ml-1.5 text-muted-foreground">{user.name}</span>}
                  </span>
                  {isSelected && <Check className="size-3.5 text-primary" />}
                </CommandItem>
              )
            })}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}

export function GitHubPrLabelPicker({
  owner,
  repo,
  selected,
  disabled,
  onToggle,
  t
}: {
  readonly owner: string
  readonly repo: string
  readonly selected: readonly string[]
  readonly disabled: boolean
  readonly onToggle: (label: string, added: boolean) => void
  readonly t: TranslateFn
}) {
  const client = usePluginRpcClient<GitHubRpcContract>()
  const [open, setOpen] = useState(false)
  const [labels, setLabels] = useState<readonly PrLabelCandidate[] | null>(null)

  useEffect(() => {
    if (!open || labels !== null) return
    let cancelled = false
    client.inbox
      .labelCandidates({ owner, repo })
      .then((next) => {
        if (!cancelled) setLabels(next)
      })
      .catch(() => {
        if (!cancelled) setLabels([])
      })
    return () => {
      cancelled = true
    }
  }, [client, labels, open, owner, repo])

  useEffect(() => setLabels(null), [owner, repo])

  const selectedSet = new Set(selected)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PickerTrigger label={t('pr.labels.add')} disabled={disabled} />
      <PopoverContent align="start" className="w-72 p-0">
        <Command>
          <CommandInput placeholder={t('pr.labels.search')} />
          <CommandList className="max-h-64">
            {labels === null ? (
              <div className="flex items-center justify-center py-4">
                <Loader2 className="size-4 animate-spin text-muted-foreground" />
              </div>
            ) : (
              <CommandEmpty>{t('pr.labels.empty')}</CommandEmpty>
            )}
            {(labels ?? []).map((label) => {
              const isSelected = selectedSet.has(label.name)
              return (
                <CommandItem
                  key={label.name}
                  value={label.name}
                  onSelect={() => onToggle(label.name, !isSelected)}
                  className="items-start gap-2 text-xs">
                  <span className="min-w-0 flex-1 space-y-0.5">
                    <GitHubLabelBadge name={label.name} color={label.color} size="xs" />
                    {label.description && (
                      <span className="block truncate text-[11px] text-muted-foreground">{label.description}</span>
                    )}
                  </span>
                  {isSelected && <Check className="mt-0.5 size-3.5 text-primary" />}
                </CommandItem>
              )
            })}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
