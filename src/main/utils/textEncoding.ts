import { isAscii, isUtf8 } from 'node:buffer'

import chardet from 'chardet'
import { ResultType, Sniffer } from 'encoding-sniffer/sniffer'
import iconv from 'iconv-lite'
import { isBinaryFileSync } from 'isbinaryfile'

import { MB } from '@shared/utils/constants'

export interface TextDecodingLogger {
  warn(message: string): void
  error(message: string): void
}

const MIN_LEGACY_ENCODING_CONFIDENCE = 80
const RELIABLE_LEGACY_ENCODINGS = new Set(['BIG5', 'EUC-JP', 'EUC-KR', 'GB18030', 'SHIFT_JIS', 'UTF-16BE', 'UTF-16LE'])

function hasSuspiciousDecodedCharacters(text: string): boolean {
  let controlCharacters = 0
  let characters = 0

  for (const character of text) {
    characters++
    const codePoint = character.codePointAt(0)!
    if (codePoint === 0 || codePoint === 0xfffd) return true
    if (
      (codePoint < 0x20 && codePoint !== 0x09 && codePoint !== 0x0a && codePoint !== 0x0d) ||
      (codePoint >= 0x7f && codePoint <= 0x9f)
    ) {
      controlCharacters++
    }
  }

  return controlCharacters / Math.max(characters, 1) > 0.01
}

function decodeWithoutSuspiciousCharacters(data: Buffer, encoding: string): string | null {
  try {
    const text = iconv.decode(data, encoding)
    return hasSuspiciousDecodedCharacters(text) ? null : text
  } catch {
    return null
  }
}

/** A saved page can still advertise its old encoding after an editor converted it to UTF-8. */
export function decodeDeclaredHtml(data: Buffer, extension = ''): string | null {
  const ext = extension.toLowerCase()
  if ((ext !== '.html' && ext !== '.htm') || isUtf8(data)) return null

  const sniffer = new Sniffer()
  sniffer.write(data)
  // Never apply the browser's default Windows-1252 guess to an undeclared local file.
  if (sniffer.resultType !== ResultType.META_TAG) return null
  return decodeWithoutSuspiciousCharacters(data, sniffer.encoding)
}

/**
 * Decode text bytes while preserving support for high-confidence legacy
 * encodings that UTF-8-oriented binary sniffers reject. Returns `null` when
 * the bytes are binary or their encoding is too ambiguous to decode safely.
 */
export function decodeTextBufferIfText(data: Buffer): string | null {
  return decodeTextBufferWithEncoding(data)?.text ?? null
}

/** Keep the accepted encoding for readers that decode more than the probe. */
export function decodeTextBufferWithEncoding(data: Buffer): { text: string; encoding: string } | null {
  const sample = data.length > MB ? data.subarray(0, MB) : data
  const isBinary = isBinaryFileSync(sample, sample.byteLength)

  if (!isBinary) {
    const utf8Text = decodeWithoutSuspiciousCharacters(data, 'UTF-8')
    if (utf8Text !== null) return { text: utf8Text, encoding: 'UTF-8' }
  }

  const match = chardet.analyse(sample)[0]
  if (
    !match ||
    match.confidence < MIN_LEGACY_ENCODING_CONFIDENCE ||
    !RELIABLE_LEGACY_ENCODINGS.has(match.name.toUpperCase())
  ) {
    return null
  }

  const text = decodeWithoutSuspiciousCharacters(data, match.name)
  return text === null ? null : { text, encoding: match.name }
}

export function decodeTextWithAutoEncoding(data: Buffer, logger: TextDecodingLogger): string {
  // A lone multibyte character can lose to a single-byte guess. Keep ISO-2022 escape streams
  // (all ASCII) and NUL-padded UTF-16 on the detection path.
  if (!isAscii(data) && !data.includes(0) && isUtf8(data)) return iconv.decode(data, 'UTF-8')

  const sample = data.length > MB ? data.subarray(0, MB) : data
  const detected = chardet.detect(sample) || 'UTF-8'

  for (const encoding of [detected, 'UTF-8']) {
    try {
      // chardet can identify ISO-2022-JP, but iconv-lite cannot decode its escape sequences.
      const content =
        encoding.toLowerCase() === 'iso-2022-jp'
          ? new TextDecoder(encoding, { fatal: true }).decode(data)
          : iconv.decode(data, encoding)
      if (!content.includes('�')) return content
      logger.warn(`Auto-detected ${encoding} but content has invalid characters; trying other encodings`)
    } catch (error) {
      logger.error(`Failed to decode buffer with encoding ${encoding}: ${error}`)
    }
  }

  logger.error('Failed to decode buffer with all candidate encodings; falling back to UTF-8')
  return iconv.decode(data, 'UTF-8')
}
