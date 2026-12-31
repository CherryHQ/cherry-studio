import { fromMarkdown } from 'mdast-util-from-markdown'
import type { Extension, State } from 'micromark-util-types'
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

// Keep explicit fences at any indentation while limiting HTML block
// openers to three columns relative to their Markdown container.
const fenceParseExtension: Extension = {
  disable: { null: ['codeIndented'] },
  flow: {
    60: {
      tokenize(effects, ok, nok) {
        const tail = this.events.at(-1)
        const indent = tail?.[1].type === 'linePrefix' ? tail[2].sliceSerialize(tail[1], true).length : 0
        if (this.interrupt || indent < 4) return nok

        const consumeLine: State = (code) => {
          if (code === null || code < -2) {
            effects.exit('lineSuffix')
            return ok(code)
          }
          effects.consume(code)
          return consumeLine
        }

        effects.enter('lineSuffix')
        return consumeLine
      }
    }
  }
}

/**
 * Splits Markdown into fenced-code and prose segments using CommonMark block parsing
 * so fences inside lists (including unclosed or same-line marker fences) end with their container.
 */
function splitMarkdownCodeFences(content: string): MarkdownSegment[] {
  if (!content.includes('```') && !content.includes('~~~')) {
    return [{ text: content, isCode: false }]
  }

  const tree = fromMarkdown(content, {
    extensions: [fenceParseExtension]
  })
  const segments: MarkdownSegment[] = []
  let cursor = 0

  visit(tree, 'code', (node) => {
    const { start, end } = node.position ?? {}
    if (start?.offset === undefined || end?.offset === undefined) return

    // Keep the opening line's indentation and container markers intact.
    const lineStart = start.offset - start.column + 1
    if (lineStart > cursor) {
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

/**
 * `markdownToPlainText` takes `[1][2]` for a reference link and keeps only `1`, so the numbers
 * `copyableTextContent` produces are masked while it runs. A linked `[1](url)` is not masked.
 */
const citedTextToPlainText = (content: string): string =>
  markdownToPlainText(content.replace(/\[(\d+)\](?![(:])/g, '\uE001$1\uE002')).replace(/\uE001(\d+)\uE002/g, '[$1]')

const formatMessageAsPlainText = (
  message: ExportableMessage,
  getTokenText?: (token: ComposerMessageToken, index: number) => string
): string => {
  // Assistant/agent rows lead with the frozen producing author (survives rename/delete), like the header.
  const author = 'messageSnapshot' in message ? message.messageSnapshot : undefined
  const roleText = message.role === 'user' ? 'User:' : `${author?.name ?? 'Assistant'}:`
  const plainTextContent = citedTextToPlainText(copyableTextContent(message, getTokenText)).trim()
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
  return citedTextToPlainText(copyableTextContent(message, createPastedTextTokenTextResolver(contents))).trim()
}

export const messagesToPlainText = async (messages: ExportableMessage[]): Promise<string> => {
  const contents = await readPastedTextFileContents(messages)
  const getTokenText = createPastedTextTokenTextResolver(contents)
  return messages.map((message) => formatMessageAsPlainText(message, getTokenText)).join('\n\n')
}
