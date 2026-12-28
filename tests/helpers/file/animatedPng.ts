import { crc32 } from 'node:zlib'

function pngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(4 + 4 + data.length + 4)
  chunk.writeUInt32BE(data.length, 0)
  chunk.write(type, 4, 'ascii')
  data.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length)
  return chunk
}

function fctlChunk(sequenceNumber: number, width: number, height: number): Buffer {
  const data = Buffer.alloc(26)
  data.writeUInt32BE(sequenceNumber, 0)
  data.writeUInt32BE(width, 4)
  data.writeUInt32BE(height, 8)
  data.writeUInt16BE(sequenceNumber === 0 ? 66 : 1, 20)
  data.writeUInt16BE(sequenceNumber === 0 ? 1 : 3, 22)
  return pngChunk('fcTL', data)
}

/** Build a valid APNG by repeating the source PNG's compressed image data, with a mutable declared count. */
export function makeRepeatedFrameApng(png: Buffer, frameCount: number, declaredFrameCount = frameCount): Buffer {
  const width = png.readUInt32BE(16)
  const height = png.readUInt32BE(20)
  let offset = 8
  let firstIdat = -1
  let iend = -1
  const idatPayloads: Buffer[] = []
  while (offset < png.length) {
    const length = png.readUInt32BE(offset)
    const type = png.toString('ascii', offset + 4, offset + 8)
    if (type === 'IDAT') {
      if (firstIdat < 0) firstIdat = offset
      idatPayloads.push(png.subarray(offset + 8, offset + 8 + length))
    }
    if (type === 'IEND') {
      iend = offset
      break
    }
    offset += length + 12
  }
  if (firstIdat < 0 || iend < 0) throw new Error('fixture PNG is missing image data')

  const actlData = Buffer.alloc(8)
  actlData.writeUInt32BE(declaredFrameCount, 0)
  const imageData = Buffer.concat(idatPayloads)
  const parts = [
    png.subarray(0, firstIdat),
    pngChunk('acTL', actlData),
    fctlChunk(0, width, height),
    png.subarray(firstIdat, iend)
  ]
  let sequenceNumber = 1
  for (let frame = 1; frame < frameCount; frame++) {
    parts.push(fctlChunk(sequenceNumber++, width, height))
    const frameData = Buffer.alloc(4 + imageData.length)
    frameData.writeUInt32BE(sequenceNumber++, 0)
    imageData.copy(frameData, 4)
    parts.push(pngChunk('fdAT', frameData))
  }
  parts.push(png.subarray(iend))
  return Buffer.concat(parts)
}
