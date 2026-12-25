import { Document, FileReader as VectorStoreFileReader } from '@vectorstores/core'
import { Parser } from 'htmlparser2'

import { clampSurrogateBoundary } from '@shared/utils/text'

const HTML_PARSE_CHUNK_SIZE = 256 * 1024

const IGNORED_TAGS = new Set(['script', 'style', 'xml'])

const BLOCK_TAGS = new Set(
  (
    'address article aside blockquote br caption dd details dialog div dl dt fieldset figcaption ' +
    'figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr li main nav ol p pre section summary ' +
    'table tbody tfoot thead tr ul'
  ).split(' ')
)

const CELL_TAGS = new Set(['td', 'th'])

/**
 * Extract readable text from HTML in linear time without blocking the event loop.
 * Keeps entities unescaped (`decodeEntities: false`) so escaped markup like `&lt;div&gt;`
 * stays literal text instead of being stripped as a tag.
 */
export async function extractHtmlText(html: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted()
  if (!html) {
    return ''
  }

  let ignoredDepth = 0
  let inHead = false
  const parts: string[] = []
  const pushDelimiter = (name: string) => {
    if (BLOCK_TAGS.has(name)) parts.push('\n')
    else if (CELL_TAGS.has(name)) parts.push(' ')
  }

  const parser = new Parser(
    {
      onopentag(name) {
        if (IGNORED_TAGS.has(name)) {
          ignoredDepth += 1
          return
        }
        if (ignoredDepth > 0) {
          return
        }
        if (name === 'head') {
          inHead = true
          return
        }
        if (name === 'body') {
          // HTML5 allows omitting </head>, so opening <body> implicitly closes it.
          inHead = false
          return
        }
        if (inHead) {
          return
        }
        pushDelimiter(name)
      },
      ontext(text) {
        if (ignoredDepth === 0 && !inHead) {
          parts.push(text)
        }
      },
      onclosetag(name) {
        if (IGNORED_TAGS.has(name)) {
          ignoredDepth = Math.max(0, ignoredDepth - 1)
          return
        }
        if (ignoredDepth > 0) {
          return
        }
        if (name === 'head') {
          inHead = false
          return
        }
        if (inHead) {
          return
        }
        pushDelimiter(name)
      }
    },
    { decodeEntities: false, lowerCaseTags: true }
  )

  let offset = 0
  while (offset < html.length) {
    signal?.throwIfAborted()
    let nextOffset = Math.min(offset + HTML_PARSE_CHUNK_SIZE, html.length)
    if (nextOffset < html.length) {
      const clamped = clampSurrogateBoundary(html, nextOffset)
      nextOffset = clamped > offset ? clamped : Math.min(offset + 2, html.length)
    }

    parser.write(html.slice(offset, nextOffset))
    offset = nextOffset

    if (offset < html.length) {
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
  }

  signal?.throwIfAborted()
  parser.end()

  return parts
    .join('')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export class KnowledgeHtmlReader extends VectorStoreFileReader<Document> {
  constructor(private readonly signal?: AbortSignal) {
    super()
  }

  async loadDataAsContent(fileContent: Uint8Array): Promise<Document[]> {
    this.signal?.throwIfAborted()
    const html = new TextDecoder('utf-8').decode(fileContent)
    const text = await extractHtmlText(html, this.signal)
    return [new Document({ text })]
  }
}
