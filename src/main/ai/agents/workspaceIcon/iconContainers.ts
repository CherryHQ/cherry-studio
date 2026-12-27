import { WORKSPACE_ICON_EDGE } from '@shared/utils/workspaceIcon'

interface IconFrame {
  bytes: Buffer
  width: number
  height: number
  bitDepth: number
  kind: 'png' | 'dib'
}

const ICO_DIRECTORY_BYTES = 6
const ICO_ENTRY_BYTES = 16
const ICNS_HEADER_BYTES = 8
const DIB_HEADER_BYTES = 40
const MAX_FRAMES = 64
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex')
const ICNS_PNG_SIZES = new Map([
  ['icp4', 16],
  ['icp5', 32],
  ['icp6', 64],
  ['ic07', 128],
  ['ic08', 256],
  ['ic09', 512],
  ['ic10', 1024],
  ['ic11', 32],
  ['ic12', 64],
  ['ic13', 256],
  ['ic14', 512]
])

function pngFrame(bytes: Buffer, width: number, height: number, bitDepth: number): IconFrame | null {
  if (
    bytes.length < 45 ||
    !bytes.subarray(0, 8).equals(PNG_SIGNATURE) ||
    bytes.readUInt32BE(8) !== 13 ||
    bytes.toString('latin1', 12, 16) !== 'IHDR' ||
    bytes.readUInt32BE(16) !== width ||
    bytes.readUInt32BE(20) !== height
  ) {
    return null
  }

  // Keep animated PNGs and trailing data out of the native decoder.
  for (let offset = 33; offset + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(offset)
    const type = bytes.toString('latin1', offset + 4, offset + 8)
    offset += size + 12
    if (offset > bytes.length || type === 'acTL' || type === 'fcTL' || type === 'fdAT') return null
    if (type === 'IEND') {
      return size === 0 && offset === bytes.length ? { bytes, width, height, bitDepth, kind: 'png' } : null
    }
  }

  return null
}

function readIcoFrames(bytes: Buffer): IconFrame[] {
  if (bytes.length < ICO_DIRECTORY_BYTES || bytes.readUInt16LE(0) !== 0 || bytes.readUInt16LE(2) !== 1) return []
  const count = bytes.readUInt16LE(4)
  const directoryEnd = ICO_DIRECTORY_BYTES + count * ICO_ENTRY_BYTES
  if (count === 0 || count > MAX_FRAMES || directoryEnd > bytes.length) return []

  const entries = Array.from({ length: count }, (_, index) => {
    const offset = ICO_DIRECTORY_BYTES + index * ICO_ENTRY_BYTES
    const start = bytes.readUInt32LE(offset + 12)
    return {
      start,
      end: start + bytes.readUInt32LE(offset + 8),
      width: bytes[offset] || 256,
      height: bytes[offset + 1] || 256,
      planes: bytes.readUInt16LE(offset + 4),
      bitDepth: bytes.readUInt16LE(offset + 6),
      reserved: bytes[offset + 3]
    }
  }).sort((a, b) => a.start - b.start)

  const frames: IconFrame[] = []
  let lastEnd = directoryEnd
  for (const { start, end, width, height, planes, bitDepth, reserved } of entries) {
    if (reserved !== 0 || planes > 1 || start < lastEnd || end <= start || end > bytes.length) return []
    lastEnd = end
    const payload = bytes.subarray(start, end)
    const png = pngFrame(payload, width, height, bitDepth)
    if (png) {
      frames.push(png)
    } else if (payload.length >= DIB_HEADER_BYTES && payload.readUInt32LE(0) === DIB_HEADER_BYTES) {
      frames.push({ bytes: payload, width, height, bitDepth: payload.readUInt16LE(14), kind: 'dib' })
    }
  }

  return frames
}

function readIcnsFrames(bytes: Buffer): IconFrame[] {
  if (
    bytes.length < ICNS_HEADER_BYTES ||
    bytes.toString('latin1', 0, 4) !== 'icns' ||
    bytes.readUInt32BE(4) !== bytes.length
  ) {
    return []
  }

  const frames: IconFrame[] = []
  let count = 0
  for (let offset = ICNS_HEADER_BYTES; offset < bytes.length;) {
    if (++count > MAX_FRAMES || offset + ICNS_HEADER_BYTES > bytes.length) return []
    const type = bytes.toString('latin1', offset, offset + 4)
    const length = bytes.readUInt32BE(offset + 4)
    const end = offset + length
    if (length < ICNS_HEADER_BYTES || end > bytes.length) return []
    const size = ICNS_PNG_SIZES.get(type)
    if (size) {
      const frame = pngFrame(bytes.subarray(offset + ICNS_HEADER_BYTES, end), size, size, 32)
      if (frame) frames.push(frame)
    }
    offset = end
  }

  return frames
}

export function readIconFrames(format: 'ico' | 'icns', bytes: Buffer): IconFrame[] {
  const frames = format === 'ico' ? readIcoFrames(bytes) : readIcnsFrames(bytes)
  // Prefer the smallest frame that fills the thumbnail, then the largest smaller frame.
  return frames.sort((a, b) => {
    const aEdge = Math.max(a.width, a.height)
    const bEdge = Math.max(b.width, b.height)
    const aFills = aEdge >= WORKSPACE_ICON_EDGE
    const bFills = bEdge >= WORKSPACE_ICON_EDGE
    if (aFills !== bFills) return aFills ? -1 : 1
    return (aFills ? aEdge - bEdge : bEdge - aEdge) || b.bitDepth - a.bitDepth
  })
}

export function unpackIconDib({ bytes, width, height, bitDepth }: IconFrame): Buffer | null {
  if (
    bytes.readInt32LE(4) !== width ||
    bytes.readInt32LE(8) !== height * 2 ||
    bytes.readUInt16LE(12) !== 1 ||
    bytes.readUInt32LE(16) !== 0 ||
    ![1, 4, 8, 24, 32].includes(bitDepth)
  ) {
    return null
  }

  const declaredPalette = bytes.readUInt32LE(32)
  const paletteLimit = bitDepth <= 8 ? 2 ** bitDepth : 0
  const paletteSize = declaredPalette || paletteLimit
  if (paletteSize > paletteLimit) return null

  const pixelsStart = DIB_HEADER_BYTES + paletteSize * 4
  const pixelStride = Math.ceil((width * bitDepth) / 32) * 4
  const maskStride = Math.ceil(width / 32) * 4
  const pixelsEnd = pixelsStart + pixelStride * height
  const hasMask = bytes.length === pixelsEnd + maskStride * height
  if (!hasMask && (bitDepth !== 32 || bytes.length !== pixelsEnd)) return null

  // Some legacy 32-bit entries store all-zero alpha and rely on the AND mask.
  let hasAlpha = bitDepth === 32 && !hasMask
  if (bitDepth === 32 && hasMask) {
    for (let offset = pixelsStart + 3; offset < pixelsEnd && !hasAlpha; offset += 4) {
      hasAlpha = bytes[offset] !== 0
    }
  }

  const rgba = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) {
    const row = height - 1 - y
    const pixels = pixelsStart + row * pixelStride
    const mask = pixelsEnd + row * maskStride
    for (let x = 0; x < width; x++) {
      let bgr: number
      if (bitDepth <= 8) {
        const bit = x * bitDepth
        const index = (bytes[pixels + (bit >> 3)] >> (8 - bitDepth - (bit & 7))) & (paletteLimit - 1)
        if (index >= paletteSize) return null
        bgr = DIB_HEADER_BYTES + index * 4
      } else {
        bgr = pixels + x * (bitDepth / 8)
      }

      const output = (y * width + x) * 4
      rgba[output] = bytes[bgr + 2]
      rgba[output + 1] = bytes[bgr + 1]
      rgba[output + 2] = bytes[bgr]
      const masked = hasMask && (bytes[mask + (x >> 3)] & (0x80 >> (x & 7))) !== 0
      rgba[output + 3] = hasAlpha ? bytes[bgr + 3] : masked ? 0 : 255
    }
  }

  return rgba
}
