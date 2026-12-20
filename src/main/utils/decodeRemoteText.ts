import { MIMEType } from 'node:util'

import { getEncoding } from 'encoding-sniffer'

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
  let mime: MIMEType | undefined
  if (contentType) {
    try {
      mime = new MIMEType(contentType)
    } catch {
      // A malformed Content-Type provides no usable charset.
    }
  }
  if (mime?.subtype === 'json' || mime?.subtype.endsWith('+json')) return new TextDecoder().decode(body)
  const encoding = getEncoding(body, {
    transportLayerEncodingLabel: mime?.params.get('charset') ?? undefined,
    defaultEncoding: 'UTF-8',
    maxBytes: sniffLength(body, mime)
  })
  try {
    return new TextDecoder(encoding).decode(body)
  } catch {
    // Fall back to UTF-8 if a sniffed label is not supported by the runtime decoder.
    return new TextDecoder().decode(body)
  }
}
