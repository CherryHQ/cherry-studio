import { Check, ChevronDown, ChevronRight, Folder, Search, X } from 'lucide-react'
import { useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Input } from '@cherrystudio/ui'
import { cn } from '@renderer/utils/style'

export interface GitBranchOption {
  name: string
  fullRef: string
  isCurrent: boolean
  isRemote: boolean
  checkedOutInOtherWorktree?: boolean
}

export interface GitBranchListProps {
  branches: GitBranchOption[]
  selectedBranch?: string | null
  disabled?: boolean
  maxHeightClassName?: string
  onSelect: (branch: GitBranchOption) => void
}

const COMPACT_BRANCH_THRESHOLD = 12

interface PrefixGroup {
  prefix: string
  items: { option: GitBranchOption; displayLabel: string }[]
}

interface OrganizedSection {
  directLeaves: { option: GitBranchOption; displayLabel: string }[]
  groups: PrefixGroup[]
}

function getBranchPrefix(option: GitBranchOption): { prefix: string; suffix: string } {
  const parts = option.name.split('/')
  if (!option.isRemote) {
    if (parts.length >= 2) {
      return { prefix: parts[0], suffix: parts.slice(1).join('/') }
    }
    return { prefix: '', suffix: option.name }
  }
  if (parts.length >= 3) {
    return { prefix: `${parts[0]}/${parts[1]}`, suffix: parts.slice(2).join('/') }
  }
  return { prefix: '', suffix: option.name }
}

function organizeSectionBranches(
  branches: GitBranchOption[],
  isHighlighted: (option: GitBranchOption) => boolean
): OrganizedSection {
  const buckets = new Map<string, { option: GitBranchOption; suffix: string }[]>()
  const directLeaves: { option: GitBranchOption; displayLabel: string }[] = []

  for (const option of branches) {
    const { prefix, suffix } = getBranchPrefix(option)
    if (!prefix) {
      directLeaves.push({ option, displayLabel: option.name })
      continue
    }
    const existing = buckets.get(prefix)
    if (existing) {
      existing.push({ option, suffix })
    } else {
      buckets.set(prefix, [{ option, suffix }])
    }
  }

  const groups: PrefixGroup[] = []
  for (const [prefix, entries] of buckets) {
    if (entries.length >= 2) {
      groups.push({
        prefix,
        items: entries
          .map(({ option, suffix }) => ({ option, displayLabel: suffix }))
          .sort((a, b) => {
            const aPinned = isHighlighted(a.option)
            const bPinned = isHighlighted(b.option)
            if (aPinned !== bPinned) return aPinned ? -1 : 1
            return a.displayLabel.localeCompare(b.displayLabel)
          })
      })
    } else {
      for (const { option } of entries) {
        directLeaves.push({ option, displayLabel: option.name })
      }
    }
  }

  directLeaves.sort((a, b) => {
    const aPinned = isHighlighted(a.option)
    const bPinned = isHighlighted(b.option)
    if (aPinned !== bPinned) return aPinned ? -1 : 1
    return a.displayLabel.localeCompare(b.displayLabel)
  })
  groups.sort((a, b) => a.prefix.localeCompare(b.prefix))

  return { directLeaves, groups }
}

export function GitBranchList({
  branches,
  selectedBranch,
  disabled = false,
  maxHeightClassName = 'max-h-60',
  onSelect
}: GitBranchListProps) {
  const { t } = useTranslation()
  const [query, setQuery] = useState('')
  const [sectionOverrides, setSectionOverrides] = useState<Partial<Record<'local' | 'remote', boolean>>>({})
  const [groupOverrides, setGroupOverrides] = useState<Record<string, boolean>>({})

  const trimmedQuery = query.trim().toLowerCase()
  const hasQuery = trimmedQuery.length > 0

  const isHighlighted = useCallback(
    (option: GitBranchOption) =>
      selectedBranch ? option.name === selectedBranch || option.isCurrent : option.isCurrent,
    [selectedBranch]
  )

  const allLocalCount = useMemo(() => branches.filter((b) => !b.isRemote).length, [branches])
  const allRemoteBranches = useMemo(() => branches.filter((b) => b.isRemote), [branches])

  const filteredBranches = useMemo(() => {
    if (!hasQuery) return branches
    return branches.filter(
      (b) => b.name.toLowerCase().includes(trimmedQuery) || b.fullRef.toLowerCase().includes(trimmedQuery)
    )
  }, [branches, hasQuery, trimmedQuery])

  const localBranches = useMemo(() => filteredBranches.filter((b) => !b.isRemote), [filteredBranches])
  const remoteBranches = useMemo(() => filteredBranches.filter((b) => b.isRemote), [filteredBranches])

  const localOrganized = useMemo(
    () => organizeSectionBranches(localBranches, isHighlighted),
    [localBranches, isHighlighted]
  )
  const remoteOrganized = useMemo(
    () => organizeSectionBranches(remoteBranches, isHighlighted),
    [remoteBranches, isHighlighted]
  )

  const renderBranchItem = (option: GitBranchOption, displayLabel: string, indented: boolean) => {
    const isSelected = selectedBranch ? option.name === selectedBranch : option.isCurrent
    const rowDisabled = disabled || Boolean(option.checkedOutInOtherWorktree)
    return (
      <button
        key={option.fullRef}
        type="button"
        disabled={rowDisabled}
        aria-label={option.name}
        title={option.name}
        onClick={() => onSelect(option)}
        className={cn(
          'flex w-full items-center justify-between gap-2 rounded py-1.5 pr-2 text-left text-xs transition-colors',
          indented ? 'pl-6' : 'pl-2',
          rowDisabled ? 'cursor-not-allowed text-muted-foreground/60' : 'hover:bg-accent hover:text-accent-foreground',
          isSelected && 'bg-accent/60 font-medium'
        )}>
        <span className="truncate">{displayLabel}</span>
        {isSelected ? (
          <Check size={12} aria-hidden className="shrink-0 text-primary" />
        ) : option.checkedOutInOtherWorktree ? (
          <span className="shrink-0 text-[10px] text-muted-foreground">{t('agent.git.branch.in_other_worktree')}</span>
        ) : null}
      </button>
    )
  }

  const renderSection = (
    sectionKey: 'local' | 'remote',
    title: string,
    sectionBranches: GitBranchOption[],
    organized: OrganizedSection,
    defaultOpen: boolean
  ) => {
    if (sectionBranches.length === 0) return null
    const isOpen = hasQuery ? true : (sectionOverrides[sectionKey] ?? defaultOpen)
    const sectionTotalCount = sectionKey === 'local' ? allLocalCount : allRemoteBranches.length

    return (
      <div className="space-y-0.5">
        <button
          type="button"
          data-testid={`agent-git-branch-section-${sectionKey}`}
          onClick={() => setSectionOverrides((prev) => ({ ...prev, [sectionKey]: !isOpen }))}
          className="flex w-full items-center justify-between gap-1.5 rounded px-1.5 py-1 text-left text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent/40 hover:text-foreground">
          <span className="flex items-center gap-1">
            {isOpen ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
            <span>{title}</span>
          </span>
          <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] leading-none text-muted-foreground">
            {sectionBranches.length}
          </span>
        </button>

        {isOpen && (
          <div className="space-y-0.5">
            {organized.directLeaves.map(({ option, displayLabel }) => renderBranchItem(option, displayLabel, false))}

            {organized.groups.map((group) => {
              const groupKey = `${sectionKey}:${group.prefix}`
              const groupDefaultOpen =
                sectionTotalCount <= COMPACT_BRANCH_THRESHOLD || group.items.some(({ option }) => isHighlighted(option))
              const groupOpen = hasQuery ? true : (groupOverrides[groupKey] ?? groupDefaultOpen)

              return (
                <div key={groupKey} className="space-y-0.5">
                  <button
                    type="button"
                    data-testid={`agent-git-branch-group-${sectionKey}-${group.prefix}`}
                    onClick={() => setGroupOverrides((prev) => ({ ...prev, [groupKey]: !groupOpen }))}
                    className="flex w-full items-center justify-between gap-1.5 rounded px-2 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-accent/40 hover:text-foreground">
                    <span className="flex min-w-0 items-center gap-1.5">
                      {groupOpen ? (
                        <ChevronDown size={12} aria-hidden className="shrink-0" />
                      ) : (
                        <ChevronRight size={12} aria-hidden className="shrink-0" />
                      )}
                      <Folder size={12} aria-hidden className="shrink-0 text-muted-foreground/80" />
                      <span className="truncate font-mono text-[11.5px] font-medium" title={group.prefix}>
                        {group.prefix}
                      </span>
                    </span>
                    <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] leading-none text-muted-foreground">
                      {group.items.length}
                    </span>
                  </button>

                  {groupOpen && (
                    <div className="space-y-0.5">
                      {group.items.map(({ option, displayLabel }) => renderBranchItem(option, displayLabel, true))}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
    )
  }

  const remoteDefaultOpen =
    allLocalCount === 0 || branches.length <= COMPACT_BRANCH_THRESHOLD || allRemoteBranches.some(isHighlighted)

  return (
    <div className="space-y-2">
      <div className="relative flex items-center">
        <Search size={12} aria-hidden className="pointer-events-none absolute left-2 text-muted-foreground" />
        <Input
          value={query}
          disabled={disabled}
          placeholder={t('agent.git.branch.search_placeholder')}
          aria-label={t('agent.git.branch.search_placeholder')}
          data-testid="agent-git-branch-search"
          onChange={(event) => setQuery(event.target.value)}
          className="h-7 w-full pr-6 pl-6 text-xs"
        />
        {query.length > 0 && (
          <button
            type="button"
            aria-label={t('common.clear', { defaultValue: 'Clear' })}
            onClick={() => setQuery('')}
            className="absolute right-1.5 rounded p-0.5 text-muted-foreground hover:text-foreground">
            <X size={12} aria-hidden />
          </button>
        )}
      </div>

      <div className={cn('space-y-1.5 overflow-y-auto pr-0.5', maxHeightClassName)}>
        {filteredBranches.length === 0 ? (
          <p className="py-4 text-center text-xs text-muted-foreground">{t('agent.git.branch.search_empty')}</p>
        ) : (
          <>
            {renderSection('local', t('agent.git.branch.local_section'), localBranches, localOrganized, true)}
            {renderSection(
              'remote',
              t('agent.git.branch.remote_section'),
              remoteBranches,
              remoteOrganized,
              remoteDefaultOpen
            )}
          </>
        )}
      </div>
    </div>
  )
}
