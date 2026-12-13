import { autoUpdate, computePosition, flip, offset, shift, size } from '@floating-ui/dom'
import type { Editor } from '@tiptap/core'
import type { MentionNodeAttrs } from '@tiptap/extension-mention'
import { posToDOMRect, ReactRenderer } from '@tiptap/react'
import type { SuggestionOptions } from '@tiptap/suggestion'
import i18n from 'i18next'
import type { LucideIcon } from 'lucide-react'
import {
  Bold,
  Calculator,
  CheckCircle,
  Code,
  FileCode,
  Heading1,
  Heading2,
  Heading3,
  Image,
  Italic,
  Link,
  List,
  ListOrdered,
  Minus,
  Omega,
  Quote,
  Redo,
  Strikethrough,
  Table,
  Type,
  Underline,
  Undo,
  X
} from 'lucide-react'

import { loggerService } from '@logger'
import { defaultLanguage } from '@shared/utils/languages'

import CommandListPopover from './CommandListPopover'

const logger = loggerService.withContext('RichEditor.Command')

export interface Command {
  id: string
  title: string
  description: string
  category: CommandCategory
  icon: LucideIcon
  keywords: string[]
  handler: (editor: Editor) => void
  isAvailable?: (editor: Editor) => boolean
  // Toolbar support
  showInToolbar?: boolean
  toolbarGroup?: 'text' | 'formatting' | 'blocks' | 'media' | 'structure' | 'history'
  formattingCommand?: string // Maps to FormattingCommand for state checking
}

export enum CommandCategory {
  TEXT = 'text',
  LISTS = 'lists',
  BLOCKS = 'blocks',
  MEDIA = 'media',
  STRUCTURE = 'structure',
  SPECIAL = 'special'
}

export interface CommandSuggestion {
  query: string
  range: any
  clientRect?: () => DOMRect | null
}

// Internal dynamic command registry
const commandRegistry = new Map<string, Command>()

export function registerCommand(cmd: Command): void {
  commandRegistry.set(cmd.id, cmd)
}

export function unregisterCommand(id: string): void {
  commandRegistry.delete(id)
}

export function getCommand(id: string): Command | undefined {
  return commandRegistry.get(id)
}

export function getAllCommands(): Command[] {
  return Array.from(commandRegistry.values())
}

export function getToolbarCommands(): Command[] {
  return getAllCommands().filter((cmd) => cmd.showInToolbar)
}

export function getCommandsByGroup(group: string): Command[] {
  return getAllCommands().filter((cmd) => cmd.toolbarGroup === group)
}

// Dynamic toolbar management
export function registerToolbarCommand(cmd: Command): void {
  if (!cmd.showInToolbar) {
    cmd.showInToolbar = true
  }
  registerCommand(cmd)
}

export function unregisterToolbarCommand(id: string): void {
  const cmd = getCommand(id)
  if (cmd) {
    cmd.showInToolbar = false
    // Keep command for slash menu, just hide from toolbar
  }
}

export function setCommandAvailability(id: string, isAvailable: (editor: Editor) => boolean): void {
  const cmd = getCommand(id)
  if (cmd) {
    cmd.isAvailable = isAvailable
  }
}

// Convenience functions for common scenarios
export function disableCommandsWhen(commandIds: string[], condition: (editor: Editor) => boolean): void {
  commandIds.forEach((id) => {
    setCommandAvailability(id, (editor) => !condition(editor))
  })
}

export function hideToolbarCommandsWhen(commandIds: string[], condition: () => boolean): void {
  if (condition()) {
    commandIds.forEach((id) => unregisterToolbarCommand(id))
  } else {
    commandIds.forEach((id) => {
      const cmd = getCommand(id)
      if (cmd) {
        cmd.showInToolbar = true
      }
    })
  }
}

// Default command definitions
const DEFAULT_COMMANDS: Command[] = [
  {
    id: 'bold',
    title: 'Bold',
    description: 'Make text bold',
    category: CommandCategory.TEXT,
    icon: Bold,
    keywords: ['bold', 'strong', 'b'],
    handler: (editor: Editor) => {
      editor.chain().focus().toggleBold().run()
    },
    showInToolbar: true,
    toolbarGroup: 'formatting',
    formattingCommand: 'bold'
  },
  {
    id: 'italic',
    title: 'Italic',
    description: 'Make text italic',
    category: CommandCategory.TEXT,
    icon: Italic,
    keywords: ['italic', 'emphasis', 'i'],
    handler: (editor: Editor) => {
      editor.chain().focus().toggleItalic().run()
    },
    showInToolbar: true,
    toolbarGroup: 'formatting',
    formattingCommand: 'italic'
  },
  {
    id: 'underline',
    title: 'Underline',
    description: 'Underline text',
    category: CommandCategory.TEXT,
    icon: Underline,
    keywords: ['underline', 'u'],
    handler: (editor: Editor) => {
      editor.chain().focus().toggleUnderline().run()
    },
    showInToolbar: true,
    toolbarGroup: 'formatting',
    formattingCommand: 'underline'
  },
  {
    id: 'strike',
    title: 'Strikethrough',
    description: 'Strike through text',
    category: CommandCategory.TEXT,
    icon: Strikethrough,
    keywords: ['strikethrough', 'strike', 's'],
    handler: (editor: Editor) => {
      editor.chain().focus().toggleStrike().run()
    },
    showInToolbar: true,
    toolbarGroup: 'formatting',
    formattingCommand: 'strike'
  },
  {
    id: 'inlineCode',
    title: 'Inline Code',
    description: 'Add inline code',
    category: CommandCategory.SPECIAL,
    icon: Code,
    keywords: ['code', 'inline', 'monospace'],
    handler: (editor: Editor) => {
      editor.chain().focus().toggleCode().run()
    },
    showInToolbar: true,
    toolbarGroup: 'formatting',
    formattingCommand: 'code'
  },
  {
    id: 'paragraph',
    title: 'Text',
    description: 'Start writing with plain text',
    category: CommandCategory.TEXT,
    icon: Type,
    keywords: ['text', 'paragraph', 'p'],
    handler: (editor: Editor) => {
      editor.chain().focus().setParagraph().run()
    },
    showInToolbar: true,
    toolbarGroup: 'text',
    formattingCommand: 'paragraph'
  },
  {
    id: 'heading1',
    title: 'Heading 1',
    description: 'Big section heading',
    category: CommandCategory.TEXT,
    icon: Heading1,
    keywords: ['heading', 'h1', 'title', 'big'],
    handler: (editor: Editor) => {
      editor.chain().focus().toggleHeading({ level: 1 }).run()
    },
    showInToolbar: true,
    toolbarGroup: 'text',
    formattingCommand: 'heading1'
  },
  {
    id: 'heading2',
    title: 'Heading 2',
    description: 'Medium section heading',
    category: CommandCategory.TEXT,
    icon: Heading2,
    keywords: ['heading', 'h2', 'subtitle', 'medium'],
    handler: (editor: Editor) => {
      editor.chain().focus().toggleHeading({ level: 2 }).run()
    },
    showInToolbar: true,
    toolbarGroup: 'text',
    formattingCommand: 'heading2'
  },
  {
    id: 'heading3',
    title: 'Heading 3',
    description: 'Small section heading',
    category: CommandCategory.TEXT,
    icon: Heading3,
    keywords: ['heading', 'h3', 'small'],
    handler: (editor: Editor) => {
      editor.chain().focus().toggleHeading({ level: 3 }).run()
    },
    showInToolbar: true,
    toolbarGroup: 'text',
    formattingCommand: 'heading3'
  },
  {
    id: 'bulletList',
    title: 'Bulleted list',
    description: 'Create a simple bulleted list',
    category: CommandCategory.LISTS,
    icon: List,
    keywords: ['bullet', 'list', 'ul', 'unordered'],
    handler: (editor: Editor) => {
      editor.chain().focus().toggleBulletList().run()
    },
    showInToolbar: true,
    toolbarGroup: 'blocks',
    formattingCommand: 'bulletList'
  },
  {
    id: 'orderedList',
    title: 'Numbered list',
    description: 'Create a list with numbering',
    category: CommandCategory.LISTS,
    icon: ListOrdered,
    keywords: ['number', 'list', 'ol', 'ordered'],
    handler: (editor: Editor) => {
      editor.chain().focus().toggleOrderedList().run()
    },
    showInToolbar: true,
    toolbarGroup: 'blocks',
    formattingCommand: 'orderedList'
  },
  {
    id: 'codeBlock',
    title: 'Code',
    description: 'Capture a code snippet',
    category: CommandCategory.BLOCKS,
    icon: FileCode,
    keywords: ['code', 'block', 'snippet', 'programming'],
    handler: (editor: Editor) => {
      editor.chain().focus().toggleCodeBlock().run()
    },
    showInToolbar: true,
    toolbarGroup: 'blocks',
    formattingCommand: 'codeBlock'
  },
  {
    id: 'blockquote',
    title: 'Quote',
    description: 'Capture a quote',
    category: CommandCategory.BLOCKS,
    icon: Quote,
    keywords: ['quote', 'blockquote', 'citation'],
    handler: (editor: Editor) => {
      editor.chain().focus().toggleBlockquote().run()
    },
    showInToolbar: true,
    toolbarGroup: 'blocks',
    formattingCommand: 'blockquote'
  },
  {
    id: 'divider',
    title: 'Divider',
    description: 'Add a horizontal line',
    category: CommandCategory.STRUCTURE,
    icon: Minus,
    keywords: ['divider', 'hr', 'line', 'separator'],
    handler: (editor: Editor) => {
      editor.chain().focus().setHorizontalRule().run()
    }
  },
  {
    id: 'image',
    title: 'Image',
    description: 'Insert an image',
    category: CommandCategory.MEDIA,
    icon: Image,
    keywords: ['image', 'img', 'picture', 'photo'],
    handler: (editor: Editor) => {
      editor.chain().focus().insertImagePlaceholder().run()
    },
    showInToolbar: true,
    toolbarGroup: 'media',
    formattingCommand: 'image'
  },
  {
    id: 'link',
    title: 'Link',
    description: 'Add a link',
    category: CommandCategory.SPECIAL,
    icon: Link,
    keywords: ['link', 'url', 'href'],
    handler: (editor: Editor) => {
      editor.chain().focus().setEnhancedLink({ href: '' }).run()
    },
    showInToolbar: true,
    toolbarGroup: 'media',
    formattingCommand: 'link'
  },
  {
    id: 'table',
    title: 'Table',
    description: 'Insert a table',
    category: CommandCategory.STRUCTURE,
    icon: Table,
    keywords: ['table', 'grid', 'rows', 'columns'],
    handler: (editor: Editor) => {
      editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()
    },
    showInToolbar: true,
    toolbarGroup: 'structure',
    formattingCommand: 'table'
  },
  // Additional commands for slash menu only
  {
    id: 'taskList',
    title: 'Task List',
    description: 'Create a checklist',
    category: CommandCategory.LISTS,
    icon: CheckCircle,
    keywords: ['task', 'todo', 'checklist', 'checkbox'],
    handler: (editor: Editor) => {
      editor.chain().focus().toggleTaskList().run()
    },
    showInToolbar: true,
    toolbarGroup: 'blocks',
    formattingCommand: 'taskList'
  },
  {
    id: 'hardBreak',
    title: 'Line Break',
    description: 'Insert a line break',
    category: CommandCategory.STRUCTURE,
    icon: X,
    keywords: ['break', 'br', 'newline'],
    handler: (editor: Editor) => {
      editor.chain().focus().setHardBreak().run()
    }
  },
  {
    id: 'inlineMath',
    title: 'Inline Equation',
    description: 'Insert inline equation',
    category: CommandCategory.BLOCKS,
    icon: Omega,
    keywords: ['inline', 'math', 'formula', 'equation', 'latex'],
    handler: (editor: Editor) => {
      editor.chain().focus().insertMathPlaceholder({ mathType: 'inline' }).run()
    },
    showInToolbar: true,
    toolbarGroup: 'blocks',
    formattingCommand: 'inlineMath'
  },
  {
    id: 'blockMath',
    title: 'Math Formula',
    description: 'Insert mathematical formula',
    category: CommandCategory.BLOCKS,
    icon: Calculator,
    keywords: ['math', 'formula', 'equation', 'latex'],
    handler: (editor: Editor) => {
      editor.chain().focus().insertMathPlaceholder({ mathType: 'block' }).run()
    },
    showInToolbar: true,
    toolbarGroup: 'blocks',
    formattingCommand: 'blockMath'
  },
  // History commands
  {
    id: 'undo',
    title: 'Undo',
    description: 'Undo last action',
    category: CommandCategory.SPECIAL,
    icon: Undo,
    keywords: ['undo', 'revert'],
    handler: (editor: Editor) => {
      editor.chain().focus().undo().run()
    },
    showInToolbar: true,
    toolbarGroup: 'history',
    formattingCommand: 'undo'
  },
  {
    id: 'redo',
    title: 'Redo',
    description: 'Redo last action',
    category: CommandCategory.SPECIAL,
    icon: Redo,
    keywords: ['redo', 'repeat'],
    handler: (editor: Editor) => {
      editor.chain().focus().redo().run()
    },
    showInToolbar: true,
    toolbarGroup: 'history',
    formattingCommand: 'redo'
  }
]

export interface CommandFilterOptions {
  query?: string
  category?: CommandCategory
  maxResults?: number
  enableImageInsertion?: boolean
  disabledCommands?: readonly string[]
}

function getLocalizedCommandText(cmd: Command, field: 'title' | 'description'): string {
  const key = `richEditor.commands.${cmd.id}.${field}`
  const translated = i18n.t(key)
  return translated === key ? cmd[field] : translated
}

// Filter commands based on search query and category
export function filterCommands(options: CommandFilterOptions = {}): Command[] {
  const { query = '', category, enableImageInsertion = true, disabledCommands = [] } = options

  let filtered = getAllCommands()
  const disabledCommandIds = new Set(disabledCommands)

  if (!enableImageInsertion) {
    disabledCommandIds.add('image')
  }

  if (disabledCommandIds.size > 0) {
    filtered = filtered.filter((cmd) => !disabledCommandIds.has(cmd.id))
  }

  // Filter by category if specified
  if (category) {
    filtered = filtered.filter((cmd) => cmd.category === category)
  }

  // Filter by search query
  if (query) {
    const locale = i18n.resolvedLanguage || i18n.language || defaultLanguage
    // Locale-agnostic lowercasing of `İ` emits `i + U+0307`, which `toLocaleLowerCase('tr')` preserves.
    const stripCombiningDotAfterI = /^tr(?:-|$)/i.test(locale)
    const normalizeLocalized = (value: string) => {
      const lower = value.toLocaleLowerCase(locale)
      return stripCombiningDotAfterI ? lower.replaceAll('i\u0307', 'i') : lower
    }
    const localizedQuery = normalizeLocalized(query).trim()
    const searchTerm = query.toLowerCase().trim()
    const matches = filtered.flatMap((cmd) => {
      const localizedTitle = normalizeLocalized(getLocalizedCommandText(cmd, 'title'))
      const localizedDescription = normalizeLocalized(getLocalizedCommandText(cmd, 'description'))
      const englishTitle = cmd.title.toLowerCase()
      const englishText = [englishTitle, cmd.description, ...cmd.keywords].join(' ').toLowerCase()
      if (!`${localizedTitle} ${localizedDescription}`.includes(localizedQuery) && !englishText.includes(searchTerm))
        return []

      // Sort by relevance (exact matches first, then title matches, then keyword matches)
      const exactTitleMatch = localizedTitle === localizedQuery || englishTitle === searchTerm
      const partialTitleMatch = localizedTitle.includes(localizedQuery) || englishTitle.includes(searchTerm)
      const rank = exactTitleMatch ? 0 : partialTitleMatch ? 1 : 2
      return [{ cmd, rank }]
    })

    // Tie-break on the English title so the order stays the same in every locale.
    matches.sort((a, b) => a.rank - b.rank || a.cmd.title.localeCompare(b.cmd.title))
    filtered = matches.map(({ cmd }) => cmd)
  }

  return filtered
}

const updatePosition = (editor: Editor, element: HTMLElement) => {
  const virtualElement = {
    getBoundingClientRect: () => posToDOMRect(editor.view, editor.state.selection.from, editor.state.selection.to)
  }

  computePosition(virtualElement, element, {
    placement: 'bottom-start',
    strategy: 'fixed',
    middleware: [
      offset(4), // Add small offset from trigger
      flip({
        fallbackPlacements: ['top-start', 'bottom-end', 'top-end', 'bottom-start'],
        padding: 8 // Ensure some padding from viewport edges
      }),
      shift({
        padding: 8 // Prevent overflow on sides
      }),
      size({
        apply({ availableWidth, availableHeight, elements }) {
          // Ensure the popover doesn't exceed viewport bounds
          const maxHeight = Math.min(400, availableHeight - 16) // 16px total padding
          const maxWidth = Math.min(320, availableWidth - 16)

          Object.assign(elements.floating.style, {
            maxHeight: `${maxHeight}px`,
            maxWidth: `${maxWidth}px`,
            minWidth: '240px'
          })
        }
      })
    ]
  })
    .then(({ x, y, strategy, placement }) => {
      Object.assign(element.style, {
        position: strategy,
        left: `${x}px`,
        top: `${y}px`,
        width: 'max-content'
      })

      // Add data attribute to track current placement for styling
      element.setAttribute('data-placement', placement)
    })
    .catch((error) => {
      logger.error('Error positioning command list:', error)
    })
}

// Register default commands into the dynamic registry
DEFAULT_COMMANDS.forEach(registerCommand)

// TipTap suggestion configuration
export const commandSuggestion: Omit<SuggestionOptions<Command, MentionNodeAttrs>, 'editor'> = {
  char: '/',
  startOfLine: true,
  items: ({ query }: { query: string }) => {
    try {
      return filterCommands({ query })
    } catch (error) {
      logger.error('Error filtering commands:', error as Error)
      return []
    }
  },
  command: ({ editor, range, props }) => {
    editor.chain().focus().deleteRange(range).run()

    // Find the original command by id
    if (props.id) {
      const command = getCommand(props.id)
      if (command) {
        command.handler(editor)
      }
    }
  },

  render: () => {
    let component: ReactRenderer<any, any>
    let cleanup: (() => void) | undefined

    return {
      onStart: (props) => {
        if (!props?.items || !props?.clientRect) {
          logger.warn('Invalid props in command suggestion onStart')
          return
        }

        component = new ReactRenderer(CommandListPopover, {
          props,
          editor: props.editor
        })
        const element = component.element
        // element.style.position = 'absolute'
        element.style.zIndex = '1001'

        document.body.appendChild(element)

        // Set up auto-updating position that responds to scroll and resize
        const virtualElement = {
          getBoundingClientRect: () =>
            posToDOMRect(props.editor.view, props.editor.state.selection.from, props.editor.state.selection.to)
        }

        cleanup = autoUpdate(virtualElement, element, () => {
          updatePosition(props.editor, element)
        })

        // Initial position update
        updatePosition(props.editor, element)
      },

      onUpdate: (props) => {
        if (!props?.items || !props.clientRect) return

        component.updateProps(props)

        // Update position when items change (might affect size)
        if (component.element) {
          setTimeout(() => {
            updatePosition(props.editor, component.element)
          }, 0)
        }
      },

      onKeyDown: (props) => {
        // Let CommandListPopover handle events first
        const popoverHandled = component.ref?.onKeyDown?.(props.event)
        if (popoverHandled) {
          return true
        }

        // Handle Shift+Enter for newline when popover doesn't handle it
        if (props.event.key === 'Enter' && props.event.shiftKey) {
          props.event.preventDefault()
          // Close the suggestion menu
          if (cleanup) cleanup()
          component.destroy()
          // Use the view from SuggestionKeyDownProps to insert newline
          const { view } = props
          const { state, dispatch } = view
          const { tr } = state
          tr.insertText('\n')
          dispatch(tr)
          return true
        }

        if (props.event.key === 'Escape') {
          if (cleanup) cleanup()
          component.destroy()
          return true
        }

        return false
      },

      onExit: () => {
        if (cleanup) cleanup()
        const element = component.element
        element.remove()
        component.destroy()
      }
    }
  }
}

export const createCommandSuggestion = (
  options: Pick<CommandFilterOptions, 'enableImageInsertion' | 'disabledCommands'> = {}
): Omit<SuggestionOptions<Command, MentionNodeAttrs>, 'editor'> => {
  const { enableImageInsertion = true, disabledCommands } = options
  if (enableImageInsertion && !disabledCommands?.length) return commandSuggestion

  return {
    ...commandSuggestion,
    items: ({ query }: { query: string }) => {
      try {
        return filterCommands({ query, enableImageInsertion, disabledCommands })
      } catch (error) {
        logger.error('Error filtering commands:', error as Error)
        return []
      }
    }
  }
}
