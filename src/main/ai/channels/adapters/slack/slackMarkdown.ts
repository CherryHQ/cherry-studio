/**
 * Convert standard Markdown to Slack mrkdwn format.
 *
 * Key differences:
 * - Bold:          **text**  ->  *text*
 * - Italic:        *text*   ->  _text_
 * - Strikethrough: ~~text~~ ->  ~text~
 * - Links:         [text](url) -> <url|text>
 * - Headers:       # text   ->  *text*  (bold as substitute)
 *
 * Code blocks and inline code are preserved as-is since Slack
 * uses the same backtick syntax.
 */

import { parseLinkDestination, parseLinkTitle } from 'markdown-it/lib/helpers/index.mjs'

type Segment = { type: 'code'; text: string } | { type: 'text'; text: string }

/**
 * Split text into code (fenced blocks + inline) and non-code segments
 * so we only transform non-code portions.
 */
function splitCodeSegments(input: string): Segment[] {
  const segments: Segment[] = []
  // Match fenced code blocks (```...```) and inline code (`...`)
  const codePattern = /(```[\s\S]*?```|`[^`\n]+`)/g
  let lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = codePattern.exec(input)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ type: 'text', text: input.slice(lastIndex, match.index) })
    }
    segments.push({ type: 'code', text: match[0] })
    lastIndex = match.index + match[0].length
  }

  if (lastIndex < input.length) {
    segments.push({ type: 'text', text: input.slice(lastIndex) })
  }

  return segments
}

function convertLinks(text: string, protectUrl: (url: string) => string): string {
  const linkStart = /\[([^\]]+)\]\(\s*/g
  let result = ''
  let lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = linkStart.exec(text)) !== null) {
    const destination = parseLinkDestination(text, linkStart.lastIndex, text.length)
    if (!destination.ok) continue

    // The destination can contain parentheses. Wait for the outer delimiter in streaming drafts.
    let end = destination.pos
    while (end < text.length && /\s/.test(text[end])) end++
    if (end > destination.pos && text[end] !== ')') {
      const title = parseLinkTitle(text, end, text.length)
      if (!title.ok) continue
      end = title.pos
      while (end < text.length && /\s/.test(text[end])) end++
    }
    if (text[end] !== ')') continue

    // Markdown unescapes entities. Keep spaces and Slack's link delimiters inside the URL.
    const url = destination.str.replace(/[ <>|]/g, encodeURIComponent)
    result += text.slice(lastIndex, match.index) + `<${protectUrl(url)}|${match[1]}>`
    lastIndex = end + 1
    linkStart.lastIndex = lastIndex
  }

  return result + text.slice(lastIndex)
}

function convertTextSegment(text: string): string {
  // Restore destinations only after formatting so their decoded delimiters stay literal.
  const urls = new Map<string, string>()
  const reserved = new Set(text.match(/%%LINK_URL_\d+%%/g) ?? [])
  let nextUrlId = 0
  text = convertLinks(text, (url) => {
    let token: string
    do {
      token = `%%LINK_URL_${nextUrlId++}%%`
    } while (reserved.has(token))
    urls.set(token, url)
    return token
  })

  // Bold + italic: extract bold spans first to avoid * conflict.
  // Replace **text** with numbered placeholders, convert remaining *text* to _text_,
  // then restore bold placeholders as *text*.
  const boldSpans: string[] = []
  text = text.replace(/\*\*(.+?)\*\*/g, (_, content: string) => {
    const idx = boldSpans.length
    boldSpans.push(content)
    return `%%BOLD_${idx}%%`
  })

  // Italic: *text* -> _text_  (remaining single asterisks are italic)
  text = text.replace(/\*(.+?)\*/g, '_$1_')

  // Restore bold placeholders -> *text*
  text = text.replace(/%%BOLD_(\d+)%%/g, (_, idx: string) => `*${boldSpans[Number(idx)]}*`)

  // Strikethrough: ~~text~~ -> ~text~
  text = text.replace(/~~(.+?)~~/g, '~$1~')

  // Headers: lines starting with # -> bold text
  text = text.replace(/^#{1,6}\s+(.+)$/gm, '*$1*')

  return text.replace(/%%LINK_URL_\d+%%/g, (token) => urls.get(token) ?? token)
}

/**
 * Convert standard Markdown text to Slack mrkdwn.
 * Preserves code blocks and inline code untouched.
 */
export function toSlackMarkdown(markdown: string): string {
  if (!markdown) return markdown

  const segments = splitCodeSegments(markdown)
  return segments.map((s) => (s.type === 'code' ? s.text : convertTextSegment(s.text))).join('')
}
