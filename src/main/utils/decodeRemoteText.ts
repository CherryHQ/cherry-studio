import { MIMEType } from 'node:util'

import { decodeBuffer, getEncoding } from 'encoding-sniffer'

const MAX_HTML_META_SNIFF_BYTES = 128 * 1024

function hasBom(body: Buffer): boolean {
  return (
    (body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) ||
    (body[0] === 0xfe && body[1] === 0xff) ||
    (body[0] === 0xff && body[1] === 0xfe)
  )
}

function resolveEncoding(label?: string): string | undefined {
  if (!label) return undefined
  try {
    return new TextDecoder(label).encoding
  } catch {
    return undefined
  }
}

function extractCharsetFromMetaContent(content: string): string | undefined {
  const match = /charset[\t\n\f\r ]*=[\t\n\f\r ]*/i.exec(content)
  if (!match) return undefined
  const value = content.slice(match.index + match[0].length)
  const quote = value[0]
  if (quote === '"' || quote === "'") {
    const end = value.indexOf(quote, 1)
    return end === -1 ? undefined : value.slice(1, end)
  }
  return value.split(/[\t\n\f\r ;]/, 1)[0]
}

const UTF16LE_XML_PREFIX = Buffer.from([0x3c, 0x00, 0x3f, 0x00, 0x78, 0x00])
const UTF16BE_XML_PREFIX = Buffer.from([0x00, 0x3c, 0x00, 0x3f, 0x00, 0x78])

function sniffUtf16XmlPrefix(body: Buffer): 'utf-16le' | 'utf-16be' | undefined {
  if (body.length < 6) return undefined
  const prefix = body.subarray(0, 6)
  if (prefix.equals(UTF16LE_XML_PREFIX)) return 'utf-16le'
  if (prefix.equals(UTF16BE_XML_PREFIX)) return 'utf-16be'
  return undefined
}

async function sniffHtmlMetaEncoding(body: Buffer): Promise<string | undefined> {
  // Preserve ASCII markup without guessing how to decode the rest of the response.
  const prefix = body.toString('latin1', 0, MAX_HTML_META_SNIFF_BYTES)
  if (!/<meta[\t\n\f\r /]/i.test(prefix)) return undefined

  // The byte sniffer also sees example tags inside script strings as declarations.
  const { load } = await import('cheerio')
  const $ = load(prefix)
  for (const element of $('html meta')) {
    if (element.namespace !== 'http://www.w3.org/1999/xhtml') continue
    const attrs = element.attribs
    let label: string | undefined = attrs.charset
    if (label === undefined && attrs['http-equiv']?.toLowerCase() === 'content-type' && attrs.content) {
      label = extractCharsetFromMetaContent(attrs.content)
    }
    const encoding = resolveEncoding(label)
    if (encoding === 'utf-16le' || encoding === 'utf-16be') return 'utf-8'
    if (encoding === 'x-user-defined') return 'windows-1252'
    if (encoding) return encoding
  }
  return undefined
}

function xmlDeclarationLength(body: Buffer): number {
  const prefix = body.subarray(0, 1024)
  if (prefix.subarray(0, 5).toString('latin1') !== '<?xml') return 0
  const gt = prefix.indexOf(0x3e) // '>'
  return gt >= 6 && prefix[gt - 1] === 0x3f ? gt + 1 : 0 // require '?>' before any '>'
}

/** Limit in-document encoding declarations to the formats that define them. */
function sniffLength(body: Buffer, mime?: MIMEType): number {
  if (!mime || mime.subtype === 'xml' || mime.subtype.endsWith('+xml')) {
    return xmlDeclarationLength(body) || 6 // BOM or a UTF-16 XML prefix
  }
  return 3 // BOM only: markup-looking text can be literal content
}

export async function decodeRemoteText(body: Buffer, contentType?: string): Promise<string> {
  let mime: MIMEType | undefined
  if (contentType) {
    try {
      mime = new MIMEType(contentType)
    } catch {
      // A malformed Content-Type provides no usable charset.
    }
  }
  if (mime?.subtype === 'json' || mime?.subtype.endsWith('+json')) return new TextDecoder().decode(body)
  const transportCharset = mime?.params.get('charset') ?? undefined
  if (mime?.essence === 'text/html' && !hasBom(body)) {
    const xmlLength = xmlDeclarationLength(body)
    const encoding =
      resolveEncoding(transportCharset) ??
      sniffUtf16XmlPrefix(body) ??
      (await sniffHtmlMetaEncoding(body)) ??
      (xmlLength ? getEncoding(body, { defaultEncoding: 'UTF-8', maxBytes: xmlLength }) : 'utf-8')
    return new TextDecoder(encoding).decode(body)
  }
  return decodeBuffer(body, {
    transportLayerEncodingLabel: transportCharset,
    defaultEncoding: 'UTF-8',
    maxBytes: sniffLength(body, mime)
  })
}
