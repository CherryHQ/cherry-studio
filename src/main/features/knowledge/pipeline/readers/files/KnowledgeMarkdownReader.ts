import { MarkdownReader } from '@vectorstores/readers/markdown'

export class KnowledgeMarkdownReader extends MarkdownReader {
  override parseTups(content: string) {
    // Strip each wiki embed before hyperlink parsing can consume its opening bracket.
    const withoutEmbeds = content.replace(/!\[\[.*?\]\]/g, '')
    return this.markdownToTups(this.removeHyperlinks(withoutEmbeds))
  }
}
