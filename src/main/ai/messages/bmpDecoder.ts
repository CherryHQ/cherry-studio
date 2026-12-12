/**
 * Minimal BMP decoder for chat attachments.
 *
 * `sharp`'s bundled libvips has no BMP loader, and `bmp-js@0.1.0` assumes a
 * 40-byte `BITMAPINFOHEADER`: it reads the alpha mask and the colour-space
 * fields at fixed offsets, so a V4/V5 `BI_BITFIELDS` file — whose pixel data
 * starts at 122/138 instead of 70 — is decoded from the wrong bytes and loses
 * its channel order. Providers only accept RGBA, so this module parses the
 * header the file declares and maps pixels through the masks it declares.
 *
 * Anything it cannot decode faithfully returns `null`, which lets the caller
 * fall back to the existing "could not read this file" note instead of sending
 * a colour-shifted or wrongly opaque image that would fail silently.
 */

export interface DecodedBmp {
  width: number
  height: number
  /** Top-down RGBA, four bytes per pixel. */
  data: Buffer
}

const FILE_HEADER_BYTES = 14
const INFO_HEADER_BYTES = 40
const V4_HEADER_BYTES = 108
const V5_HEADER_BYTES = 124
/** Masks follow a 40-byte header; they are also the first fields of a V4/V5 header. */
const RED_MASK_OFFSET = FILE_HEADER_BYTES + 40
const ALPHA_MASK_OFFSET = FILE_HEADER_BYTES + 52
/** A header that can carry a fourth (alpha) mask word. */
const ALPHA_CAPABLE_HEADER_BYTES = 56
const BI_RGB = 0
const BI_BITFIELDS = 3

interface BmpMasks {
  red: number
  green: number
  blue: number
  /** Zero when the file declares no alpha channel. */
  alpha: number
}

/**
 * Decode a BMP into RGBA, or `null` when the layout cannot be decoded exactly.
 *
 * `maxPixels` is enforced from the header alone, before any pixel buffer is
 * allocated, so a forged dimension cannot exhaust the main process.
 */
export function decodeBmpToRgba(bytes: Buffer, maxPixels: number): DecodedBmp | null {
  if (bytes.length < FILE_HEADER_BYTES + INFO_HEADER_BYTES) return null
  // BITMAPFILEHEADER: 'BM', then the offset of the pixel array.
  if (bytes[0] !== 0x42 || bytes[1] !== 0x4d) return null
  const pixelOffset = bytes.readUInt32LE(10)
  const headerSize = bytes.readUInt32LE(14)
  if (headerSize < INFO_HEADER_BYTES || headerSize > bytes.length - FILE_HEADER_BYTES) return null
  if (headerSize !== INFO_HEADER_BYTES && headerSize !== V4_HEADER_BYTES && headerSize !== V5_HEADER_BYTES) return null
  const width = bytes.readInt32LE(18)
  const declaredHeight = bytes.readInt32LE(22)
  const bitCount = bytes.readUInt16LE(28)
  const compression = bytes.readUInt32LE(30)
  if (width <= 0 || declaredHeight === 0) return null
  if (bitCount !== 24 && bitCount !== 32) return null
  // RLE/JPEG/PNG payloads are not raw bitmaps, and 1/4-bit palettes are not
  // reachable from the formats this path exists for.
  if (compression !== BI_RGB && compression !== BI_BITFIELDS) return null

  const height = Math.abs(declaredHeight)
  if (width * height > maxPixels) return null

  const masks = compression === BI_BITFIELDS ? readMasks(bytes, headerSize, pixelOffset, bitCount) : null
  if (compression === BI_BITFIELDS && masks === null) return null

  const bytesPerPixel = bitCount / 8
  const rowBytes = Math.floor((bitCount * width + 31) / 32) * 4
  const bodyBytes = rowBytes * height
  // Honour the declared pixel offset, but never let it point back into the header.
  if (pixelOffset < FILE_HEADER_BYTES + headerSize) return null
  if (pixelOffset + bodyBytes > bytes.length) return null

  const data = Buffer.allocUnsafe(width * height * 4)
  const topDown = declaredHeight < 0
  for (let row = 0; row < height; row++) {
    const source = pixelOffset + (topDown ? row : height - 1 - row) * rowBytes
    let target = row * width * 4
    for (let column = 0; column < width; column++, target += 4) {
      const offset = source + column * bytesPerPixel
      if (masks) {
        const value =
          bitCount === 32
            ? bytes.readUInt32LE(offset)
            : bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16)
        data[target] = scaleChannel(value, masks.red)
        data[target + 1] = scaleChannel(value, masks.green)
        data[target + 2] = scaleChannel(value, masks.blue)
        // Only a declared alpha mask means transparency; without one the sample
        // is opaque, which keeps 24-bit and BI_RGB files from going see-through.
        data[target + 3] = masks.alpha === 0 ? 255 : scaleChannel(value, masks.alpha)
      } else {
        // BI_RGB: 24-bit is BGR, 32-bit is BGRA whose fourth byte the spec
        // leaves as reserved (conventionally zero, not transparent).
        data[target] = bytes[offset + 2]
        data[target + 1] = bytes[offset + 1]
        data[target + 2] = bytes[offset]
        data[target + 3] = 255
      }
    }
  }
  return { width, height, data }
}

function readMasks(bytes: Buffer, headerSize: number, pixelOffset: number, bitCount: number): BmpMasks | null {
  if (bytes.length < RED_MASK_OFFSET + 12) return null
  const red = bytes.readUInt32LE(RED_MASK_OFFSET)
  const green = bytes.readUInt32LE(RED_MASK_OFFSET + 4)
  const blue = bytes.readUInt32LE(RED_MASK_OFFSET + 8)
  if (red === 0 || green === 0 || blue === 0) return null
  if ((red & green) !== 0 || (red & blue) !== 0 || (green & blue) !== 0) return null
  const available = bitCount >= 32 ? 0xffffffff : 0xffffff
  if ((red | green | blue) > available) return null

  // A 40-byte header carries three masks; V4/V5 headers carry the alpha mask
  // inline, and a 40-byte header can also be followed by four mask words.
  const declaresAlpha = headerSize >= ALPHA_CAPABLE_HEADER_BYTES || pixelOffset >= RED_MASK_OFFSET + 16
  if (!declaresAlpha) return { red, green, blue, alpha: 0 }
  if (bytes.length < ALPHA_MASK_OFFSET + 4) return null
  const alpha = bytes.readUInt32LE(ALPHA_MASK_OFFSET)
  if (alpha !== 0 && (alpha & (red | green | blue)) !== 0) return null
  return { red, green, blue, alpha }
}

/** Map a masked sample channel to 0–255, honouring the mask's width and shift. */
function scaleChannel(value: number, mask: number): number {
  if (mask === 0) return 0
  let shift = 0
  while (shift < 32 && ((mask >>> shift) & 1) === 0) shift += 1
  let bits = 0
  while (shift + bits < 32 && ((mask >>> (shift + bits)) & 1) === 1) bits += 1
  if (bits === 0) return 0
  const sample = (value & mask) >>> shift
  if (bits === 8) return sample
  return Math.round((sample * 255) / (2 ** bits - 1))
}
