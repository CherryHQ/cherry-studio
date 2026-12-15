import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { visit } from 'unist-util-visit'

import type { ExportableMessage } from '@renderer/types/messageExport'
import { readTextFile } from '@renderer/utils/file'
import { markdownToPlainText } from '@renderer/utils/markdown'
import { readComposerFileTokenSourceIdFromTokenId } from '@renderer/utils/message/composerFileTokenSource'
import { getComposerTextFromMessage, getComposerTokenClipboardText } from '@renderer/utils/message/composerTokens'
import { getNamingTextContent, getToolCitationExport } from '@renderer/utils/message/find'
import type { ComposerMessageToken } from '@shared/data/types/uiParts'
import { readCherryMeta } from '@shared/data/types/uiParts'
import { tryFileUrlToPath } from '@shared/utils/file'

/**
 * 从消息内容中提取标题，限制长度并处理换行和标点符号。用于导出功能。
 * @param {string} str 输入字符串
 * @param {number} [length=80] 标题最大长度，默认为 80
 * @returns {string} 提取的标题
 */
export function getTitleFromString(str: string, length: number = 80): string {
  let title = str.trimStart().split('\n')[0]

  if (title.includes('。')) {
    title = title.split('。')[0]
  } else if (title.includes('，')) {
    title = title.split('，')[0]
  } else if (title.includes('.')) {
    title = title.split('.')[0]
  } else if (title.includes(',')) {
    title = title.split(',')[0]
  }

  if (title.length > length) {
    title = title.slice(0, length)
  }

  if (!title) {
    title = str.slice(0, length)
  }

  return title
}

export interface MarkdownSegment {
  text: string
  isCode: boolean
}

const FLOW_HTML_PARENTS = new Set(['root', 'blockquote', 'listItem'])
const PRE_BLOCK_START_REGEX = /^[ \t]*<pre(?=[\s>]|$)/i
const markdownParser = unified().use(remarkParse).freeze()

function splitMarkdownCodeBlocks(content: string): MarkdownSegment[] {
  const segments: MarkdownSegment[] = []
  let cursor = 0

  visit(markdownParser.parse(content), ['code', 'html'], (node, _index, parent) => {
    if (
      node.type === 'html' &&
      (!parent || !FLOW_HTML_PARENTS.has(parent.type) || !PRE_BLOCK_START_REGEX.test(node.value))
    )
      return
    const { position } = node
    if (!position) return
    const { start, end } = position
    if (typeof start.offset !== 'number' || typeof end.offset !== 'number') return

    // Keep indentation and container prefixes on the opening line with the original code.
    const lineStart = start.offset - start.column + 1
    if (cursor < lineStart) {
      segments.push({ text: content.slice(cursor, lineStart), isCode: false })
    }
    segments.push({ text: content.slice(lineStart, end.offset), isCode: true })
    cursor = end.offset
  })

  if (cursor < content.length) {
    segments.push({ text: content.slice(cursor), isCode: false })
  }
  return segments
}

export function mapMarkdownProseBlocks<T extends { contents: string[] }>(
  content: string,
  transform: (proseParts: string[]) => T
): Omit<T, 'contents'> & { content: string; segments: MarkdownSegment[] } {
  const segments = splitMarkdownCodeBlocks(content)
  const proseParts = segments.filter((segment) => !segment.isCode).map((segment) => segment.text)
  const { contents: resolvedProse, ...rest } = transform(proseParts)
  let proseIndex = 0
  const resolvedSegments: MarkdownSegment[] = segments.map((segment) =>
    segment.isCode ? segment : { text: resolvedProse[proseIndex++] ?? '', isCode: false }
  )
  return { ...rest, content: resolvedSegments.map((segment) => segment.text).join(''), segments: resolvedSegments }
}

/**
 * 处理文本中的引用标记
 * @param content 原始文本内容
 * @param mode 处理模式：'remove' 移除引用，'normalize' 标准化为Markdown格式
 * @returns 处理后的文本
 */
export const processCitations = (
  content: string,
  mode: 'remove' | 'normalize' = 'remove',
  formatFootnoteLabel: (num: string) => string = (num) => num
): string => {
  return processCitationSegments(splitMarkdownCodeBlocks(content), mode, formatFootnoteLabel)
}

export const processCitationSegments = (
  segments: readonly MarkdownSegment[],
  mode: 'remove' | 'normalize' = 'remove',
  formatFootnoteLabel: (num: string) => string = (num) => num
): string => {
  const processedParts = segments.map(({ text: part, isCode }) => {
    if (isCode) {
      return part
    }

    const inlineCode: string[] = []
    let sentinel = '\uE000'
    while (part.includes(sentinel)) sentinel += '\uE000'
    let result = part.replace(/(`+)[^\r\n]+?\1/g, (match) => {
      inlineCode.push(match)
      return `${sentinel}${inlineCode.length - 1}${sentinel}`
    })

    if (mode === 'remove') {
      // 移除各种形式的引用标记
      result = result
        .replace(/\[<sup[^>]*data-citation[^>]*>\d+<\/sup>\]\([^)]*\)/g, '')
        .replace(/\[<sup[^>]*>\d+<\/sup>\]\([^)]*\)/g, '')
        .replace(/<sup[^>]*data-citation[^>]*>\d+<\/sup>/g, '')
        .replace(/\[(\d+)\](?!\()/g, '')
    } else if (mode === 'normalize') {
      // 标准化引用格式为Markdown脚注格式
      result = result
        // 将 [<sup data-citation='...'>数字</sup>](链接) 转换为 [^数字]
        .replace(/\[<sup[^>]*data-citation[^>]*>(\d+)<\/sup>\]\([^)]*\)/g, (_, num) => `[^${formatFootnoteLabel(num)}]`)
        // 将 [<sup>数字</sup>](链接) 转换为 [^数字]
        .replace(/\[<sup[^>]*>(\d+)<\/sup>\]\([^)]*\)/g, (_, num) => `[^${formatFootnoteLabel(num)}]`)
        // 将独立的 <sup data-citation='...'>数字</sup> 转换为 [^数字]
        .replace(/<sup[^>]*data-citation[^>]*>(\d+)<\/sup>/g, (_, num) => `[^${formatFootnoteLabel(num)}]`)
        // 将 [数字] 转换为 [^数字]（但要小心不要转换其他方括号内容）
        .replace(/\[(\d+)\](?!\()/g, (_, num) => `[^${formatFootnoteLabel(num)}]`)
    }

    // 按行处理，保留Markdown结构
    const lines = result.split('\n')
    const processedLines = lines.map((line) => {
      // 如果是引用块或其他特殊格式，不要修改空格
      if (line.match(/^>|^#{1,6}\s|^\s*[-*+]\s|^\s*\d+\.\s|^\s{4,}/)) {
        return line.replace(/(?<=\S)[ ]+/g, ' ').replace(/[ ]+$/g, '')
      }
      // 普通文本行，清理多余空格但保留基本格式
      return line.replace(/[ ]+/g, ' ').trim()
    })

    const restored = processedLines.join('\n')
    if (inlineCode.length === 0) return restored
    return restored.replace(new RegExp(`${sentinel}(\\d+)${sentinel}`, 'g'), (_, idx) => inlineCode[Number(idx)])
  })

  const last = segments.length - 1
  if (segments[0]?.isCode === false) processedParts[0] = processedParts[0].trimStart()
  if (segments[last]?.isCode === false) processedParts[last] = processedParts[last].trimEnd()
  return processedParts.join('')
}

/**
 * Reads each pasted-text file part's stored content, keyed by `fileTokenSourceId`, so
 * copy reproduces the pasted text. An unreadable file, or a URL that is not a file path,
 * falls back to the token label.
 * Distinct source IDs are read concurrently; duplicate IDs retry later paths until one succeeds.
 */
async function readPastedTextFileContents(messages: readonly ExportableMessage[]): Promise<Map<string, string>> {
  const candidatesBySourceId = new Map<string, string[]>()
  for (const message of messages) {
    for (const part of message.parts ?? []) {
      if (part.type !== 'file') continue
      const meta = readCherryMeta(part)
      if (meta?.composerFileKind !== 'pasted-text' || !meta.fileTokenSourceId) continue
      const path = part.url ? tryFileUrlToPath(part.url) : undefined
      if (path === undefined) continue
      const existing = candidatesBySourceId.get(meta.fileTokenSourceId)
      if (existing) existing.push(path)
      else candidatesBySourceId.set(meta.fileTokenSourceId, [path])
    }
  }

  const contents = new Map<string, string>()
  await Promise.all(
    [...candidatesBySourceId].map(async ([sourceId, paths]) => {
      for (const path of paths) {
        try {
          contents.set(sourceId, await readTextFile(path, { detectEncoding: true }))
          return
        } catch {
          // Leave the token's display label as the copy output for this file.
        }
      }
    })
  )
  return contents
}

function createPastedTextTokenTextResolver(
  contents: ReadonlyMap<string, string>
): (token: ComposerMessageToken, index: number) => string {
  return (token) => {
    if (token.kind === 'file') {
      const sourceId = readComposerFileTokenSourceIdFromTokenId(token.id)
      const content = sourceId ? contents.get(sourceId) : undefined
      if (content !== undefined) return content
    }
    return getComposerTokenClipboardText(token)
  }
}

const formatMessageAsPlainText = (
  message: ExportableMessage,
  getTokenText?: (token: ComposerMessageToken, index: number) => string
): string => {
  // Assistant/agent rows lead with the frozen producing author (survives rename/delete), like the header.
  const author = 'messageSnapshot' in message ? message.messageSnapshot : undefined
  const roleText = message.role === 'user' ? 'User:' : `${author?.name ?? 'Assistant'}:`
  const plainTextContent = markdownToPlainText(copyableTextContent(message, getTokenText)).trim()
  return `${roleText}\n${plainTextContent}`
}

/**
 * The message text a copy yields. Uses the gated text (drops error/translation) so
 * copying an errored or translated message gives the clean answer, not an error
 * dump — full-fidelity export keeps `getMainTextContent` instead.
 *
 * `[cite:id]` markers are resolved to plain `[N]` before `markdownToPlainText`
 * runs: left in, `remove-markdown` mangles a chain of them down to a bare
 * `cite:<id>` and the internal id ends up on the clipboard.
 */
const copyableTextContent = (
  message: ExportableMessage,
  getTokenText?: (token: ComposerMessageToken, index: number) => string
): string => {
  const content = getComposerTextFromMessage(message, getNamingTextContent(message), getTokenText)
  return getToolCitationExport(message, content).content
}

export const messageToPlainText = async (message: ExportableMessage): Promise<string> => {
  const contents = await readPastedTextFileContents([message])
  return markdownToPlainText(copyableTextContent(message, createPastedTextTokenTextResolver(contents))).trim()
}

export const messagesToPlainText = async (messages: ExportableMessage[]): Promise<string> => {
  const contents = await readPastedTextFileContents(messages)
  const getTokenText = createPastedTextTokenTextResolver(contents)
  return messages.map((message) => formatMessageAsPlainText(message, getTokenText)).join('\n\n')
}
