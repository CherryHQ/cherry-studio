const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

export function encodeBase64(bytes: Uint8Array): string {
  let output = ''
  for (let index = 0; index < bytes.length; index += 3) {
    const b0 = bytes[index] ?? 0
    const b1 = bytes[index + 1] ?? 0
    const b2 = bytes[index + 2] ?? 0
    const hasB1 = index + 1 < bytes.length
    const hasB2 = index + 2 < bytes.length

    output += BASE64_CHARS[b0 >> 2] ?? ''
    output += BASE64_CHARS[((b0 & 0x03) << 4) | (b1 >> 4)] ?? ''
    output += hasB1 ? (BASE64_CHARS[((b1 & 0x0f) << 2) | (b2 >> 6)] ?? '') : '='
    output += hasB2 ? (BASE64_CHARS[b2 & 0x3f] ?? '') : '='
  }
  return output
}

export function decodeBase64(base64: string): Uint8Array {
  const clean = base64.replace(/[\r\n\s]/g, '')
  if (clean.length === 0) return new Uint8Array(0)
  if (clean.length % 4 !== 0) {
    throw new Error('Invalid base64 string length')
  }

  let padding = 0
  if (clean.endsWith('==')) padding = 2
  else if (clean.endsWith('=')) padding = 1

  const byteLength = (clean.length / 4) * 3 - padding
  const bytes = new Uint8Array(byteLength)
  let outIndex = 0

  for (let index = 0; index < clean.length; index += 4) {
    const c0 = BASE64_CHARS.indexOf(clean[index] ?? '')
    const c1 = BASE64_CHARS.indexOf(clean[index + 1] ?? '')
    const ch2 = clean[index + 2] ?? '='
    const ch3 = clean[index + 3] ?? '='
    const c2 = ch2 === '=' ? 0 : BASE64_CHARS.indexOf(ch2)
    const c3 = ch3 === '=' ? 0 : BASE64_CHARS.indexOf(ch3)

    if (c0 < 0 || c1 < 0 || (ch2 !== '=' && c2 < 0) || (ch3 !== '=' && c3 < 0)) {
      throw new Error('Invalid base64 character')
    }

    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3
    if (outIndex < byteLength) bytes[outIndex++] = (triple >> 16) & 0xff
    if (ch2 !== '=' && outIndex < byteLength) bytes[outIndex++] = (triple >> 8) & 0xff
    if (ch3 !== '=' && outIndex < byteLength) bytes[outIndex++] = triple & 0xff
  }

  return bytes
}

export function decodeHex(hex: string): Uint8Array {
  const clean = hex.trim()
  if (clean.length % 2 !== 0) {
    throw new Error('Invalid hex audio payload')
  }
  const bytes = new Uint8Array(clean.length / 2)
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = Number.parseInt(clean.slice(index * 2, index * 2 + 2), 16)
    if (Number.isNaN(byte)) {
      throw new Error('Invalid hex character in audio payload')
    }
    bytes[index] = byte
  }
  return bytes
}
