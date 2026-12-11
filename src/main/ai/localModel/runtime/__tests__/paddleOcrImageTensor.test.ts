import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { type Canvas, createCanvas } from '@napi-rs/canvas'
import { expect, it } from 'vitest'

const requireFromHere = createRequire(import.meta.url)
const tensorModule = pathToFileURL(
  path.join(path.dirname(requireFromHere.resolve('ppu-paddle-ocr')), 'core/recognition/image-tensor.js')
)

type Size = { width: number; height: number }
type WidthPadding = { minWidth: number; widthScale: number }

function canvasProcessor(source: Canvas) {
  return {
    resize({ width, height }: Size) {
      const canvas = createCanvas(width, height)
      canvas.getContext('2d').drawImage(source, 0, 0, width, height)
      return { toCanvas: () => canvas }
    }
  }
}

const {
  preprocessImage
}: {
  preprocessImage: (
    source: Canvas,
    targetHeight: number,
    imageProcessor: undefined,
    createProcessor: typeof canvasProcessor,
    widthPadding?: WidthPadding
  ) => Promise<{ imageTensor: Float32Array; tensorWidth: number; tensorHeight: number }>
} = await import(tensorModule.href)

it.each([
  { width: 965, height: 47, resizedWidth: 986, paddedWidth: 1478 },
  { width: 100, height: 48, resizedWidth: 100, paddedWidth: 640 }
])('right-pads a $width×$height recognition crop with normalized zeros', async (size) => {
  const source = createCanvas(size.width, size.height)
  const context = source.getContext('2d')
  context.fillStyle = '#000000'
  context.fillRect(0, 0, size.width, size.height)
  context.fillStyle = '#ff4200'
  context.fillRect(0, 0, size.width / 2, size.height / 2)
  const height = 48

  const { imageTensor, tensorWidth, tensorHeight } = await preprocessImage(source, height, undefined, canvasProcessor, {
    minWidth: 640,
    widthScale: 1.5
  })
  const unpadded = await preprocessImage(source, height, undefined, canvasProcessor)
  const { resizedWidth, paddedWidth } = size
  const rgba = canvasProcessor(source)
    .resize({ width: resizedWidth, height })
    .toCanvas()
    .getContext('2d')
    .getImageData(0, 0, resizedWidth, height).data
  const expected = Float32Array.from({ length: resizedWidth * height }, (_, index) => rgba[index * 4] * (1 / 127.5) - 1)
  const channels = [0, 1, 2]
  const expectedUnpadded = new Float32Array(3 * expected.length)
  for (const channel of channels) expectedUnpadded.set(expected, channel * expected.length)

  expect(tensorWidth).toBe(paddedWidth)
  expect(tensorHeight).toBe(height)
  expect(imageTensor.length).toBe(3 * height * paddedWidth)
  expect(unpadded.tensorWidth).toBe(resizedWidth)
  expect(Buffer.from(unpadded.imageTensor.buffer)).toEqual(Buffer.from(expectedUnpadded.buffer))

  const expectedPadded = new Float32Array(imageTensor.length)
  for (const channel of channels) {
    for (let y = 0; y < height; y++) {
      expectedPadded.set(
        expected.subarray(y * resizedWidth, (y + 1) * resizedWidth),
        (channel * height + y) * paddedWidth
      )
    }
  }
  expect(Buffer.from(imageTensor.buffer)).toEqual(Buffer.from(expectedPadded.buffer))
})
