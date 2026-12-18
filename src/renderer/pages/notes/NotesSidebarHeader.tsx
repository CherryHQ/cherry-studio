import { ArrowLeft, ArrowUpNarrowWide, FilePlus2, FolderPlus, Search, Star, X } from 'lucide-react'
import type { ComponentPropsWithRef, FC, ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
  Tooltip
} from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { workspaceToolClassName } from '@renderer/components/workspaceLayoutStyles'
import type { NotesSortType } from '@renderer/types/note'

interface HeaderIconButtonProps extends ComponentPropsWithRef<typeof Button> {
  label: string
  children: ReactNode
}

const HeaderIconButton = ({ ref, label, children, className, ...props }: HeaderIconButtonProps) => (
  <Tooltip content={label} delay={800}>
    <Button
      ref={ref}
      type="button"
      variant="ghost"
      size="icon-navbar"
      aria-label={label}
      className={cn(workspaceToolClassName, className)}
      {...props}>
      {children}
    </Button>
  </Tooltip>
)

interface NotesSidebarHeaderProps {
  isShowStarred: boolean
  isShowSearch: boolean
  searchKeyword: string
  sortType: NotesSortType
  onCreateFolder: () => void
  onCreateNote: () => void
  onToggleStarredView: () => void
  onToggleSearchView: () => void
  onSetSearchKeyword: (keyword: string) => void
  onSelectSortType: (sortType: NotesSortType) => void
}

const NotesSidebarHeader: FC<NotesSidebarHeaderProps> = ({
  isShowStarred,
  isShowSearch,
  searchKeyword,
  sortType,
  onCreateFolder,
  onCreateNote,
  onToggleStarredView,
  onToggleSearchView,
  onSetSearchKeyword,
  onSelectSortType
}) => {
  const { t } = useTranslation()

  const sortMenuItems: Array<{ label: string; key: NotesSortType } | { type: 'divider'; key: string }> = [
    { label: t('notes.sort_a2z'), key: 'sort_a2z' },
    { label: t('notes.sort_z2a'), key: 'sort_z2a' },
    { type: 'divider', key: 'divider-name' },
    { label: t('notes.sort_updated_desc'), key: 'sort_updated_desc' },
    { label: t('notes.sort_updated_asc'), key: 'sort_updated_asc' },
    { type: 'divider', key: 'divider-updated' },
    { label: t('notes.sort_created_desc'), key: 'sort_created_desc' },
    { label: t('notes.sort_created_asc'), key: 'sort_created_asc' }
  ]

  return (
    <div className="flex h-(--navbar-height) shrink-0 items-center border-b-[0.5px] border-border px-2">
      <div
        className={cn('flex w-full min-w-0 items-center gap-1', !isShowStarred && !isShowSearch && 'justify-center')}>
        {!isShowStarred && !isShowSearch && (
          <>
            <HeaderIconButton label={t('notes.new_note')} onClick={onCreateNote}>
              <FilePlus2 size={18} />
            </HeaderIconButton>

            <HeaderIconButton label={t('notes.new_folder')} onClick={onCreateFolder}>
              <FolderPlus size={18} />
            </HeaderIconButton>

            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <HeaderIconButton label={t('assistants.presets.sorting.title')}>
                  <ArrowUpNarrowWide size={18} />
                </HeaderIconButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="center" className="w-52">
                <DropdownMenuRadioGroup value={sortType}>
                  {sortMenuItems.map((item) =>
                    'type' in item ? (
                      <DropdownMenuSeparator key={item.key} />
                    ) : (
                      <DropdownMenuRadioItem
                        key={item.key}
                        value={item.key}
                        onSelect={() => onSelectSortType(item.key)}>
                        {item.label}
                      </DropdownMenuRadioItem>
                    )
                  )}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>

            <HeaderIconButton label={t('notes.show_starred')} onClick={onToggleStarredView}>
              <Star size={18} />
            </HeaderIconButton>

            <HeaderIconButton label={t('common.search')} onClick={onToggleSearchView}>
              <Search size={18} />
            </HeaderIconButton>
          </>
        )}
        {isShowStarred && (
          <HeaderIconButton label={t('common.back')} onClick={onToggleStarredView}>
            <ArrowLeft size={18} />
          </HeaderIconButton>
        )}
        {isShowSearch && (
          <>
            <HeaderIconButton label={t('common.back')} onClick={onToggleSearchView}>
              <ArrowLeft size={18} />
            </HeaderIconButton>
            <div className="relative min-w-0 flex-1">
              <Input
                placeholder={t('knowledge.search_placeholder')}
                value={searchKeyword}
                onChange={(e) => onSetSearchKeyword(e.target.value)}
                className="h-8 rounded-lg pr-7 text-[13px] md:text-[13px]"
                autoFocus
              />
              {searchKeyword && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="absolute top-1/2 right-1 size-5 -translate-y-1/2 text-muted-foreground"
                  onClick={() => onSetSearchKeyword('')}
                  aria-label={t('common.clear')}>
                  <X size={13} />
                </Button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}

export default NotesSidebarHeader
