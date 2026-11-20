/**
 * Durable storage for oversized tool-result text (#16786).
 *
 * The full text of a trimmed tool output lives in a FileManager internal
 * entry with `cleanupPolicy: 'delete_when_unreferenced'`; a
 * `chat_message_file_ref` row (role `'tool_output'`) ties its lifetime to the
 * referencing message. Entries are deduplicated by `contentHash` so the same
 * output re-persisted across turns / regenerate siblings is stored once.
 *
 * Shared by the persist-time trimmer and the in-flight middleware storage
 * adapter so both lanes converge on the same entry (and thus the same marker
 * bytes — provider prefix caches survive).
 */

import { createHash } from 'node:crypto'

import { application } from '@application'
import { hashContent } from '@main/utils/file'
import type { PersistedToolOutputEntitiesRef, PersistedToolOutputSingleRef } from '@shared/ai/transport'
import type { FileEntry } from '@shared/data/types/file'
import { hasMcpAppResult } from '@shared/types/mcpApp'
import type { Serializable } from '@shared/types/serializable'
import { SerializableSchema } from '@shared/utils/serializable'

export interface PersistedBlob {
  entry: FileEntry
  /** Content-addressed marker filename (`vfs_<sha256[:16]>.txt`) — byte-identical
   *  to the in-flight offloader's `_generateFilename`. */
  vfsFilename: string
}

/** Mirror of the offloader's content-addressed naming (sha256 hex, first 16). */
export function computeVfsFilename(text: string): string {
  const sha = createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16)
  return `vfs_${sha}.txt`
}

/**
 * True iff `entry` carries the exact fixed attributes
 * {@link persistToolOutputText} writes. A `$persistedToolOutput`-shaped value
 * can arrive inside arbitrary tool output (e.g. MCP results), so the
 * `fileEntryId` alone proves nothing — consumers must gate on this before
 * serving an entry's bytes or allow-listing its physical path.
 */
export function isToolOutputBlobEntry(entry: FileEntry): entry is Extract<FileEntry, { origin: 'internal' }> {
  return entry.origin === 'internal' && entry.cleanupPolicy === 'delete_when_unreferenced' && entry.ext === 'txt'
}

/**
 * Find-or-create the FileManager entry holding `text`. Dedup key is the
 * stored `contentHash` (xxh3, indexed); candidates are narrowed to entries
 * this module could have written (internal auto-cleanup `.txt` of the same
 * size) so an unrelated user file with colliding content is never adopted.
 */
export async function persistToolOutputText(text: string): Promise<PersistedBlob> {
  const vfsFilename = computeVfsFilename(text)
  const data = Buffer.from(text, 'utf8')
  const fileManager = application.get('FileManager')

  const candidates = await fileManager.findInternalByContentHash(hashContent(data))
  const match = candidates.find((c) => isToolOutputBlobEntry(c) && c.size === data.byteLength)
  if (match) return { entry: match, vfsFilename }

  const entry = await fileManager.createInternalEntry({
    source: 'bytes',
    data,
    name: vfsFilename.replace(/\.txt$/, ''),
    ext: 'txt',
    cleanupPolicy: 'delete_when_unreferenced'
  })
  return { entry, vfsFilename }
}

export interface PersistableText {
  text: string
  shape: PersistedToolOutputSingleRef['shape']
  metadata?: unknown
}

/**
 * Text projection of a tool output eligible for persist-time trimming.
 *
 * v1 scope (deliberately narrow): plain string outputs, and MCP result
 * envelopes whose `content` is exclusively text blocks. The extracted text is
 * byte-identical to what `mcpResultToTextSummary` feeds the model, so the
 * rendered marker matches the in-flight truncation of the same output.
 * Anything else (structured JSON, multimodal MCP content, unknown sibling
 * fields that reconstruction would drop) returns `null` — the output stays
 * full in the DB and the in-flight middleware keeps truncating it per
 * request.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Stored tool results are heterogeneous; trim only text envelopes whose complete content and siblings survive reconstruction.
export function extractPersistableText(output: unknown): PersistableText | null {
  if (typeof output === 'string') return { text: output, shape: 'text' }
  if (typeof output !== 'object' || output === null || Array.isArray(output)) return null

  // SAFETY: Only these optional envelope fields are read; their values remain unvalidated until the checks below.
  const record = output as { isError?: unknown; content?: unknown; metadata?: unknown }
  if (record.isError) return null
  // Reconstruction rebuilds only `content` + `metadata`; any other sibling
  // field would be silently lost, so its presence disqualifies the output.
  for (const key of Object.keys(record)) {
    if (key !== 'content' && key !== 'metadata' && key !== 'isError') return null
  }

  const content = record.content
  if (!Array.isArray(content) || content.length === 0) return null
  const hasApp = hasMcpAppResult(output)
  if (hasApp && content.length !== 1) return null
  const texts: string[] = []
  for (const item of content) {
    if (typeof item !== 'object' || item === null) return null
    // SAFETY: The object check permits field inspection; the following checks establish text-block eligibility.
    const block = item as { type?: unknown; text?: unknown }
    if (block.type !== 'text') return null
    if (block.text !== undefined && typeof block.text !== 'string') return null
    if (hasApp && Object.keys(block).some((key) => key !== 'type' && key !== 'text')) return null
    texts.push(block.text || '')
  }
  // '\n' join matches mcpResultToTextSummary for all-text content.
  return { text: texts.join('\n'), shape: 'mcp-content', metadata: record.metadata }
}

export interface ReconstructedMcpTextOutput {
  content: [{ type: 'text'; text: string }]
  metadata?: PersistedToolOutputSingleRef['metadata']
}

export type ReconstructedToolOutput = Serializable | ReconstructedMcpTextOutput

/**
 * Rebuild a tool output from its persisted envelope + the full text read back
 * from FileManager. `'mcp-content'` collapses the original text blocks into
 * one — the model-facing summary (`'\n'` join) and the rendered text are
 * unchanged by that. Single-blob (v1) shapes only; entities inflate via
 * {@link inflateEntities}.
 */
export function reconstructOutput(
  ref: PersistedToolOutputSingleRef,
  fullText: string
): string | ReconstructedMcpTextOutput {
  if (ref.shape === 'text') return fullText
  const output: ReconstructedMcpTextOutput = {
    content: [{ type: 'text', text: fullText }]
  }
  if (ref.metadata !== undefined) output.metadata = ref.metadata
  return output
}

/**
 * Splice `text` into a shallow clone of `skeleton` at a JSON-pointer-lite
 * `key` (`"/<index>/<field>"` or `"/<field>"`), preserving key insertion
 * order. Generic on the key so stored envelopes inflate without the codec
 * that produced them; unknown keys leave the skeleton untouched.
 */
export function spliceTextAtKey(skeleton: Serializable, key: string, text: string): Serializable {
  const segments = key.split('/').filter((s) => s.length > 0)
  if (segments.length === 0) return skeleton

  const replaceField = (record: Record<string, Serializable>, field: string): Record<string, Serializable> => {
    if (!(field in record)) return record
    return Object.fromEntries(
      Object.entries(record).map(([key, value]): [string, Serializable] => [key, key === field ? text : value])
    )
  }

  if (segments.length === 1) {
    if (typeof skeleton !== 'object' || skeleton === null || Array.isArray(skeleton)) return skeleton
    return replaceField(skeleton, segments[0])
  }
  const index = Number(segments[0])
  if (!Array.isArray(skeleton) || !Number.isInteger(index) || index < 0 || index >= skeleton.length) return skeleton
  const item = skeleton[index]
  if (typeof item !== 'object' || item === null || Array.isArray(item)) return skeleton
  const replaced = replaceField(item, segments[1])
  if (replaced === item) return skeleton
  const next = [...skeleton]
  next[index] = replaced
  return next
}

/** Inflate an entities envelope: splice each blob's text into the skeleton. */
export function inflateEntities(ref: PersistedToolOutputEntitiesRef, texts: Record<string, string>): Serializable {
  let value = SerializableSchema.parse(ref.skeleton)
  for (const blob of ref.blobRefs) {
    if (blob.key in texts) value = spliceTextAtKey(value, blob.key, texts[blob.key])
  }
  return value
}
