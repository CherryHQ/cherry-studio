import { ChevronDown, CircleSlash, Settings2 } from 'lucide-react'
import { type RefObject, useState } from 'react'

import { Button, DEFAULT_SELECTOR_CONTENT_HEIGHT, ScrollArea, Selector, useSelectorLayout } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { FileProcessorIcon } from '@renderer/components/icons/FileProcessorIcon'
import { ModelSelectorRow } from '@renderer/components/ModelSelector'
import { useListboxKeyboardNavigation } from '@renderer/hooks/useListboxKeyboardNavigation'
import type { KnowledgeSelectOption } from '@renderer/pages/knowledge/types'

export type FileProcessorSelectorOption = KnowledgeSelectOption & {
  disabled: boolean
  /**
   * Right-aligned note on the row — why it can't be used, or what selecting it
   * will cost. Per option rather than one label for the whole list: "not
   * configured" and "not downloaded" mean different things and only the latter
   * is still selectable.
   */
  statusLabel?: string
}

interface FileProcessorSelectorProps {
  value: string | null
  options: FileProcessorSelectorOption[]
  placeholder: string
  settingsLabel: string
  'aria-label'?: string
  onChange: (value: string | null) => void
  onSettingsNavigate: () => void
}

const FILE_PROCESSOR_ROW_HEIGHT = 36
const FILE_PROCESSOR_LIST_PADDING = 8
const FILE_PROCESSOR_SHELL_CHROME_HEIGHT = 69

const ProcessorRowIcon = ({ processorId }: { processorId: string }) => (
  <span
    className="inline-flex size-4 shrink-0 items-center justify-center"
    data-testid={`processor-icon-${processorId}`}>
    <FileProcessorIcon processorId={processorId} />
  </span>
)

function FileProcessorListBody({
  listboxId,
  listRef,
  ariaLabel,
  activeOptionId,
  fallbackHeight,
  options,
  value,
  activeIndex,
  getOptionId,
  onHoverIndex,
  onSelect
}: {
  listboxId: string
  listRef: RefObject<HTMLDivElement | null>
  ariaLabel?: string
  activeOptionId?: string
  fallbackHeight: number
  options: readonly FileProcessorSelectorOption[]
  value: string | null
  activeIndex: number
  getOptionId: (index: number) => string
  onHoverIndex: (index: number) => void
  onSelect: (value: string) => void
}) {
  const { availableListHeight } = useSelectorLayout()

  return (
    <ScrollArea
      contentProps={{ className: 'px-1 py-1' }}
      viewportProps={{
        id: listboxId,
        ref: listRef,
        role: 'listbox',
        'aria-label': ariaLabel,
        'aria-activedescendant': activeOptionId,
        tabIndex: 0,
        className: 'outline-none'
      }}
      className="min-h-0 flex-1"
      style={{ height: availableListHeight ?? fallbackHeight }}>
      {options.map((option, index) => {
        const selected = option.value === value
        const active = index === activeIndex

        return (
          <div
            key={option.value}
            className="py-0.5"
            data-listbox-option-index={index}
            onMouseEnter={() => {
              if (!option.disabled) onHoverIndex(index)
            }}>
            <ModelSelectorRow
              selected={selected}
              focused={active}
              disabled={option.disabled}
              showSelectedIndicator={selected}
              leading={<ProcessorRowIcon processorId={option.value} />}
              trailing={option.statusLabel ? <span className="text-[10px]">{option.statusLabel}</span> : undefined}
              onSelect={() => onSelect(option.value)}
              optionProps={{
                id: getOptionId(index),
                'aria-selected': selected,
                'data-active': active || undefined
              }}>
              <span className="truncate">{option.label}</span>
            </ModelSelectorRow>
          </div>
        )
      })}
    </ScrollArea>
  )
}

export const FileProcessorSelector = ({
  value,
  options,
  placeholder,
  settingsLabel,
  'aria-label': ariaLabel,
  onChange,
  onSettingsNavigate
}: FileProcessorSelectorProps) => {
  const [open, setOpen] = useState(false)
  const selectedOption = options.find((option) => option.value === value)
  const listHeight = options.length * FILE_PROCESSOR_ROW_HEIGHT + FILE_PROCESSOR_LIST_PADDING
  const contentHeight = Math.min(DEFAULT_SELECTOR_CONTENT_HEIGHT, listHeight + FILE_PROCESSOR_SHELL_CHROME_HEIGHT)

  const handleSelect = (nextValue: string | null) => {
    onChange(nextValue)
    setOpen(false)
  }

  const handleSettingsNavigate = () => {
    setOpen(false)
    onSettingsNavigate()
  }

  const { activeIndex, activeOptionId, getOptionId, handleKeyDown, listboxId, listRef, setActiveIndex } =
    useListboxKeyboardNavigation({
      open,
      options,
      value,
      onSelect: (option) => handleSelect(option.value)
    })

  return (
    <Selector.Root open={open} onOpenChange={setOpen}>
      <Selector.Trigger>
        <Button
          type="button"
          variant="outline"
          aria-label={ariaLabel}
          className={cn(
            'h-8 w-full min-w-0 justify-between gap-2 rounded-md px-3 text-sm font-normal shadow-none',
            selectedOption ? 'text-foreground' : 'text-muted-foreground'
          )}>
          <span className="flex min-w-0 flex-1 items-center gap-2">
            {selectedOption ? <ProcessorRowIcon processorId={selectedOption.value} /> : null}
            <span className="min-w-0 truncate text-left">{selectedOption?.label ?? placeholder}</span>
          </span>
          <ChevronDown className="size-4 shrink-0 opacity-50" />
        </Button>
      </Selector.Trigger>
      <Selector.Content
        width="var(--radix-popover-trigger-width)"
        sideOffset={4}
        contentHeight={contentHeight}
        onKeyDown={handleKeyDown}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          listRef.current?.focus()
        }}
        data-testid="file-processor-selector-content">
        <Selector.Body>
          <FileProcessorListBody
            listboxId={listboxId}
            listRef={listRef}
            ariaLabel={ariaLabel}
            activeOptionId={activeOptionId}
            fallbackHeight={listHeight}
            options={options}
            value={value}
            activeIndex={activeIndex}
            getOptionId={getOptionId}
            onHoverIndex={setActiveIndex}
            onSelect={handleSelect}
          />
        </Selector.Body>
        <Selector.Footer className="p-1">
          <Selector.Action icon={<Settings2 className="size-3.5" />} onClick={handleSettingsNavigate}>
            {settingsLabel}
          </Selector.Action>
          <Selector.SelectableAction
            icon={<CircleSlash className="size-3.5" />}
            selected={value === null}
            onClick={() => handleSelect(null)}>
            {placeholder}
          </Selector.SelectableAction>
        </Selector.Footer>
      </Selector.Content>
    </Selector.Root>
  )
}
