import { preferenceService } from '@data/PreferenceService'
import type { ExportableMessage } from '@renderer/types/messageExport'
import { readTextFile } from '@renderer/utils/file'
import { markdownToPlainText } from '@renderer/utils/markdown'
import { readComposerFileTokenSourceIdFromTokenId } from '@renderer/utils/message/composerFileTokenSource'
import { getComposerTextFromMessage, getComposerTokenClipboardText } from '@renderer/utils/message/composerTokens'
import { getNamingTextContent, getToolCitationExport } from '@renderer/utils/message/find'
import { readCherryMeta } from '@shared/data/types/uiParts'
import { tryFileUrlToPath } from '@shared/utils/file'

// A period inside "Node.js" or "3.12", or after a leading list number, does not end the sentence.
const TITLE_PERIOD_REGEX = /(?<!^\d+(?:\.\d+)*)(?:(?<![A-Za-z0-9])\.|\.(?![A-Za-z0-9]))/
// A comma inside "1,500" is a digit separator.
const TITLE_COMMA_REGEX = /(?<!\d),|,(?!\d)/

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
  } else if (TITLE_PERIOD_REGEX.test(title)) {
    title = title.split(TITLE_PERIOD_REGEX)[0]
  } else if (TITLE_COMMA_REGEX.test(title)) {
    title = title.split(TITLE_COMMA_REGEX)[0]
  }

  if (title.length > length) {
    title = title.slice(0, length)
  }

  if (!title) {
    title = str.slice(0, length)
  }

  return title
}

interface MarkdownSegment {
  text: string
  isCode: boolean
}

const FENCE_OPEN_REGEX = /^[ \t]*(`{3,}|~{3,})(.*)$/
const FENCE_CLOSE_REGEX = /^[ \t]*(`{3,}|~{3,})[ \t]*$/

/**
 * Splits Markdown into fenced-code and prose segments using CommonMark delimiter rules
 * so nested, empty, and unclosed code fences keep their exact contents untouched.
 */
function splitMarkdownCodeFences(content: string): MarkdownSegment[] {
  const lines = content.match(/[^\n]*\n|[^\n]+$/g)
  if (!lines) return [{ text: content, isCode: false }]

  const segments: MarkdownSegment[] = []
  let buffer = ''
  let openFence: { char: '`' | '~'; length: number } | null = null

  const flush = (isCode: boolean) => {
    if (!buffer) return
    segments.push({ text: buffer, isCode })
    buffer = ''
  }

  for (const line of lines) {
    const lineBreakIndex = line.endsWith('\r\n') ? line.length - 2 : line.endsWith('\n') ? line.length - 1 : line.length
    const lineBody = line.slice(0, lineBreakIndex)
    const lineBreak = line.slice(lineBreakIndex)

    if (!openFence) {
      const match = FENCE_OPEN_REGEX.exec(lineBody)
      if (match) {
        const [, fence, info] = match
        const char = fence[0] as '`' | '~'
        // Backtick fence info strings cannot contain backticks (keeps line-leading inline code intact).
        if (char === '~' || !info.includes('`')) {
          flush(false)
          openFence = { char, length: fence.length }
          buffer = line
          continue
        }
      }
      buffer += line
      continue
    }

    const closeMatch = FENCE_CLOSE_REGEX.exec(lineBody)
    if (closeMatch && closeMatch[1][0] === openFence.char && closeMatch[1].length >= openFence.length) {
      buffer += lineBody
      flush(true)
      openFence = null
      // Keep the trailing line break in prose so adjacent lines normalize unchanged.
      buffer = lineBreak
      continue
    }

    buffer += line
  }

  flush(openFence !== null)
  return segments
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
  const processedParts = splitMarkdownCodeFences(content).map(({ text: part, isCode }) => {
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

  return processedParts.join('').trim()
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

/**
 * `markdownToPlainText` takes `[1][2]` for a reference link and keeps only `1`, so the numbers
 * `copyableTextContent` produces are masked while it runs. A linked `[1](url)` is not masked.
 */
const citedTextToPlainText = (content: string): string =>
  markdownToPlainText(content.replace(/\[(\d+)\](?![(:])/g, '\uE001$1\uE002')).replace(/\uE001(\d+)\uE002/g, '[$1]')

const formatMessageAsPlainText = (
  message: ExportableMessage,
  contents: ReadonlyMap<string, string>,
  hideCitationMarkers = false
): string => {
  // Assistant/agent rows lead with the frozen producing author (survives rename/delete), like the header.
  const author = 'messageSnapshot' in message ? message.messageSnapshot : undefined
  const roleText = message.role === 'user' ? 'User:' : `${author?.name ?? 'Assistant'}:`
  return `${roleText}\n${copyableTextContent(message, contents, hideCitationMarkers)}`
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
  contents: ReadonlyMap<string, string>,
  hideCitationMarkers = false
): string => {
  // Pasted files are literal text. Expanding them before citation and Markdown cleanup can erase entire XML files.
  const text = getNamingTextContent(message)
  const pastes: string[] = []
  let sentinel = '\uE003'
  while (text.includes(sentinel)) sentinel += '\uE003'
  const content = getComposerTextFromMessage(message, text, (token) => {
    if (token.kind === 'file') {
      const sourceId = readComposerFileTokenSourceIdFromTokenId(token.id)
      const pasted = sourceId ? contents.get(sourceId) : undefined
      if (pasted !== undefined) {
        pastes.push(pasted)
        return `${sentinel}${pastes.length - 1}${sentinel}`
      }
    }
    return getComposerTokenClipboardText(token)
  })
  const format = (value: string) =>
    citedTextToPlainText(
      getToolCitationExport(message, value, hideCitationMarkers && message.role === 'assistant').content
    )
  const plain = format(content).trim()
  if (!pastes.length) return plain
  const markers = new RegExp(`${sentinel}(\\d+)${sentinel}`, 'g')
  if (plain.match(markers)?.length === pastes.length) {
    return plain.replace(markers, (_, index) => pastes[Number(index)])
  }

  // A citation or reference definition can consume a marker. Format the original prose on each side separately.
  return content
    .trim()
    .split(markers)
    .map((part, index) => {
      if (index % 2) return pastes[Number(part)]
      if (!part) return ''
      return format(part.replaceAll(']: ', `]${sentinel}: `)).replaceAll(sentinel, '')
    })
    .join('')
}

const readHideCitationMarkers = async () =>
  (await preferenceService.get('chat.message.show_citation_markers')) === false

export const messageToPlainText = async (message: ExportableMessage): Promise<string> => {
  const contents = await readPastedTextFileContents([message])
  const hideCitationMarkers = await readHideCitationMarkers()
  return copyableTextContent(message, contents, hideCitationMarkers)
}

export const messagesToPlainText = async (messages: ExportableMessage[]): Promise<string> => {
  const contents = await readPastedTextFileContents(messages)
  const hideCitationMarkers = await readHideCitationMarkers()
  return messages.map((message) => formatMessageAsPlainText(message, contents, hideCitationMarkers)).join('\n\n')
}
