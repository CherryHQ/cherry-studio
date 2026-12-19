import sharp from 'sharp'

export function makeWhiteLetterPng() {
  // Draw an H without depending on installed fonts.
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="420" height="280"><path stroke="white" stroke-width="32" d="M140 60V220 M280 60V220 M140 140H280"/></svg>'
  return sharp(Buffer.from(svg)).png({ compressionLevel: 0 }).toBuffer()
}
