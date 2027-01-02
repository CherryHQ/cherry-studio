import { getToolName, isToolUIPart } from 'ai'

import { ipcApi } from '@renderer/ipc'
import type { ExportableMessage } from '@renderer/types/messageExport'
import { getRenderableTextContent } from '@renderer/utils/message/find'
import { anthropicInlineImageSchema, hasInlineToolMedia, mapRecognizedToolMediaBlocks } from '@shared/ai/toolMediaRef'
import { isDeferredToolOutput } from '@shared/ai/transport'
import type { CherryMessagePart } from '@shared/data/types/message'
import { type CodePartData, readCherryMeta } from '@shared/data/types/uiParts'
import { isPlainRecord } from '@shared/utils/type'

/**
 * 内容类型常量定义
 */
export const CONTENT_TYPES = {
  TEXT: 'text',
  CODE: 'code',
  THINKING: 'thinking',
  TOOL_USE: 'tools',
  CITATION: 'citations',
  TRANSLATION: 'translations',
  ERROR: 'errors',
  FILE: 'files',
  IMAGES: 'images'
} as const

export type ContentType = (typeof CONTENT_TYPES)[keyof typeof CONTENT_TYPES]

/**
 * 消息内容统计
 */
export interface MessageContentStats {
  text: number // 主文本块数量
  code: number // 代码块数量
  thinking: number // 思考块数量
  images: number // 图片数量
  files: number // 文件数量
  tools: number // 工具调用数量
  citations: number // 引用数量
  translations: number // 翻译数量
  errors: number // 错误数量
}

/**
 * 话题内容统计（包含消息数量）
 */
export interface TopicContentStats extends MessageContentStats {
  messages: number // 消息数量
}

export interface KnowledgeAttachment {
  name: string
  origin_name?: string
  path: string
  type: string
  fileEntryId?: string
}

/**
 * 消息预处理结果
 */
export interface MessagePreprocessResult {
  // 合并后的文本内容
  text: string

  // 文件列表
  files: KnowledgeAttachment[]
}

/**
 * 话题预处理结果
 */
export interface TopicPreprocessResult {
  // 合并后的文本内容（包含话题名称）
  text: string

  // 文件列表
  files: KnowledgeAttachment[]
}

// ── Parts helpers ────────────────────────────────────────────────────
// Read content units directly from `Message.parts` (CherryMessagePart[]).
// V2 has no standalone citation parts — citations live on text-part metadata
// and were never surfaced by the v1 block path either, so they stay at 0.

type FilePartLike = { type: 'file'; mediaType?: string; url?: string; filename?: string }

function filePartUrlToPath(url: string): string {
  if (!url.startsWith('file://')) return url

  try {
    const pathname = decodeURIComponent(new URL(url).pathname)
    if (/^\/[A-Za-z]:\//.test(pathname)) return pathname.slice(1).replace(/\//g, '\\')
    return pathname
  } catch {
    return url.replace(/^file:\/\//, '')
  }
}

function getParts(message: ExportableMessage): CherryMessagePart[] {
  return message.parts ?? []
}

function getDataPart<T>(part: CherryMessagePart): Partial<T> | undefined {
  if ('data' in part && part.data && typeof part.data === 'object') {
    return part.data as Partial<T>
  }
  return undefined
}

function isImageFilePart(part: FilePartLike): boolean {
  return Boolean(part.mediaType?.startsWith('image/'))
}

/**
 * 分析消息内容，统计各类型内容数量
 */
export function analyzeMessageContent(message: ExportableMessage): MessageContentStats {
  const stats: MessageContentStats = {
    text: 0,
    code: 0,
    thinking: 0,
    images: 0,
    files: 0,
    tools: 0,
    citations: 0,
    translations: 0,
    errors: 0
  }

  for (const part of getParts(message)) {
    switch (part.type) {
      case 'text':
        if ((part.text ?? '').trim()) stats.text++
        break
      case 'reasoning':
        stats.thinking++
        break
      case 'data-code':
        if ((getDataPart<CodePartData>(part)?.content ?? '').trim()) stats.code++
        break
      case 'data-error':
        stats.errors++
        break
      case 'data-translation':
        stats.translations++
        break
      case 'file': {
        const filePart = part as FilePartLike
        if (isImageFilePart(filePart)) stats.images++
        else if (filePart.url) stats.files++
        break
      }
      default:
        if (isToolUIPart(part)) stats.tools++
        break
    }
  }

  return stats
}

/**
 * 根据选择的内容类型，处理消息内容
 * 将选中的文本类型合并为字符串，提取文件列表
 */
export async function processMessageContent(
  message: ExportableMessage,
  selectedTypes: ContentType[]
): Promise<MessagePreprocessResult> {
  const textParts: string[] = []
  const files: KnowledgeAttachment[] = []

  // 提高查找效率
  const selectedTypeSet = new Set(selectedTypes)

  for (const [index, part] of getParts(message).entries()) {
    // 处理文本内容
    const textContent = await processTextlikePart(part, index, message.id, selectedTypeSet)
    if (textContent.trim()) {
      textParts.push(textContent)
    }

    // 处理文件内容
    if (selectedTypeSet.has(CONTENT_TYPES.FILE)) {
      const fileContent = filePartToMetadata(part)
      if (fileContent) {
        files.push(fileContent)
      }
    }
  }

  return {
    text: textParts.join('\n\n'),
    files
  }
}

// Part types whose Markdown is owned by `getRenderableTextContent`; the knowledge
// path only decides whether the user selected them, never how they serialize.
const CANONICAL_PART_CONTENT_TYPES: Partial<Record<CherryMessagePart['type'], ContentType>> = {
  text: CONTENT_TYPES.TEXT,
  'data-code': CONTENT_TYPES.CODE,
  'data-translation': CONTENT_TYPES.TRANSLATION,
  'data-error': CONTENT_TYPES.ERROR
}

/**
 * 处理所选类型的文本内容
 */
async function processTextlikePart(
  part: CherryMessagePart,
  index: number,
  messageId: string,
  selectedTypes: Set<ContentType>
): Promise<string> {
  const partId = `${messageId}-part-${index}`

  const canonicalContentType = CANONICAL_PART_CONTENT_TYPES[part.type]
  if (canonicalContentType) {
    return selectedTypes.has(canonicalContentType) ? getRenderableTextContent(part) : ''
  }

  switch (part.type) {
    case 'reasoning': {
      if (!selectedTypes.has(CONTENT_TYPES.THINKING)) return ''
      return `<think>\n${part.text || ''}\n</think>`
    }

    case 'file': {
      const filePart = part as FilePartLike
      if (isImageFilePart(filePart)) {
        if (!selectedTypes.has(CONTENT_TYPES.IMAGES)) return ''
        if (filePart.url) {
          return `<image id="${partId}" filename="${filePart.filename ?? ''}" type="${filePart.mediaType ?? ''}" />`
        }
        return `<image id="${partId}" />`
      }
      // 文件信息在文本中只作为元信息记录，实际文件在files数组中
      if (!selectedTypes.has(CONTENT_TYPES.FILE)) return ''
      if (!filePart.url) return ''
      return `<file id="${partId}" filename="${filePart.filename ?? ''}" type="${filePart.mediaType ?? ''}" />`
    }

    default: {
      if (!selectedTypes.has(CONTENT_TYPES.TOOL_USE) || !isToolUIPart(part)) return ''
      let output = part.state === 'output-error' ? part.resultProviderMetadata?.cherry?.deferredToolOutput : part.output
      if (isDeferredToolOutput(output)) {
        const result = await ipcApi.request('ai.tool.get_result', {
          ...output.$deferredToolResult,
          purpose: 'full',
          allowExcerpt: false
        })
        if (result.status !== 'ready' || result.purpose !== 'full') throw new Error('Tool result unavailable')
        output = result.output
      }

      const toolInfo = {
        id: part.toolCallId ?? partId,
        name: getToolName(part),
        state: part.state,
        input: part.input ?? (part.state === 'output-error' && 'rawInput' in part ? part.rawInput : undefined),
        errorText: part.errorText,
        // Keep text alongside media without indexing the binary payload as base64.
        output: mapRecognizedToolMediaBlocks(output, (block) => {
          if (!isPlainRecord(block)) return block
          if (hasInlineToolMedia(block)) return { type: block.type, mimeType: block.mimeType }
          const image = anthropicInlineImageSchema.safeParse(block)
          return image.success ? { type: 'image', mimeType: image.data.source.media_type } : block
        }).output
      }
      return `<tool>\n${JSON.stringify(toolInfo, null, 2)}\n</tool>`
    }
  }
}

/**
 * 将非图片文件 part 转换为文件元信息（图片不计入文件列表）
 */
function filePartToMetadata(part: CherryMessagePart): KnowledgeAttachment | null {
  if (part.type !== 'file') return null
  const filePart = part as FilePartLike
  if (isImageFilePart(filePart)) return null
  if (!filePart.url) return null
  return {
    fileEntryId: readCherryMeta(part)?.fileEntryId,
    name: filePart.filename ?? '',
    path: filePartUrlToPath(filePart.url),
    type: filePart.mediaType ?? ''
  }
}
