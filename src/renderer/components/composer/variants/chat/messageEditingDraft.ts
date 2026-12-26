import mime from 'mime'

import { isHiddenPart } from '@renderer/components/chat/messages/blocks/messagePartLayouts'
import i18n from '@renderer/i18n/resolver'
import { getFileExtension } from '@renderer/utils/file'
import type { ComposerAttachment } from '@renderer/utils/message/composerAttachment'
import {
  composerFileTokenIdFromSourceId,
  createComposerFileTokenSourceId,
  getComposerFileTokenSourceId,
  readComposerFileTokenIdSuffix
} from '@renderer/utils/message/composerFileTokenSource'
import type { KnowledgeBase } from '@shared/data/types/knowledge'
import type { CherryMessagePart } from '@shared/data/types/message'
import type { ComposerMessageTokenPayload } from '@shared/data/types/uiParts'
import { readCherryMeta } from '@shared/data/types/uiParts'
import { FILE_TYPE } from '@shared/types/file'
import { getFileTypeByExt } from '@shared/utils/file'

import { trimTextBoundaryBlankLines } from '../../composerDraft'
import { type ComposerSerializedDraft, type ComposerSerializedToken, isComposerDraftTokenKind } from '../../tokens'
import { chatComposerTokenId, getComposerTokenIds } from '../chatComposerTokens'

export interface EditableMessageDraft {
  text: string
  draftTokens: ComposerSerializedToken[]
  files: ComposerAttachment[]
}

const ANCHOR_ID_PREFIX = 'message-part'

const anchorIdPrefixFor = (messageId: string) => `${ANCHOR_ID_PREFIX}:${messageId}:`

/** Index span from the first to the last text part — the only stretch an edit can rewrite. */
function getEditableTextSpan(parts: CherryMessagePart[]): { start: number; end: number } | null {
  const start = parts.findIndex((part) => part.type === 'text')
  return start === -1 ? null : { start, end: parts.findLastIndex((part) => part.type === 'text') }
}

/**
 * `step-start` is dropped from an edited message rather than anchored. It renders as nothing, so a
 * chip for it is noise, and `restoreLegacyToolStepBoundaries` re-derives step boundaries from the
 * completed tool calls — but only for a message carrying *no* boundary at all, so a partial set is
 * worse than none.
 */
const isDroppedOnEdit = (part: CherryMessagePart) => part.type === 'step-start'

/** `mcp__server__tool` is a wire name; the chip shows what the message's own tool card shows. */
function getToolLabel(part: CherryMessagePart): string | undefined {
  const toolName =
    part.type === 'dynamic-tool'
      ? part.toolName
      : part.type.startsWith('tool-')
        ? part.type.slice('tool-'.length)
        : undefined
  if (!toolName) return undefined

  const mcpSegments = toolName.startsWith('mcp__') ? toolName.slice('mcp__'.length).split('__') : []
  return mcpSegments.length >= 2 ? `${mcpSegments[0]}:${mcpSegments.slice(1).join(':')}` : toolName
}

function getAnchorLabel(part: CherryMessagePart): string {
  if (part.type === 'reasoning') return i18n.t('chat.input.editing_part.reasoning')

  const toolLabel = getToolLabel(part)
  return toolLabel
    ? i18n.t('chat.input.editing_part.tool', { name: toolLabel })
    : i18n.t('chat.input.editing_part.content')
}

/**
 * The anchored part rides in the token id, not its payload: `ComposerTokenNode.renderHTML` drops
 * `payload`, so a chip that survives a cut, a paste or a drag keeps only its id. The message id is
 * part of the key as well, so a chip pasted into a different message's edit resolves to nothing
 * instead of splicing in whatever part happens to sit at that index.
 */
function readAnchorPartIndex(token: ComposerSerializedToken, messageId: string): number | undefined {
  if (token.kind !== 'messagePart' || !token.id.startsWith(anchorIdPrefixFor(messageId))) return undefined

  const partIndex = token.id.slice(anchorIdPrefixFor(messageId).length)
  return /^\d+$/.test(partIndex) ? Number(partIndex) : undefined
}

/**
 * Text parts joined by `\n\n`, with an anchor token standing in for every other part between
 * them. The editor tracks each anchor's position through the edit, so write-back can split the
 * draft there instead of collapsing `text → tool → text` into `text text → tool`. Parts outside
 * the text span keep their side of the message and need no anchor.
 *
 * Anchors spend exactly the separator their neighbours already need, so deleting every chip leaves
 * the plain `\n\n` join and no blank-line residue: one newline splits a chip from adjacent text,
 * and a run of adjacent chips shares a single line with no separator between them.
 *
 * Only parts the message itself renders get a chip. An `isHiddenPart` part draws nothing there, so
 * a chip for it would ask the reader to place something they never saw.
 */
function buildEditableText(
  parts: CherryMessagePart[],
  messageId: string
): { text: string; anchors: ComposerSerializedToken[] } {
  const span = getEditableTextSpan(parts)
  if (!span) return { text: '', anchors: [] }

  let text = ''
  let previous: 'none' | 'text' | 'anchor' = 'none'
  const anchors: ComposerSerializedToken[] = []

  for (let index = span.start; index <= span.end; index++) {
    const part = parts[index]
    if (part.type === 'file' || part.type === 'data-translation' || isHiddenPart(part)) continue

    if (part.type === 'text') {
      if (previous === 'text') text += '\n\n'
      else if (previous === 'anchor') text += '\n'
      text += part.text
      previous = 'text'
      continue
    }

    if (previous === 'text') text += '\n'
    anchors.push({
      id: `${anchorIdPrefixFor(messageId)}${index}`,
      kind: 'messagePart',
      label: getAnchorLabel(part),
      index: anchors.length,
      textOffset: text.length
    })
    previous = 'anchor'
  }

  return { text, anchors }
}

/**
 * Splices an edited draft back over the parts it was built from. Each surviving anchor keeps its
 * part where it was and splits the draft text around it, so an edit moves text only. `file` and
 * `data-translation` parts are dropped: the edited payload re-emits attachments, and translations
 * are derived from the text being replaced.
 *
 * A hidden part inside the span has no chip to place it, but it also draws nothing, so it survives
 * after the rewritten body instead of being dropped — the exception is `step-start`, whose position
 * is the whole point and which Main re-derives (see `isDroppedOnEdit`).
 */
export function replaceEditedMessageParts(
  originalParts: CherryMessagePart[],
  messageId: string,
  draft: ComposerSerializedDraft,
  editedParts: CherryMessagePart[]
): CherryMessagePart[] {
  const span = getEditableTextSpan(originalParts)
  if (!span) return editedParts

  const isKept = (part: CherryMessagePart) =>
    part.type !== 'file' && part.type !== 'data-translation' && part.type !== 'data-handoff' && !isDroppedOnEdit(part)
  const prefix = originalParts.slice(0, span.start).filter(isKept)
  const suffix = originalParts.slice(span.end + 1).filter(isKept)
  const hiddenInsideSpan = originalParts
    .slice(span.start, span.end + 1)
    .filter((part) => isKept(part) && isHiddenPart(part))

  const anchors = draft.tokens
    .flatMap((token) => {
      const partIndex = readAnchorPartIndex(token, messageId)
      if (partIndex === undefined || partIndex <= span.start || partIndex >= span.end) return []
      return [{ token, partIndex, part: originalParts[partIndex] }]
    })
    .toSorted((a, b) => a.token.textOffset - b.token.textOffset || a.token.index - b.token.index)

  if (!anchors.length) return [...prefix, ...editedParts, ...hiddenInsideSpan, ...suffix]

  const [textTemplate, ...tail] = editedParts
  const body: CherryMessagePart[] = []
  const anchoredPartIndexes = new Set<number>()
  let cursor = 0

  const pushText = (value: string) => {
    const text = trimTextBoundaryBlankLines(value)
    if (!text) return
    const template = body.some((part) => part.type === 'text') ? undefined : textTemplate
    body.push(template?.type === 'text' ? { ...template, text } : { type: 'text', text })
  }

  for (const anchor of anchors) {
    if (anchoredPartIndexes.has(anchor.partIndex)) continue
    anchoredPartIndexes.add(anchor.partIndex)

    const offset = Math.min(draft.text.length, Math.max(cursor, anchor.token.textOffset))
    pushText(draft.text.slice(cursor, offset))
    body.push(anchor.part)
    cursor = offset
  }
  pushText(draft.text.slice(cursor))

  return [...prefix, ...body, ...tail, ...hiddenInsideSpan, ...suffix]
}

function findEditableFileToken(
  part: Extract<CherryMessagePart, { type: 'file' }>,
  path: string,
  fileTokens: ComposerSerializedToken[],
  usedTokenIds: Set<string>
) {
  const cherry = readCherryMeta(part)
  const sourceIds = [cherry?.fileTokenSourceId, cherry?.fileEntryId, path].filter(
    (sourceId): sourceId is string => !!sourceId
  )
  const matchedToken = fileTokens.find(
    (token) =>
      !usedTokenIds.has(token.id) && sourceIds.some((sourceId) => readComposerFileTokenIdSuffix(token.id) === sourceId)
  )
  if (matchedToken) return matchedToken

  // Only fall back when exactly one file token remains unused — guessing among multiple unmatched
  // tokens could attach a part to the wrong token source id.
  const unusedTokens = fileTokens.filter(
    (token) => !usedTokenIds.has(token.id) && (!part.filename || token.label === part.filename)
  )
  return unusedTokens.length === 1 ? unusedTokens[0] : undefined
}

function readFileTokenPayload(payload: unknown): ComposerMessageTokenPayload | undefined {
  return typeof payload === 'object' && payload !== null ? payload : undefined
}

function normalizeExtension(raw: string | undefined) {
  const extension = raw?.trim().toLowerCase()
  if (!extension || extension === '.') return ''
  return extension.startsWith('.') ? extension : `.${extension}`
}

// mime can prefer aliases outside the composer's supported extensions (e.g. qt and mpga).
const MEDIA_EXTENSIONS = new Map([
  ['video/quicktime', '.mov'],
  ['audio/mpeg', '.mp3'],
  ['audio/mp3', '.mp3'],
  ['audio/ogg', '.ogg'],
  ['audio/flac', '.flac'],
  ['audio/x-flac', '.flac'],
  ['audio/aac', '.aac'],
  ['audio/wav', '.wav'],
  ['audio/wave', '.wav'],
  ['audio/x-wav', '.wav']
])

function getExtensionFromMediaType(mimeType: string) {
  if (!mimeType || mimeType === 'application/octet-stream') return ''
  return MEDIA_EXTENSIONS.get(mimeType) ?? normalizeExtension(mime.getExtension(mimeType) ?? undefined)
}

// mime maps TypeScript sources and MPEG transport streams to video/mp2t.
const TYPESCRIPT_MP2T_EXTS = new Set(['.ts', '.mts'])

function getMediaFileType(mimeType: string, isTypeScriptMp2t: boolean) {
  if (mimeType.startsWith('image/')) return FILE_TYPE.IMAGE
  if (mimeType.startsWith('audio/')) return FILE_TYPE.AUDIO
  if (mimeType.startsWith('video/')) return isTypeScriptMp2t ? FILE_TYPE.TEXT : FILE_TYPE.VIDEO
  return undefined
}

function createEditableAttachment(
  part: Extract<CherryMessagePart, { type: 'file' }>,
  index: number,
  fileTokenSourceId: string,
  tokenPayload: ComposerMessageTokenPayload | undefined
): ComposerAttachment | null {
  const url = part.url
  if (!url) return null

  const urlPath = url.split(/[?#]/, 1)[0]
  const name =
    tokenPayload?.origin_name ||
    tokenPayload?.name ||
    part.filename ||
    urlPath.split(/[\\/]/).pop() ||
    `attachment-${index + 1}`
  const mimeType = part.mediaType?.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  const urlExt = normalizeExtension(getFileExtension(urlPath))
  const tokenExt = normalizeExtension(tokenPayload?.ext)
  const nameExt = normalizeExtension(getFileExtension(name))
  const actualExt = urlExt || tokenExt || nameExt
  const isTypeScriptMp2t = mimeType === 'video/mp2t' && TYPESCRIPT_MP2T_EXTS.has(actualExt)
  const mediaFileType = getMediaFileType(mimeType, isTypeScriptMp2t)
  const rawMediaExt = getExtensionFromMediaType(mimeType)

  let ext: string
  let type
  if (mediaFileType) {
    const inferredType = getFileTypeByExt(rawMediaExt)
    const mediaExt = inferredType === FILE_TYPE.OTHER || inferredType === mediaFileType ? rawMediaExt : ''
    const candidates = [urlExt, mediaExt]
    ext =
      candidates.find((candidate) => getFileTypeByExt(candidate) === mediaFileType) ?? candidates.find(Boolean) ?? ''
    type = mediaFileType
  } else {
    const candidates = [urlExt, rawMediaExt, tokenExt, nameExt]
    ext =
      candidates.find((candidate) => getFileTypeByExt(candidate) !== FILE_TYPE.OTHER) ?? candidates.find(Boolean) ?? ''
    const extType = getFileTypeByExt(ext)
    type = extType !== FILE_TYPE.OTHER ? extType : (tokenPayload?.type ?? FILE_TYPE.OTHER)
  }

  return {
    fileTokenSourceId,
    name,
    origin_name: name,
    // The stored part carries a `file://` URL, not a filesystem path. Leave the
    // path absent rather than smuggling a URL through a path-typed field: the
    // edit flow re-sends the original part verbatim, so nothing downstream
    // needs it.
    path: undefined,
    previewUrl: url,
    size: tokenPayload?.size ?? 0,
    ext,
    type
  }
}

export function createEditableMessageDraft(parts: CherryMessagePart[], messageId: string): EditableMessageDraft {
  const textParts = parts.filter((part): part is Extract<CherryMessagePart, { type: 'text' }> => part.type === 'text')
  const { text, anchors } = buildEditableText(parts, messageId)
  // Recover the composer snapshot even when the reply was split across multiple text parts
  // (e.g. text → tool → text), so file/knowledge tokens remain restorable.
  const composer =
    textParts.length === 1
      ? readCherryMeta(textParts[0])?.composer
      : textParts.map((part) => readCherryMeta(part)?.composer).find((snapshot) => snapshot !== undefined)
  const draftTokens =
    composer?.tokens.flatMap((token) =>
      isComposerDraftTokenKind(token.kind)
        ? [
            {
              ...token,
              kind: token.kind
            }
          ]
        : []
    ) ?? []
  const fileTokens = draftTokens.filter((token) => token.kind === 'file')
  const usedFileTokenIds = new Set<string>()
  const attachmentByMatchedTokenId = new Map<string, ComposerAttachment>()
  const extraFileTokens: ComposerSerializedToken[] = []
  const files = parts.flatMap((part, index) => {
    if (part.type !== 'file') return []
    const path = part.url
    const token = path ? findEditableFileToken(part, path, fileTokens, usedFileTokenIds) : undefined
    if (token) usedFileTokenIds.add(token.id)
    const cherry = readCherryMeta(part)
    const fileTokenSourceId =
      getComposerFileTokenSourceId({ fileTokenSourceId: cherry?.fileTokenSourceId }) ??
      createComposerFileTokenSourceId()
    const file = createEditableAttachment(part, index, fileTokenSourceId, readFileTokenPayload(token?.payload))
    if (!file) return []
    if (token) attachmentByMatchedTokenId.set(token.id, file)
    else {
      extraFileTokens.push({
        id: composerFileTokenIdFromSourceId(file.fileTokenSourceId),
        kind: 'file',
        label: file.origin_name || file.name,
        index: draftTokens.length + extraFileTokens.length,
        textOffset: text.length,
        payload: file
      })
    }
    return [file]
  })
  // Live composer file tokens carry the attachment as their payload; the stored snapshot only
  // carries the serialized display fields. Restore the attachment so the token renders the same.
  const normalizedDraftTokens = draftTokens.flatMap((token) => {
    if (token.kind !== 'file') return [token]

    const file = attachmentByMatchedTokenId.get(token.id)
    return file ? [{ ...token, id: composerFileTokenIdFromSourceId(file.fileTokenSourceId), payload: file }] : []
  })

  return { text, draftTokens: [...normalizedDraftTokens, ...extraFileTokens, ...anchors], files }
}

export function getEditableKnowledgeBases(
  draftTokens: readonly ComposerSerializedToken[],
  selectableKnowledgeBases: readonly KnowledgeBase[]
) {
  const knowledgeTokenIds = getComposerTokenIds(draftTokens, 'knowledge')
  if (knowledgeTokenIds.size === 0) return []

  return selectableKnowledgeBases.filter((base) => knowledgeTokenIds.has(chatComposerTokenId.knowledge(base)))
}
