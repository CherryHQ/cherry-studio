import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { visit } from 'unist-util-visit'

const parser = unified().use(remarkParse).use(remarkGfm)
const numericDefinition = /\[\^\d+\]:/

function readSection(text: string) {
  const definitions = new Map<string, string>()
  const occurrences: { label: string; offset: number }[] = []
  if (numericDefinition.test(text)) {
    visit(parser.parse(text), (node) => {
      if (node.type !== 'footnoteDefinition' && node.type !== 'footnoteReference') return
      if (!/^\d+$/.test(node.identifier) || !node.position) return
      const start = node.position.start.offset
      const end = node.position.end.offset
      if (start === undefined || end === undefined) return
      occurrences.push({ label: node.identifier, offset: start + 2 })
      if (node.type === 'footnoteDefinition' && !definitions.has(node.identifier)) {
        definitions.set(node.identifier, text.slice(start, end))
      }
    })
  }
  return { text, definitions, occurrences }
}

/** Message-local citation numbers share one namespace once the messages are written to one Markdown document. */
export function joinMarkdownMessages(messages: string[]): string {
  const separator = '\n---\n'
  if (messages.filter((text) => numericDefinition.test(text)).length < 2) return messages.join(separator)

  const sections = messages.map(readSection)
  // Introducing a definition for an unresolved [^N] would turn existing prose into a link.
  const reserved = new Set<string>()
  for (const text of messages) {
    for (const [, label] of text.matchAll(/\[\^(\d+)\]/g)) reserved.add(label)
  }
  const variants = new Map<string, Map<string, string>>()
  let nextNumber = 1

  return sections
    .map(({ text, definitions, occurrences }) => {
      const renames = new Map<string, string>()
      for (const [label, definition] of definitions) {
        const known = variants.get(label)
        if (!known) {
          variants.set(label, new Map([[definition, label]]))
          continue
        }
        let assigned = known.get(definition)
        if (!assigned) {
          while (reserved.has(String(nextNumber))) nextNumber++
          assigned = String(nextNumber++)
          known.set(definition, assigned)
        }
        if (assigned !== label) renames.set(label, assigned)
      }
      if (!renames.size) return text

      const parts: string[] = []
      let cursor = 0
      for (const { label, offset } of occurrences) {
        const replacement = renames.get(label)
        if (replacement) {
          parts.push(text.slice(cursor, offset), replacement)
          cursor = offset + label.length
        }
      }
      return parts.join('') + text.slice(cursor)
    })
    .join(separator)
}
