import { ChevronDown, FolderOpen, X } from 'lucide-react'
import { type FC, type KeyboardEvent, useEffect, useId, useRef, useState } from 'react'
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
  const historyListboxId = useId()
  const historyListboxRef = useRef<HTMLDivElement | null>(null)
  const [activeHistoryIndex, setActiveHistoryIndex] = useState(-1)
  const historyOptionRefs = useRef(new Map<number, HTMLDivElement>())
  const directoryId = useId()
  const terminalId = useId()
  const showTerminals = (isMac || isWin) && terminals.length > 0
  const effectiveTerminal = selectedTerminal ?? ''

  const historyOptionId = (index: number) => `${historyListboxId}-option-${index}`

  // Opening the history listbox marks the current (else first) directory active, per the listbox pattern;
  // closing resets the keyboard state. Initialize once per open: removing a row changes the history array
  // and must keep the highlight near the removed row instead of jumping back to the selected one.
  const historyInitializedRef = useRef(false)
  useEffect(() => {
    if (!historyOpen) {
      historyInitializedRef.current = false
      setActiveHistoryIndex(-1)
      return
    }
    if (historyInitializedRef.current) {
      setActiveHistoryIndex((current) => Math.min(current, directoryHistory.length - 1))
      return
    }
    historyInitializedRef.current = true
    const selectedIndex = directoryHistory.findIndex((path) => path === directory)
    setActiveHistoryIndex(selectedIndex >= 0 ? selectedIndex : directoryHistory.length > 0 ? 0 : -1)
  }, [historyOpen, directoryHistory, directory])

  useEffect(() => {
    if (activeHistoryIndex < 0) return
    historyOptionRefs.current.get(activeHistoryIndex)?.scrollIntoView?.({ block: 'nearest' })
  }, [activeHistoryIndex])

  const handleHistoryKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (directoryHistory.length === 0) return
    const move = (next: number) => {
      event.preventDefault()
      setActiveHistoryIndex(next)
    }
    switch (event.key) {
      case 'ArrowDown':
        move((activeHistoryIndex + 1) % directoryHistory.length)
        return
      case 'ArrowUp':
        move((activeHistoryIndex - 1 + directoryHistory.length) % directoryHistory.length)
        return
      case 'Home':
        move(0)
        return
      case 'End':
        move(directoryHistory.length - 1)
        return
      case 'Delete':
      case 'Backspace':
        // Keyboard path for the row's Remove button, which is mouse-only and hidden from assistive technology.
        if (activeHistoryIndex >= 0 && directoryHistory[activeHistoryIndex]) {
          event.preventDefault()
          onRemoveDirectory?.(directoryHistory[activeHistoryIndex])
        }
        return
      case 'Enter':
      case ' ':
        // Enter/Space on an inner control (the select or remove button) activates
        // that control natively; only the listbox viewport turns them into a selection.
        if (event.target !== event.currentTarget) return
        event.preventDefault()
        if (activeHistoryIndex >= 0 && directoryHistory[activeHistoryIndex]) {
          onSelectDirectory?.(directoryHistory[activeHistoryIndex])
          setHistoryOpen(false)
        }
        return
      default:
        break
    }
  }

  return (
    <div className="space-y-3">
      <div className="space-y-1.5">
        <label htmlFor={directoryId} className="text-xs text-muted-foreground">
          {t('code.working_directory')}
        </label>
        <div className="flex w-full items-center">
          <Popover open={historyOpen && directoryHistory.length > 0} onOpenChange={setHistoryOpen}>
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
                          aria-haspopup="listbox"
                          aria-expanded={historyOpen}
                          aria-controls={historyListboxId}
                          disabled={disabled}>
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
              onOpenAutoFocus={(event) => {
                event.preventDefault()
                historyListboxRef.current?.focus()
              }}
              onCloseAutoFocus={(event) => {
                // Removing the last entry also removes the history trigger, so Radix has nothing to hand focus
                // back to. Keep it on the directory field instead of dropping it to the body.
                if (directoryHistory.length === 0) {
                  event.preventDefault()
                  document.getElementById(directoryId)?.focus()
                }
              }}>
              <ScrollArea
                className="max-h-60"
                viewportProps={{
                  ref: historyListboxRef,
                  id: historyListboxId,
                  role: 'listbox',
                  'aria-label': t('code.directory_history'),
                  tabIndex: -1,
                  'aria-activedescendant': activeHistoryIndex >= 0 ? historyOptionId(activeHistoryIndex) : undefined,
                  onKeyDown: handleHistoryKeyDown
                }}>
                {directoryHistory.map((path, index) => (
                  // A listbox may only contain options, so the Remove button is a mouse-only affordance hidden
                  // from assistive technology; keyboard users press Delete or Backspace on the active option.
                  // Pressing it keeps focus on the listbox, so removing a row never drops focus to the body.
                  <div key={path} className="flex min-w-0 items-center gap-1">
                    <div
                      id={historyOptionId(index)}
                      ref={(el) => {
                        if (el) {
                          historyOptionRefs.current.set(index, el)
                        } else {
                          historyOptionRefs.current.delete(index)
                        }
                      }}
                      role="option"
                      aria-selected={directory === path}
                      tabIndex={-1}
                      onClick={() => {
                        onSelectDirectory?.(path)
                        setHistoryOpen(false)
                      }}
                      className={
                        'flex min-w-0 flex-1 cursor-pointer items-center rounded-md px-2 py-1.5 text-sm hover:bg-muted' +
                        (index === activeHistoryIndex ? ' bg-muted' : '')
                      }>
                      <Tooltip content={path} asChild>
                        <span className="min-w-0 flex-1 truncate text-left">{path}</span>
                      </Tooltip>
                    </div>
                    <Tooltip content={t('code.directory_history.remove')}>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`${t('code.directory_history.remove')} ${path}`}
                        aria-hidden="true"
                        tabIndex={-1}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => onRemoveDirectory?.(path)}>
                        <X size={14} />
                      </Button>
                    </Tooltip>
                  </div>
                ))}
              </ScrollArea>
            </PopoverContent>
          </Popover>
          <Button variant="default" onClick={onSelectFolder} className="ml-2 h-9 shrink-0" disabled={disabled}>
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
