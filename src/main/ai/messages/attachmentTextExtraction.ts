/**
 * Document → plain text extraction for the AI `read_file` tool.
 *
 * Single home for "turn a non-image, non-natively-consumable file into text":
 *   - `pdf`                          → `extractPdfText` (`@main/utils/pdf`)
 *   - `doc`                          → `word-extractor`
 *   - `xls`                          → SheetJS for legacy binary Excel
 *   - `docx/pptx/xlsx/od*`           → `officeparser`
 *   - no extension or an unrecognized extension (`FILE_TYPE.OTHER`) → conservative text decoding
 *   - known text / code             → encoding-aware decoding
 *
 * Conservative decoding returns `null` when the bytes are binary or their
 * legacy encoding is too ambiguous to decode safely.
 */

import { application } from '@application'
import { loggerService } from '@logger'
import { extractLegacyDocText } from '@main/utils/legacyDoc'
import { tryExtractLegacyXlsText } from '@main/utils/legacyXls'
import { extractPdfText } from '@main/utils/pdf'
import type { FileEntryId } from '@shared/data/types/file'
import { FILE_TYPE } from '@shared/types/file'
import { documentExts, getFileTypeByExt } from '@shared/utils/file'

import { runAttachmentWorker } from './attachmentWorkerClient'

const logger = loggerService.withContext('ai:documentExtraction')

/** Document extensions routed to officeparser after specialized readers have had a chance to extract text. */
const OFFICE_PARSER_EXTS = new Set(
  documentExts.map((ext) => ext.replace(/^\./, '')).filter((ext) => ext !== 'pdf' && ext !== 'doc')
)

const CACHE_TTL_MS = 30 * 60 * 1000

/** Model-facing note when a document yields no extractable text (scanned / image-only). */
export function noExtractableTextNote(filename: string): string {
  return `No extractable text found in "${filename}" — it may be a scanned or image-only document.`
}

async function extract(entryId: FileEntryId, ext: string, signal?: AbortSignal): Promise<string | null> {
  const { content } = await application.get('FileManager').read(entryId, { encoding: 'binary' })

  if (ext === 'pdf') return (await extractPdfText(content)).trim()

  if (ext === 'doc') return extractLegacyDocText(Buffer.from(content))
  if (ext === 'xls') {
    const text = await tryExtractLegacyXlsText(content)
    if (text !== null) return text
  }
  if (OFFICE_PARSER_EXTS.has(ext)) {
    // Delayed loading: officeparser (and the pdf stack it drags in) stays out of the boot path.
    const { default: officeParser } = await import('officeparser')
    const text = await officeParser.parseOfficeAsync(Buffer.from(content))
    return text.trim()
  }
  return runAttachmentWorker('decode', { content, conservative: getFileTypeByExt(ext) === FILE_TYPE.OTHER }, signal)
}

/**
 * Extract plain text from a file entry. For no extension or an unrecognized
 * extension (`FILE_TYPE.OTHER`), returns `null` when the bytes are binary or
 * their legacy encoding is too ambiguous to decode safely. May return an empty
 * string for scanned / image-only docs (the caller emits {@link noExtractableTextNote}). Throws on
 * unreadable file / parse failure, and rethrows the abort reason if `signal`
 * is aborted.
 */
export async function extractDocumentText(
  entryId: FileEntryId,
  opts: { signal?: AbortSignal; encoding?: 'utf8' } = {}
): Promise<string | null> {
  const fileManager = application.get('FileManager')
  opts.signal?.throwIfAborted()
  if (opts.encoding === 'utf8') {
    // Composer pastes have a known encoding. Never reuse or replace an auto-detected result.
    const { content } = await fileManager.read(entryId, { encoding: 'binary' })
    opts.signal?.throwIfAborted()
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content)
  }

  const cache = application.get('CacheService')
  const version = await fileManager.getVersion(entryId)
  const cacheKey = `doc-extraction:${entryId}:${version.mtime}:${version.size}`
  const cached = cache.get<string | null>(cacheKey)
  if (cached !== undefined) return cached

  if (opts.signal?.aborted) throw opts.signal.reason ?? new Error('Aborted')
  const entry = await fileManager.getById(entryId)
  const ext = entry.ext?.toLowerCase() ?? ''
  const text = await extract(entryId, ext, opts.signal)

  logger.debug('Processed document text', { entryId, ext, chars: text?.length ?? 0, binary: text === null })
  cache.set(cacheKey, text, CACHE_TTL_MS)
  return text
}
