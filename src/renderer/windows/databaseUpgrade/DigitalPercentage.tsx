const glyphs = [
  '01110 10001 10011 10101 11001 10001 01110',
  '00100 01100 00100 00100 00100 00100 01110',
  '01110 10001 00001 00010 00100 01000 11111',
  '11110 00001 00001 01110 00001 00001 11110',
  '00010 00110 01010 10010 11111 00010 00010',
  '11111 10000 10000 11110 00001 00001 11110',
  '01110 10000 10000 11110 10001 10001 01110',
  '11111 00001 00010 00100 01000 01000 01000',
  '01110 10001 10001 01110 10001 10001 01110',
  '01110 10001 10001 01111 00001 00001 01110',
  '11001 11001 00010 00100 01000 10011 10011'
].map((rows) => rows.replaceAll(' ', ''))

const pixels = Array.from({ length: 35 }, (_, index) => index)

function PixelGlyph({ glyph }: { glyph: string }) {
  return (
    <span className="upgrade-digit">
      {pixels.map((pixel) => (
        <i key={pixel} data-lit={glyph[pixel] === '1'} />
      ))}
    </span>
  )
}

export function DigitalPercentage({ value }: { value: number }) {
  return (
    <span className="upgrade-readout" aria-hidden="true">
      {[100, 10, 1]
        .filter((place) => place === 1 || value >= place)
        .map((place) => (
          <PixelGlyph key={place} glyph={glyphs[Math.floor(value / place) % 10]} />
        ))}
      <PixelGlyph glyph={glyphs[10]} />
    </span>
  )
}
