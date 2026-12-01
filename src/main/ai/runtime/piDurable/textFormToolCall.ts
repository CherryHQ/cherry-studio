import type { DurableReplyEvidence } from '@cherrystudio/agent-runtime-pi-durable'
import type { CherryMessagePart } from '@shared/data/types/message'
import { readCherryMeta, TOOL_EXECUTION_NOTICE_NO_TOOL_EXECUTED, withCherryMeta } from '@shared/data/types/uiParts'

const CHERRY_DELIVERY_CONTENT_RE =
  /<<<CHERRY_SESSION_CONTENT boundary="([^"]+)">>>([\s\S]*?)<<<END_CHERRY_SESSION_CONTENT boundary="\1">>>/g
const SYSTEM_REMINDER_USER_RE =
  /<system-reminder>\nThe user sent the following message:\n([\s\S]*?)\nThis message arrived while you were already working\.[\s\S]*?<\/system-reminder>/g

const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)$/

const NO_EXECUTION_PATTERNS: readonly RegExp[] = [
  /\b(?:do\s+not|don'?t|never|without|no)\s+(?:actually\s+)?(?:run(?:ning)?|execut(?:e|ing)|invok(?:e|ing)|call(?:ing)?|perform(?:ing)?|trigger(?:ing)?)\b/i,
  /\b(?:not\s+to\s+(?:run|execute|invoke|call)|no\s+execution|dry[\s-]?run\s+only|example\s+only|for\s+reference\s+only|for\s+illustration\s+only)\b/i,
  /(?:不要|别|勿|切勿|请勿|无需|不用|不必|禁止|不实际|非实际)\s*(?:真正|实际)?\s*(?:运行|执行|调用|触发|操作)/,
  /(?:仅|只|只需|只需要|只要)\s*(?:展示|显示|输出|打印|给出|提供|返回|列出|写下|示范|演示|说明)[^。！？\n]{0,24}(?:JSON|示例|样例|格式|结构|模板|代码|工具调用)/i
]

const ILLUSTRATIVE_REQUEST_PATTERNS: readonly RegExp[] = [
  /\b(?:show|give|provide|write|print|output|display|format|quote|demonstrate|illustrate|explain)\b[^.!?\n]{0,60}\b(?:example|sample|template|format|syntax|structure|payload|snippet|representation|schema)\b[^.!?\n]{0,40}\b(?:json|tool[\s-]?call|function[\s-]?call|call)\b/i,
  /\b(?:example|sample|template|format|syntax|structure|payload|schema)\b[^.!?\n]{0,40}\b(?:of|for)\b[^.!?\n]{0,40}\b(?:json|tool[\s-]?call|function[\s-]?call|calling|running)\b/i,
  /\bwhat\s+(?:does|would)\b[^.!?\n]{0,60}\b(?:json|tool[\s-]?call|function[\s-]?call)\b[^.!?\n]{0,30}\blook\s+like\b/i,
  /\b(?:quote|reproduce|echo(?:\s+back)?|repeat\s+verbatim)\b[^.!?\n]{0,60}\b(?:json|tool[\s-]?call|function[\s-]?call)\b/i,
  /\b(?:just|only|merely)\s+(?:show|print|output|display|return|write)\b[^.!?\n]{0,40}\b(?:json|tool[\s-]?call|example|sample)\b/i,
  /\b(?:show|give|print|output|display|write)\s+(?:me\s+)?(?:the\s+|a\s+)?(?:raw\s+|exact\s+)?json\s+(?:for|to\s+represent|representing|of)\s+(?:a\s+|an\s+|the\s+)?(?:tool[\s-]?call|function[\s-]?call|calling|running|invoking|executing)\b/i,
  /(?:示例|样例|例子|范例|模板|格式|结构|写法|示范|演示|长什么样|是什么样)[^。！？\n]{0,30}(?:JSON|工具调用|函数调用|tool)/i,
  /(?:JSON|工具调用|函数调用)[^。！？\n]{0,20}(?:示例|样例|例子|范例|模板|格式|结构|写法|长什么样|是什么样)/i,
  /(?:展示|给出|显示|打印|输出|写出|引用|复述|原样输出)[^。！？\n]{0,24}(?:调用|运行|执行)[^。！？\n]{0,24}的\s*JSON/i,
  /(?:引用|复述|原样输出|原样返回)[^。！？\n]{0,24}(?:JSON|工具调用)/i
]

const POSITIVE_EXECUTION_OVERRIDE_RE =
  /(?:^|[\s，,。；;])(?:actually\s+)?(?:go\s+ahead\s+and\s+|please\s+)?(?:run|execute|invoke|call)\s+(?:it|this|that)\b|实际(?:运行|执行|调用)/i

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isOfferedToolCallObject(value: unknown, offeredToolNames: ReadonlySet<string>): boolean {
  if (!isPlainRecord(value)) return false
  const hasName = Object.hasOwn(value, 'name')
  const hasTool = Object.hasOwn(value, 'tool')
  if (!hasName && !hasTool) return false
  if (hasName && hasTool && value.name !== value.tool) return false
  const toolName = hasName ? value.name : value.tool
  if (typeof toolName !== 'string' || !offeredToolNames.has(toolName)) return false
  if (!Object.hasOwn(value, 'arguments')) return false
  return isPlainRecord(value.arguments)
}

function findBalancedJsonEnd(text: string, start: number, openChar: '{' | '[', closeChar: '}' | ']'): number {
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < text.length; index++) {
    const ch = text[index]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === openChar) {
      depth++
    } else if (ch === closeChar) {
      depth--
      if (depth === 0) return index
    }
  }
  return -1
}

function isHorizontalWhitespaceToEol(text: string, from: number): { ok: boolean; nextLineStart: number } {
  let index = from
  while (index < text.length && text[index] !== '\n') {
    if (text[index] !== ' ' && text[index] !== '\t') return { ok: false, nextLineStart: from }
    index++
  }
  return { ok: true, nextLineStart: index < text.length ? index + 1 : index }
}

function leadingIndent(text: string, lineStart: number): { nonSpace: number; indent: number; lineEnd: number } {
  let index = lineStart
  while (index < text.length && (text[index] === ' ' || text[index] === '\t')) index++
  let lineEnd = index
  while (lineEnd < text.length && text[lineEnd] !== '\n') lineEnd++
  return { nonSpace: index, indent: index - lineStart, lineEnd }
}

function scanStandaloneJsonObjects(segment: string, offeredToolNames: ReadonlySet<string>): boolean {
  let cursor = 0
  while (cursor < segment.length) {
    const { nonSpace, indent, lineEnd } = leadingIndent(segment, cursor)
    const nextLine = lineEnd < segment.length ? lineEnd + 1 : lineEnd
    if (nonSpace === lineEnd) {
      cursor = nextLine
      continue
    }
    const first = segment[nonSpace]
    if (first === '[') {
      const end = findBalancedJsonEnd(segment, nonSpace, '[', ']')
      if (end !== -1) {
        const trailing = isHorizontalWhitespaceToEol(segment, end + 1)
        if (trailing.ok) {
          try {
            const parsed: unknown = JSON.parse(segment.slice(nonSpace, end + 1))
            if (Array.isArray(parsed)) {
              cursor = trailing.nextLineStart
              continue
            }
          } catch {
            // Not a valid JSON array (for example `[OK]` status tag); scan subsequent lines normally.
          }
        }
      }
      cursor = nextLine
      continue
    }
    if (first !== '{') {
      cursor = nextLine
      continue
    }
    const end = findBalancedJsonEnd(segment, nonSpace, '{', '}')
    if (end === -1) {
      cursor = nextLine
      while (cursor < segment.length) {
        const child = leadingIndent(segment, cursor)
        if (child.nonSpace === child.lineEnd || child.indent > indent) {
          cursor = child.lineEnd < segment.length ? child.lineEnd + 1 : child.lineEnd
          continue
        }
        break
      }
      continue
    }
    const trailing = isHorizontalWhitespaceToEol(segment, end + 1)
    if (!trailing.ok) {
      cursor = nextLine
      continue
    }
    try {
      const parsed: unknown = JSON.parse(segment.slice(nonSpace, end + 1))
      if (isOfferedToolCallObject(parsed, offeredToolNames)) return true
    } catch {
      // Conservative D1: malformed JSON is rejected without repair.
    }
    cursor = trailing.nextLineStart
  }
  return false
}

function isSupportedFenceInfo(info: string): boolean {
  return info === '' || /^json$/i.test(info)
}

function stripWrapperBoilerplate(raw: string): string {
  const deliveryMatches = [...raw.matchAll(CHERRY_DELIVERY_CONTENT_RE)]
  let text = deliveryMatches.length > 0 ? deliveryMatches.map((m) => m[2]).join('\n') : raw
  text = text.replace(SYSTEM_REMINDER_USER_RE, '$1')
  return text.trim()
}

/** Classifies whether final visible assistant text contains a standalone JSON text-form call to an offered tool. */
export function containsTextFormToolCall(text: string, offeredToolNames: ReadonlySet<string>): boolean {
  if (!offeredToolNames.size || !text.includes('{') || !text.includes('}')) return false
  const normalized = text.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  const plainLines: string[] = []

  const flushPlain = () => {
    if (!plainLines.length) return false
    const chunk = plainLines.join('\n')
    plainLines.length = 0
    return scanStandaloneJsonObjects(chunk, offeredToolNames)
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const match = FENCE_OPEN_RE.exec(line)
    if (match) {
      const fence = match[1]
      const fenceChar = fence[0]
      const info = match[2].trim()
      if (fenceChar === '`' && info.includes('`')) {
        plainLines.push(line)
        continue
      }
      if (flushPlain()) return true
      const closeRe = new RegExp(`^[ \\t]{0,3}${fenceChar}{${fence.length},}[ \\t]*$`)
      let closeIndex = -1
      for (let j = i + 1; j < lines.length; j++) {
        if (closeRe.test(lines[j])) {
          closeIndex = j
          break
        }
      }
      // An unclosed fence indicates truncated/malformed markdown; do not classify inside it.
      if (closeIndex === -1) return false
      if (isSupportedFenceInfo(info)) {
        const body = lines.slice(i + 1, closeIndex).join('\n')
        const trimmed = body.trim()
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
          try {
            const parsed: unknown = JSON.parse(trimmed)
            if (isOfferedToolCallObject(parsed, offeredToolNames)) return true
            i = closeIndex
            continue
          } catch {
            // Multiple objects or trailing stdout inside plain/json fence: scan standalone lines.
          }
        }
        if (scanStandaloneJsonObjects(body, offeredToolNames)) return true
      }
      i = closeIndex
      continue
    }
    plainLines.push(line)
  }

  return flushPlain()
}

/** Excludes explicit no-execution, example, format-demo, or quotation requests using the owning user input(s). */
export function isIllustrativeOrNoExecutionRequest(userTexts: readonly string[]): boolean {
  let suppressed = false
  for (const raw of userTexts) {
    const text = stripWrapperBoilerplate(raw)
    if (!text) continue
    if (
      NO_EXECUTION_PATTERNS.some((pattern) => pattern.test(text)) ||
      ILLUSTRATIVE_REQUEST_PATTERNS.some((pattern) => pattern.test(text))
    ) {
      suppressed = true
    } else if (suppressed && POSITIVE_EXECUTION_OVERRIDE_RE.test(text)) {
      suppressed = false
    }
  }
  return suppressed
}

export function shouldEmitNoToolExecutedNotice(
  evidence: Pick<DurableReplyEvidence, 'offeredToolNames' | 'hasToolActivity' | 'finalAnswerText' | 'userTexts'>
): boolean {
  if (evidence.hasToolActivity) return false
  if (!evidence.offeredToolNames.length) return false
  if (!evidence.finalAnswerText.includes('{') || !evidence.finalAnswerText.includes('}')) return false
  if (isIllustrativeOrNoExecutionRequest(evidence.userTexts)) return false
  return containsTextFormToolCall(evidence.finalAnswerText, new Set(evidence.offeredToolNames))
}

export function hasTextFormJsonCandidate(parts: readonly CherryMessagePart[] | undefined): boolean {
  if (!parts?.length) return false
  let hasOpen = false
  let hasClose = false
  for (const part of parts) {
    if (part.type !== 'text') continue
    if (readCherryMeta(part)?.toolExecutionNotice === TOOL_EXECUTION_NOTICE_NO_TOOL_EXECUTED) return false
    if (part.text.includes('{')) hasOpen = true
    if (part.text.includes('}')) hasClose = true
  }
  return hasOpen && hasClose
}

export function applyNoToolExecutedNoticeToParts(
  parts: readonly CherryMessagePart[]
): { changed: boolean; parts: CherryMessagePart[] } | undefined {
  const index = parts.findIndex((part) => part.type === 'text' && part.text.trim().length > 0)
  if (index < 0) return undefined
  const target = parts[index]
  if (target.type !== 'text') return undefined
  if (readCherryMeta(target)?.toolExecutionNotice === TOOL_EXECUTION_NOTICE_NO_TOOL_EXECUTED) {
    return { changed: false, parts: [...parts] }
  }
  const updated = withCherryMeta(target, { toolExecutionNotice: TOOL_EXECUTION_NOTICE_NO_TOOL_EXECUTED })
  return {
    changed: true,
    parts: parts.map((part, i) => (i === index ? updated : part))
  }
}
