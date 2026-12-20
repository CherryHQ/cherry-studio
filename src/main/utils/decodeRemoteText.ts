import { MIMEType } from 'node:util'

import { decodeBuffer } from 'encoding-sniffer'
import { ResultType, Sniffer } from 'encoding-sniffer/sniffer'
import iconv from 'iconv-lite'

const HTML_PRESCAN_BYTES = 1024

/** Limit in-document encoding declarations to the formats that define them. */
function sniffLength(body: Buffer, mime?: MIMEType): number {
  if (mime?.essence === 'text/html') return HTML_PRESCAN_BYTES
  if (!mime || mime.subtype === 'xml' || mime.subtype.endsWith('+xml')) {
    const prefix = body.subarray(0, 1024)
    if (prefix.subarray(0, 5).toString('latin1') === '<?xml') {
      const end = prefix.indexOf('?>')
      if (end !== -1) return end + 2
    }
    return 6 // BOM or a UTF-16 XML prefix
  }
  return 3 // BOM only: markup-looking text can be literal content
}

function hasLeadingXmlDeclaration(body: Buffer): boolean {
  return body.subarray(0, 5).toString('latin1') === '<?xml'
}

// HTML parses a leading `<?xml …?>` as a bogus comment, so it declares no encoding.
// Masking the `?` keeps the sniffer on that path without moving any byte offset.
function htmlPrescanBytes(body: Buffer): Buffer {
  const prefix = body.subarray(0, HTML_PRESCAN_BYTES)
  if (!hasLeadingXmlDeclaration(body)) return prefix
  const masked = Buffer.from(prefix)
  masked[1] = 0x21 // '!'
  return masked
}

function isUtf8(body: Buffer): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(body)
    return true
  } catch {
    return false
  }
}

export function decodeRemoteText(body: Buffer, contentType?: string): string {
  let mime: MIMEType | undefined
  if (contentType) {
    try {
      mime = new MIMEType(contentType)
    } catch {
      // A malformed Content-Type provides no usable charset.
    }
  }
  if (mime?.subtype === 'json' || mime?.subtype.endsWith('+json')) return new TextDecoder().decode(body)
  const options = {
    transportLayerEncodingLabel: mime?.params.get('charset') ?? undefined,
    defaultEncoding: 'UTF-8',
    maxBytes: sniffLength(body, mime)
  }
  if (mime?.essence === 'text/html') {
    // The sniffer reads a leading XML declaration, so HTML must be sniffed apart from what it decodes.
    const sniffer = new Sniffer(options)
    sniffer.write(htmlPrescanBytes(body))
    // Masking can leave the declaration as the only hint, so keep it when no HTML
    // declaration was found and the bytes cannot be the default UTF-8.
    if (sniffer.resultType === ResultType.DEFAULT && hasLeadingXmlDeclaration(body) && !isUtf8(body)) {
      return decodeBuffer(body, options)
    }
    return iconv.decode(body, sniffer.encoding)
  }
  return decodeBuffer(body, options)
}
