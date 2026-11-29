import type { TFunction } from 'i18next'
import type { LucideProps } from 'lucide-react'
import type { ForwardRefExoticComponent, RefAttributes } from 'react'
import React, { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Tooltip } from '@cherrystudio/ui'

import { getCommandsByGroup } from './command'
import { ImageUploader } from './components/ImageUploader'
import MathInputDialog from './components/MathInputDialog'
import { ToolbarButton, ToolbarDivider, ToolbarWrapper } from './styles'
import type { FormattingCommand, FormattingState, ToolbarProps } from './types'

interface ToolbarItemInternal {
  id: string
  command?: FormattingCommand
  icon?: ForwardRefExoticComponent<Omit<LucideProps, 'ref'> & RefAttributes<SVGSVGElement>>
  type?: 'divider'
  handler?: () => void
}

// Group ordering for toolbar layout
const TOOLBAR_GROUP_ORDER = ['formatting', 'text', 'blocks', 'structure', 'media', 'history']

function getToolbarItems(enableImageInsertion: boolean, disabledCommands: readonly string[]): ToolbarItemInternal[] {
  const items: ToolbarItemInternal[] = []
  const disabledCommandIds = new Set(disabledCommands)

  if (!enableImageInsertion) {
    disabledCommandIds.add('image')
  }

  TOOLBAR_GROUP_ORDER.forEach((groupName, groupIndex) => {
    const groupCommands = getCommandsByGroup(groupName).filter((command) => !disabledCommandIds.has(command.id))

    if (groupCommands.length > 0 && groupIndex > 0) {
      items.push({ id: `divider-${groupIndex}`, type: 'divider' })
    }

    groupCommands.forEach((cmd) => {
      items.push({
        id: cmd.id,
        command: cmd.formattingCommand as FormattingCommand,
        icon: cmd.icon,
        handler: () => cmd.handler
      })
    })
  })

  return items
}

// Function to get tooltip text for toolbar commands
const getTooltipText = (t: TFunction, command: FormattingCommand): string => {
  const tooltipMap: Record<FormattingCommand, string> = {
    bold: t('richEditor.toolbar.bold'),
    italic: t('richEditor.toolbar.italic'),
    underline: t('richEditor.toolbar.underline'),
    strike: t('richEditor.toolbar.strike'),
    code: t('richEditor.toolbar.code'),
    clearMarks: t('richEditor.toolbar.clearMarks'),
    paragraph: t('richEditor.toolbar.paragraph'),
    heading1: t('richEditor.toolbar.heading1'),
    heading2: t('richEditor.toolbar.heading2'),
    heading3: t('richEditor.toolbar.heading3'),
    heading4: t('richEditor.toolbar.heading4'),
    heading5: t('richEditor.toolbar.heading5'),
    heading6: t('richEditor.toolbar.heading6'),
    bulletList: t('richEditor.toolbar.bulletList'),
    orderedList: t('richEditor.toolbar.orderedList'),
    codeBlock: t('richEditor.toolbar.codeBlock'),
    taskList: t('richEditor.toolbar.taskList'),
    blockquote: t('richEditor.toolbar.blockquote'),
    link: t('richEditor.toolbar.link'),
    undo: t('richEditor.toolbar.undo'),
    redo: t('richEditor.toolbar.redo'),
    table: t('richEditor.toolbar.table'),
    image: t('richEditor.toolbar.image'),
    blockMath: t('richEditor.toolbar.blockMath'),
    inlineMath: t('richEditor.toolbar.inlineMath')
  }

  return tooltipMap[command] || command
}

export const Toolbar: React.FC<ToolbarProps> = ({
  editor,
  formattingState,
  onCommand,
  scrollContainer,
  enableImageInsertion = true,
  disabledCommands = []
}) => {
  const { t } = useTranslation()
  // WAI-ARIA toolbar pattern: the toolbar is a single Tab stop and Arrow/Home/End keys
  // move between buttons with a roving tabindex. Disabled buttons are skipped.
  const [rovingItemId, setRovingItemId] = useState<string | null>(null)
  const buttonRefs = useRef(new Map<string, HTMLButtonElement>())
  const [showImageUploader, setShowImageUploader] = useState(false)
  const [showMathInput, setShowMathInput] = useState(false)
  const [placeholderCallbacks, setPlaceholderCallbacks] = useState<{
    onMathSubmit?: (latex: string) => void
    onMathCancel?: () => void
    onMathFormulaChange?: (formula: string) => void
    mathDefaultValue?: string
    mathPosition?: { x: number; y: number; top: number }
    onImageSelect?: (imageUrl: string) => void
    onImageCancel?: () => void
  }>({})

  // Listen for custom events from placeholder nodes
  useEffect(() => {
    const handleMathDialog = (event: CustomEvent) => {
      const { defaultValue, onSubmit, onFormulaChange, position } = event.detail
      setPlaceholderCallbacks((prev) => ({
        ...prev,
        onMathSubmit: onSubmit,
        onMathCancel: () => {},
        onMathFormulaChange: onFormulaChange,
        mathDefaultValue: defaultValue,
        mathPosition: position
      }))
      setShowMathInput(true)
    }

    const handleImageUploader = (event: CustomEvent) => {
      if (!enableImageInsertion) return
      const { onImageSelect, onCancel } = event.detail
      setPlaceholderCallbacks((prev) => ({ ...prev, onImageSelect, onImageCancel: onCancel }))
      setShowImageUploader(true)
    }

    window.addEventListener('openMathDialog', handleMathDialog as EventListener)
    window.addEventListener('openImageUploader', handleImageUploader as EventListener)

    return () => {
      window.removeEventListener('openMathDialog', handleMathDialog as EventListener)
      window.removeEventListener('openImageUploader', handleImageUploader as EventListener)
    }
  }, [enableImageInsertion])

  if (!editor) {
    return null
  }

  const handleCommand = (command: FormattingCommand) => {
    if (command === 'image') {
      editor.chain().focus().insertImagePlaceholder().run()
    } else if (command === 'blockMath') {
      editor.chain().focus().insertMathPlaceholder({ mathType: 'block' }).run()
    } else if (command === 'inlineMath') {
      editor.chain().focus().insertMathPlaceholder({ mathType: 'inline' }).run()
    } else {
      onCommand(command)
    }
  }

  const handleImageSelect = (imageUrl: string) => {
    if (editor) {
      editor.chain().focus().setImage({ src: imageUrl }).run()
    }
    setShowImageUploader(false)
  }

  const toolbarItems = getToolbarItems(enableImageInsertion, disabledCommands)

  const focusableItems = toolbarItems.filter(
    (item) => item.type !== 'divider' && item.icon && item.command && !getDisabledState(formattingState, item.command)
  )
  const tabStopItemId = focusableItems.some((item) => item.id === rovingItemId)
    ? rovingItemId
    : (focusableItems[0]?.id ?? null)

  const moveFocusTo = (itemId: string | null) => {
    if (!itemId) return
    setRovingItemId(itemId)
    buttonRefs.current.get(itemId)?.focus()
  }

  const handleToolbarKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (focusableItems.length === 0) return
    // React bubbles events from portaled children (math dialog, popovers) and from
    // editable fields rendered inside the toolbar wrapper. Only keys pressed on a
    // registered formatting button belong to the roving handler.
    const target = event.target instanceof HTMLElement ? event.target : null
    if (!target || !Array.from(buttonRefs.current.values()).includes(target as HTMLButtonElement)) return
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const currentIndex = focusableItems.findIndex((item) => item.id === tabStopItemId)
    let nextIndex: number | null = null
    switch (event.key) {
      case 'ArrowRight':
        nextIndex = (currentIndex + 1) % focusableItems.length
        break
      case 'ArrowLeft':
        nextIndex = (currentIndex - 1 + focusableItems.length) % focusableItems.length
        break
      case 'Home':
        nextIndex = 0
        break
      case 'End':
        nextIndex = focusableItems.length - 1
        break
      default:
        return
    }
    event.preventDefault()
    moveFocusTo(focusableItems[nextIndex].id)
  }

  return (
    <ToolbarWrapper
      data-testid="rich-editor-toolbar"
      role="toolbar"
      aria-label={t('richEditor.toolbar.label')}
      onKeyDown={handleToolbarKeyDown}>
      {toolbarItems.map((item) => {
        if (item.type === 'divider') {
          return <ToolbarDivider key={item.id} />
        }

        const Icon = item.icon
        const command = item.command

        if (!Icon || !command) {
          return null
        }

        const isActive = getFormattingState(formattingState, command)
        const isDisabled = getDisabledState(formattingState, command)
        const tooltipText = getTooltipText(t, command)

        // The update guard reads DOM focus, so toolbar presses must not blur the editor before commands run.
        const buttonElement = (
          <ToolbarButton
            ref={(element: HTMLButtonElement | null) => {
              if (element) {
                buttonRefs.current.set(item.id, element)
              } else {
                buttonRefs.current.delete(item.id)
              }
            }}
            $active={isActive}
            data-active={isActive}
            disabled={isDisabled}
            tabIndex={item.id === tabStopItemId ? 0 : -1}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              setRovingItemId(item.id)
              handleCommand(command)
            }}
            data-testid={`toolbar-${command}`}
            aria-label={tooltipText}
            aria-pressed={isActive}>
            <Icon color="currentColor" />
          </ToolbarButton>
        )

        return (
          <Tooltip key={item.id} content={tooltipText}>
            {buttonElement}
          </Tooltip>
        )
      })}
      {enableImageInsertion && (
        <ImageUploader
          visible={showImageUploader}
          onImageSelect={(imageUrl) => {
            if (placeholderCallbacks.onImageSelect) {
              placeholderCallbacks.onImageSelect(imageUrl)
              setPlaceholderCallbacks((prev) => ({ ...prev, onImageSelect: undefined, onImageCancel: undefined }))
            } else {
              handleImageSelect(imageUrl)
            }
            setShowImageUploader(false)
          }}
          onClose={() => {
            if (placeholderCallbacks.onImageCancel) {
              placeholderCallbacks.onImageCancel()
              setPlaceholderCallbacks((prev) => ({ ...prev, onImageSelect: undefined, onImageCancel: undefined }))
            }
            setShowImageUploader(false)
          }}
        />
      )}
      <MathInputDialog
        visible={showMathInput}
        defaultValue={placeholderCallbacks.mathDefaultValue || ''}
        position={placeholderCallbacks.mathPosition}
        scrollContainer={scrollContainer}
        onSubmit={(formula) => {
          if (placeholderCallbacks.onMathSubmit) {
            placeholderCallbacks.onMathSubmit(formula)
          } else {
            if (editor && formula.trim()) {
              editor.chain().focus().insertBlockMath({ latex: formula }).run()
            }
          }
          setPlaceholderCallbacks((prev) => ({
            ...prev,
            onMathSubmit: undefined,
            onMathCancel: undefined,
            onMathFormulaChange: undefined,
            mathDefaultValue: undefined,
            mathPosition: undefined
          }))
          setShowMathInput(false)
        }}
        onCancel={() => {
          if (placeholderCallbacks.onMathCancel) {
            placeholderCallbacks.onMathCancel()
            setPlaceholderCallbacks((prev) => ({
              ...prev,
              onMathSubmit: undefined,
              onMathCancel: undefined,
              onMathFormulaChange: undefined,
              mathDefaultValue: undefined,
              mathPosition: undefined
            }))
          }
          setShowMathInput(false)
        }}
        onFormulaChange={(formula) => {
          if (placeholderCallbacks.onMathFormulaChange) {
            placeholderCallbacks.onMathFormulaChange(formula)
          } else {
            if (editor) {
              const mathNodeType = editor.schema.nodes.inlineMath || editor.schema.nodes.blockMath
              if (mathNodeType === editor.schema.nodes.inlineMath) {
                editor.chain().updateInlineMath({ latex: formula }).run()
              } else if (mathNodeType === editor.schema.nodes.blockMath) {
                editor.chain().updateBlockMath({ latex: formula }).run()
              }
            }
          }
        }}
      />
    </ToolbarWrapper>
  )
}

function getFormattingState(state: FormattingState, command: FormattingCommand): boolean {
  switch (command) {
    case 'bold':
      return state?.isBold || false
    case 'italic':
      return state?.isItalic || false
    case 'underline':
      return state?.isUnderline || false
    case 'strike':
      return state?.isStrike || false
    case 'code':
      return state?.isCode || false
    case 'paragraph':
      return state?.isParagraph || false
    case 'heading1':
      return state?.isHeading1 || false
    case 'heading2':
      return state?.isHeading2 || false
    case 'heading3':
      return state?.isHeading3 || false
    case 'heading4':
      return state?.isHeading4 || false
    case 'heading5':
      return state?.isHeading5 || false
    case 'heading6':
      return state?.isHeading6 || false
    case 'bulletList':
      return state?.isBulletList || false
    case 'orderedList':
      return state?.isOrderedList || false
    case 'codeBlock':
      return state?.isCodeBlock || false
    case 'blockquote':
      return state?.isBlockquote || false
    case 'link':
      return state?.isLink || false
    case 'table':
      return state?.isTable || false
    case 'taskList':
      return state?.isTaskList || false
    case 'blockMath':
      return state?.isMath || false
    case 'inlineMath':
      return state?.isInlineMath || false
    default:
      return false
  }
}

function getDisabledState(state: FormattingState, command: FormattingCommand): boolean {
  switch (command) {
    case 'bold':
      return !state?.canBold
    case 'italic':
      return !state?.canItalic
    case 'underline':
      return !state?.canUnderline
    case 'strike':
      return !state?.canStrike
    case 'code':
      return !state?.canCode
    case 'undo':
      return !state?.canUndo
    case 'redo':
      return !state?.canRedo
    case 'clearMarks':
      return !state?.canClearMarks
    case 'link':
      return !state?.canLink
    case 'table':
      return !state?.canTable
    case 'image':
      return !state?.canImage
    case 'blockMath':
      return !state?.canMath
    case 'inlineMath':
      return !state?.canMath
    default:
      return false
  }
}
