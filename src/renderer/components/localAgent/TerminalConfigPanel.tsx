import { ChevronDown, FolderOpen, X } from 'lucide-react'
import { type FC, type KeyboardEvent, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
  ScrollArea,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tooltip
} from '@cherrystudio/ui'
import { OverflowTooltip } from '@renderer/components/OverflowTooltip'
import { isMac, isWin } from '@renderer/utils/platform'
import type { TerminalConfig } from '@shared/types/codeCli'

export interface TerminalConfigPanelProps {
  disabled?: boolean
  directory?: string
  directoryHistory?: string[]
  onSelectDirectory?: (directory: string) => void
  onRemoveDirectory?: (directory: string) => void
  terminals: TerminalConfig[]
  selectedTerminal: string | undefined
  onSelectFolder: () => void
  onSelectTerminal: (terminal: string) => void
}

/** Current provider's working-directory + terminal picker. */
export const TerminalConfigPanel: FC<TerminalConfigPanelProps> = ({
  disabled = false,
  directory,
  directoryHistory = [],
  onSelectDirectory,
  onRemoveDirectory,
  terminals,
  selectedTerminal,
  onSelectFolder,
  onSelectTerminal
}) => {
  const { t } = useTranslation()
  const [historyOpen, setHistoryOpen] = useState(false)
  const [focusedCell, setFocusedCell] = useState({ path: '', column: 0 })
  const historyRef = useRef<HTMLDivElement>(null)
  const folderButtonRef = useRef<HTMLButtonElement>(null)
  const directoryId = useId()
  const terminalId = useId()
  const showTerminals = (isMac || isWin) && terminals.length > 0
  const effectiveTerminal = selectedTerminal ?? ''

  const focusHistoryCell = (row: number, column: number) => {
    const button = historyRef.current?.querySelectorAll<HTMLButtonElement>('button')[row * 2 + column]
    button?.focus({ preventScroll: true })
    button?.scrollIntoView?.({ block: 'nearest' })
  }

  const handleHistoryKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    let row = directoryHistory.indexOf(focusedCell.path)
    let column = focusedCell.column
    switch (event.key) {
      case 'ArrowDown':
        row = Math.min(row + 1, directoryHistory.length - 1)
        break
      case 'ArrowUp':
        row = Math.max(row - 1, 0)
        break
      case 'ArrowRight':
        column = 1
        break
      case 'ArrowLeft':
        column = 0
        break
      case 'Home':
        row = 0
        column = 0
        break
      case 'End':
        row = directoryHistory.length - 1
        column = 1
        break
      default:
        return
    }
    event.preventDefault()
    focusHistoryCell(row, column)
  }

  return (
    <div className="space-y-3">
      <div className="space-y-1.5">
        <label htmlFor={directoryId} className="text-xs text-muted-foreground">
          {t('code.working_directory')}
        </label>
        <div className="flex w-full items-center">
          <Popover open={historyOpen && !disabled && directoryHistory.length > 0} onOpenChange={setHistoryOpen}>
            <PopoverAnchor asChild>
              <InputGroup>
                <InputGroupInput
                  id={directoryId}
                  value={directory ?? ''}
                  placeholder={t('code.folder_placeholder')}
                  readOnly
                  disabled={disabled}
                />
                {directoryHistory.length > 0 && onSelectDirectory && onRemoveDirectory && (
                  <InputGroupAddon align="inline-end">
                    <Tooltip content={t('code.directory_history')}>
                      <PopoverTrigger asChild>
                        <InputGroupButton
                          size="icon-xs"
                          aria-label={t('code.directory_history')}
                          disabled={disabled}
                          onKeyDown={(event) => {
                            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                              event.preventDefault()
                              setHistoryOpen(true)
                            }
                          }}>
                          <ChevronDown size={16} />
                        </InputGroupButton>
                      </PopoverTrigger>
                    </Tooltip>
                  </InputGroupAddon>
                )}
              </InputGroup>
            </PopoverAnchor>
            <PopoverContent
              align="start"
              className="w-(--radix-popover-trigger-width) p-1"
              aria-label={t('code.directory_history')}
              onOpenAutoFocus={(event) => {
                event.preventDefault()
                focusHistoryCell(Math.max(directoryHistory.indexOf(directory ?? ''), 0), 0)
              }}
              onCloseAutoFocus={(event) => {
                if (directoryHistory.length === 0) {
                  event.preventDefault()
                  folderButtonRef.current?.focus()
                }
              }}>
              <ScrollArea
                className="max-h-60"
                contentProps={{ className: 'p-[3px]' }}
                viewportProps={{
                  ref: historyRef,
                  role: 'grid',
                  'aria-label': t('code.directory_history'),
                  onKeyDown: handleHistoryKeyDown
                }}>
                {directoryHistory.map((path, index) => (
                  <div key={path} role="row" className="flex min-w-0 items-center gap-1">
                    <div role="gridcell" className="min-w-0 flex-1">
                      <Button
                        variant="ghost"
                        className="w-full min-w-0 justify-start font-normal"
                        aria-pressed={directory === path}
                        tabIndex={focusedCell.path === path && focusedCell.column === 0 ? 0 : -1}
                        onFocus={() => setFocusedCell({ path, column: 0 })}
                        onClick={() => {
                          onSelectDirectory?.(path)
                          setHistoryOpen(false)
                        }}>
                        <OverflowTooltip content={path} asChild>
                          <span className="min-w-0 flex-1 truncate text-left">{path}</span>
                        </OverflowTooltip>
                      </Button>
                    </div>
                    <div role="gridcell">
                      <Tooltip content={t('code.directory_history.remove')}>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`${t('code.directory_history.remove')} ${path}`}
                          tabIndex={focusedCell.path === path && focusedCell.column === 1 ? 0 : -1}
                          onFocus={() => setFocusedCell({ path, column: 1 })}
                          onClick={() => {
                            const nextRow = index + 1 < directoryHistory.length ? index + 1 : index - 1
                            if (nextRow >= 0) focusHistoryCell(nextRow, 1)
                            onRemoveDirectory?.(path)
                          }}>
                          <X size={14} />
                        </Button>
                      </Tooltip>
                    </div>
                  </div>
                ))}
              </ScrollArea>
            </PopoverContent>
          </Popover>
          <Button
            ref={folderButtonRef}
            variant="default"
            onClick={onSelectFolder}
            className="ml-2 h-9 shrink-0"
            disabled={disabled}>
            <FolderOpen size={16} />
            {t('code.select_folder')}
          </Button>
        </div>
      </div>

      {showTerminals && (
        <div className="space-y-1.5">
          <label htmlFor={terminalId} className="text-xs text-muted-foreground">
            {t('code.terminal')}
          </label>
          <Select value={effectiveTerminal} onValueChange={(value) => onSelectTerminal(value)} disabled={disabled}>
            <SelectTrigger id={terminalId} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {terminals.map((terminal) => (
                <SelectItem key={terminal.id} value={terminal.id}>
                  {terminal.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}
    </div>
  )
}
