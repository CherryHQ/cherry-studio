import { Filter, Search, X } from 'lucide-react'
import type { RefObject } from 'react'

import { cn } from '@cherrystudio/ui/lib/utils'

import type { EntitySelectorSearch } from '../types'

type Props = {
  search?: EntitySelectorSearch
  searchInputRef?: RefObject<HTMLInputElement | null>
  showFilterButton: boolean
  filterActive: boolean
  filterOpen: boolean
  onToggleFilter: () => void
}

export function Header({ search, searchInputRef, showFilterButton, filterActive, filterOpen, onToggleFilter }: Props) {
  if (!search && !showFilterButton) return null

  const filterButton = showFilterButton ? (
    <button
      type="button"
      onClick={onToggleFilter}
      aria-pressed={filterOpen}
      className={cn(
        'flex size-6 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-accent/60',
        filterActive || filterOpen ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'
      )}>
      <Filter className="size-3.5" />
    </button>
  ) : null

  return (
    <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border-subtle px-3">
      {search ? (
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <input
            ref={searchInputRef}
            type="text"
            spellCheck={false}
            value={search.value}
            onChange={(e) => search.onChange(e.target.value)}
            placeholder={search.placeholder}
            aria-label={search.ariaLabel ?? search.placeholder}
            className="h-7 min-w-0 flex-1 bg-transparent text-xs leading-7 text-foreground outline-none placeholder:text-muted-foreground focus-visible:outline-none"
          />
          {search.value ? (
            <button
              type="button"
              aria-label="Clear"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                search.onChange('')
                searchInputRef?.current?.focus()
              }}
              className="flex size-5.5 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent/40 hover:text-foreground">
              <X className="size-3" aria-hidden="true" />
            </button>
          ) : null}
        </div>
      ) : (
        <div className="flex-1" />
      )}
      {filterButton}
    </div>
  )
}
