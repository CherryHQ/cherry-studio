import { textblockTypeInputRule } from '@tiptap/core'
import CodeBlock, { type CodeBlockOptions } from '@tiptap/extension-code-block'
import { Plugin, PluginKey } from '@tiptap/pm/state'

import { CodeBlockNodeReactRenderer } from './CodeBlockNodeView'
import { HighlightPlugin } from './highlightPlugin'

export interface CodeBlockHighlightOptions extends CodeBlockOptions {
  defaultLanguage: string
  theme: string
}
export const CodeBlockHighlight = CodeBlock.extend<CodeBlockHighlightOptions>({
  addOptions() {
    return {
      ...this.parent?.(),
      languageClassPrefix: 'language-',
      exitOnTripleEnter: true,
      exitOnArrowDown: true,
      defaultLanguage: 'text',
      theme: 'one-light',
      HTMLAttributes: {
        class: 'codeBlockShiki'
      }
    } as CodeBlockHighlightOptions
  },

  parseMarkdown(token, helpers) {
    // Marked already identified a code block. Its raw fence may still have leading spaces.
    return helpers.createNode(
      'codeBlock',
      { language: token.lang || null },
      token.text ? [helpers.createTextNode(token.text)] : []
    )
  },

  renderMarkdown(node, helpers) {
    const language = node.attrs?.language ?? ''
    const code = helpers.renderChildren(node.content ?? [])
    // Backtick fences cannot contain backticks in their info string.
    const marker = language.includes('`') ? '~' : '`'
    let length = 3
    for (const [run] of code.matchAll(marker === '`' ? /`{3,}/g : /~{3,}/g)) {
      length = Math.max(length, run.length + 1)
    }
    const fence = marker.repeat(length)
    return [fence + language, code, fence].join('\n')
  },

  addInputRules() {
    const parent = this.parent?.()

    return [
      ...(parent || []),
      // 支持动态语言匹配: ```语言名
      textblockTypeInputRule({
        find: /^```([a-zA-Z0-9#+\-_.]+)\s/,
        type: this.type,
        getAttributes: (match) => {
          const inputLanguage = match[1]?.toLowerCase().trim()
          if (!inputLanguage) return {}
          return { language: inputLanguage }
        }
      }),
      // 支持 ~~~ 语法
      textblockTypeInputRule({
        find: /^~~~([a-zA-Z0-9#+\-_.]+)\s/,
        type: this.type,
        getAttributes: (match) => {
          const inputLanguage = match[1]?.toLowerCase().trim()
          if (!inputLanguage) return {}
          return { language: inputLanguage }
        }
      })
    ]
  },

  addNodeView() {
    return CodeBlockNodeReactRenderer
  },

  addKeyboardShortcuts() {
    return {
      Tab: () => {
        if (this.editor.isActive(this.name)) {
          return this.editor.commands.insertContent('  ')
        }
        return false
      },
      'Shift-Tab': () => {
        if (this.editor.isActive(this.name)) {
          const { selection } = this.editor.state
          const { $from } = selection
          const start = $from.start()
          const content = $from.parent.textContent

          // Find the current line
          const beforeCursor = content.slice(0, $from.pos - start - 1)
          const lines = beforeCursor.split('\n')
          const currentLineIndex = lines.length - 1
          const currentLine = lines[currentLineIndex]

          // Check if line starts with spaces that can be removed
          if (currentLine.startsWith('  ')) {
            const lineStart = start + 1 + beforeCursor.length - currentLine.length
            return this.editor.commands.deleteRange({
              from: lineStart,
              to: lineStart + 2
            })
          }
        }
        return false
      }
    }
  },

  addProseMirrorPlugins() {
    const highlightPlugin = HighlightPlugin({
      name: this.name,
      defaultLanguage: this.options.defaultLanguage
    })

    const codeBlockEventPlugin = new Plugin({
      key: new PluginKey('codeBlockEvents'),
      props: {
        handleKeyDown: (view, event) => {
          const { selection } = view.state
          const { $from } = selection

          // Check if we're inside a code block and handle Enter key
          if ($from.parent.type.name === this.name && event.key === 'Enter') {
            const content = $from.parent.textContent
            const beforeCursor = content.slice(0, $from.pos - $from.start() - 1)
            const lines = beforeCursor.split('\n')
            const currentLine = lines[lines.length - 1]

            // Get indentation from current line
            const indent = currentLine.match(/^\s*/)?.[0] || ''

            // Insert newline with same indentation
            const tr = view.state.tr.insertText('\n' + indent, selection.from, selection.to)
            view.dispatch(tr)
            return true
          }
          return false
        }
      }
    })

    return [...(this.parent?.() || []), highlightPlugin, codeBlockEventPlugin]
  },

  addAttributes() {
    return {
      ...this.parent?.(),
      theme: {
        // 默认沿用扩展级别的 theme
        default: this.options.theme,
        parseHTML: (element) => element.getAttribute('data-theme'),
        renderHTML: (attrs) => (attrs.theme ? { 'data-theme': attrs.theme } : {})
      }
    }
  }
})

export default CodeBlockHighlight
