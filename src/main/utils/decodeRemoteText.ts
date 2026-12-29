import { MIMEType } from 'node:util'

import { decodeBuffer } from 'encoding-sniffer'

/** Limit in-document encoding declarations to the formats that define them. */
function sniffLength(body: Buffer, mime?: MIMEType): number {
  if (mime?.essence === 'text/html') return 1024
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

export function decodeRemoteText(body: Buffer, contentType?: string): string {
  return decodeRemoteDocument(body, contentType).text
}

export function decodeRemoteDocument(body: Buffer, contentType?: string): { text: string; inputKind: 'html' | 'text' } {
  let mime: MIMEType | undefined
  if (contentType) {
    try {
      mime = new MIMEType(contentType)
    } catch {
      // A malformed Content-Type provides no usable charset.
    }
  }
  if (mime?.subtype === 'json' || mime?.subtype.endsWith('+json')) {
    return { text: new TextDecoder().decode(body), inputKind: 'text' }
  }
  const text = decodeBuffer(body, {
    transportLayerEncodingLabel: mime?.params.get('charset') ?? undefined,
    defaultEncoding: 'UTF-8',
    maxBytes: sniffLength(body, mime)
  })
  // Preserve literal markup and whitespace in text documents. Unknown types still use the HTML fallback.
  const isText =
    (mime?.type === 'text' && mime.subtype !== 'html') ||
    mime?.essence === 'application/javascript' ||
    mime?.essence === 'application/yaml' ||
    mime?.essence === 'application/x-yaml' ||
    mime?.subtype.endsWith('+yaml') ||
    mime?.essence === 'application/xml' ||
    (mime?.subtype.endsWith('+xml') && mime.essence !== 'application/xhtml+xml')
  return { text, inputKind: isText ? 'text' : 'html' }
}
