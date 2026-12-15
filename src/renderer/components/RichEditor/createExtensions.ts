import { type Extensions, getSchema } from '@tiptap/core'
import { TaskItem, TaskList } from '@tiptap/extension-list'
import Mention from '@tiptap/extension-mention'
import {
  getHierarchicalIndexes,
  type TableOfContentDataItem,
  TableOfContents
} from '@tiptap/extension-table-of-contents'
import Typography from '@tiptap/extension-typography'
import { Markdown } from '@tiptap/markdown'
import type { Schema } from '@tiptap/pm/model'
import { StarterKit } from '@tiptap/starter-kit'

import { TableCell, TableHeader, TableRow } from '@cherrystudio/extension-table-plus'

import { createCommandSuggestion } from './command'
import { CodeBlockHighlight } from './extensions/codeBlockHighlight/codeBlockHighlight'
import { EnhancedImage } from './extensions/enhancedImage'
import { EnhancedLink, type EnhancedLinkOptions } from './extensions/enhancedLink'
import { EnhancedMath, type EnhancedMathOptions } from './extensions/enhancedMath'
import { createMarkdownTable } from './extensions/markdownTable'
import { ParagraphLayout } from './extensions/paragraphLayout'
import { Placeholder } from './extensions/placeholder'
import { YamlFrontMatter } from './extensions/yamlFrontMatter'

/** Table row/column action handler shape (mirrors `@cherrystudio/extension-table-plus`). */
type TableActionHandler<T extends 'rowIndex' | 'colIndex'> = (
  args: { [K in T]: number } & { position?: { x: number; y: number } }
) => void

export interface CreateRichEditorExtensionsOptions {
  /** Whether the editor is editable (affects link hover behavior). */
  editable?: boolean
  paragraphLayout?: 'native' | 'justified'
  /** Placeholder text shown in the empty editor. */
  placeholder?: string
  /** Code theme for the code block extension. */
  codeTheme?: string
  /** Link hover callback. */
  onLinkHover?: EnhancedLinkOptions['onLinkHover']
  /** Link hover-end callback. */
  onLinkHoverEnd?: EnhancedLinkOptions['onLinkHoverEnd']
  /** Scroll parent for the table-of-contents active-item tracking. */
  tocScrollParent?: (() => HTMLElement | null) | null
  /** Table-of-contents update callback. */
  onTocUpdate?: (content: TableOfContentDataItem[]) => void
  /** Block math node click handler. */
  mathBlockOptions?: EnhancedMathOptions['blockOptions']
  /** Inline math node click handler. */
  mathInlineOptions?: EnhancedMathOptions['inlineOptions']
  /** Table row action-menu trigger. */
  onRowActionClick?: TableActionHandler<'rowIndex'>
  /** Table column action-menu trigger. */
  onColumnActionClick?: TableActionHandler<'colIndex'>
  /** Directory used to resolve relative image sources for display only. */
  imageBaseDir?: string
  /** Whether image input rules and insertion commands are enabled. */
  enableImageInsertion?: boolean
  /** Slash-menu commands hidden for this editor instance. */
  disabledCommands?: readonly string[]
}

/**
 * Single source of truth for the RichEditor's Tiptap extension set.
 *
 * Both `useRichEditor` (production) and the markdown round-trip tests build their editor from this
 * factory so the test schema can never silently drift from production — the drift that previously let
 * GFM-table serialization break unnoticed. Interactive callbacks (link hover, math click, table action
 * menus, ToC tracking) are injected by the hook; they do not affect markdown parse/serialize, so tests
 * call this with no options and still exercise the exact same node/mark schema and markdown hooks.
 */
export const createRichEditorExtensions = (options: CreateRichEditorExtensionsOptions = {}): Extensions => {
  const {
    editable = true,
    paragraphLayout = 'native',
    placeholder = '',
    codeTheme = 'one-light',
    onLinkHover,
    onLinkHoverEnd,
    tocScrollParent,
    onTocUpdate,
    mathBlockOptions,
    mathInlineOptions,
    onRowActionClick,
    onColumnActionClick,
    imageBaseDir,
    enableImageInsertion = true,
    disabledCommands
  } = options

  let tableSchema: Schema | undefined
  const extensions: Extensions = [
    ParagraphLayout.configure({ enabled: paragraphLayout === 'justified' }),
    // Native Markdown parsing/serialization via the official @tiptap/markdown AST
    // (marked-based). Custom nodes contribute their own parse/render hooks.
    Markdown.configure({
      markedOptions: {
        gfm: true
      }
    }),
    StarterKit.configure({
      heading: {
        levels: [1, 2, 3, 4, 5, 6]
      },
      codeBlock: false,
      link: false
    }),
    EnhancedLink.configure({
      onLinkHover,
      onLinkHoverEnd,
      editable
    }),
    TableOfContents.configure({
      getIndex: getHierarchicalIndexes,
      onUpdate: onTocUpdate ?? (() => {}),
      scrollParent: (tocScrollParent as any) ?? window
    }),
    CodeBlockHighlight.configure({
      theme: codeTheme,
      defaultLanguage: 'text'
    }),
    EnhancedMath.configure({
      blockOptions: mathBlockOptions,
      inlineOptions: mathInlineOptions
    }),
    EnhancedImage.configure({ enableInputRules: enableImageInsertion, imageBaseDir }),
    Placeholder.configure({
      placeholder,
      showOnlyWhenEditable: true,
      showOnlyCurrent: true,
      includeChildren: false
    }),
    YamlFrontMatter,
    Mention.configure({
      HTMLAttributes: {
        class: 'mention'
      },
      suggestion: createCommandSuggestion({ enableImageInsertion, disabledCommands })
    }),
    Typography,
    createMarkdownTable(() => (tableSchema ??= getSchema(extensions))).configure({
      resizable: true,
      allowTableNodeSelection: true,
      onRowActionClick,
      onColumnActionClick
    }),
    TableRow,
    TableHeader.extend({ content: '(paragraph | image)+' }),
    TableCell.configure({
      allowNestedNodes: false
    }),
    TaskList,
    TaskItem.configure({
      nested: true
    })
  ]
  return extensions
}
