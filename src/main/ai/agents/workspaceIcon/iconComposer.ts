import { posix } from 'node:path'

import type { OverlayOptions } from 'sharp'
import * as z from 'zod'

import { iconFormat, isIconPathSegment, WORKSPACE_ICON_EDGE as EDGE } from '@shared/utils/workspaceIcon'

import { parseIconDeclaration } from './declarations'
import { ICON_LIMITS, type IconReader } from './types'
import { type IconImage, MAX_THUMBNAIL_BYTES, workspaceIconDecoderService } from './WorkspaceIconDecoderService'

const CANVAS_POINTS = 1024
const MAX_LAYERS = 32
const RAW = { width: EDGE, height: EDGE, channels: 4 } as const
const coordinate = z.number().min(-4).max(4)
const point = z.object({ x: coordinate, y: coordinate })
const paint = z.object({
  solid: z.string().optional(),
  'automatic-gradient': z.string().optional(),
  'linear-gradient': z.array(z.string()).min(2).max(8).optional(),
  orientation: z.object({ start: point.optional(), stop: point.optional() }).optional()
})
const fill = z.union([paint, z.string()]).optional()
const groupFields = {
  hidden: z.boolean().optional(),
  'hidden-specializations': z.array(z.object({ appearance: z.string().optional(), value: z.boolean() })).optional()
}
const layer = z.object({
  ...groupFields,
  fill,
  'image-name': z.string().optional(),
  'image-name-specializations': z.array(z.object({ appearance: z.string().optional(), value: z.string() })).optional(),
  position: z
    .object({
      scale: z.number().positive().max(16).optional(),
      'translation-in-points': z.tuple([z.number(), z.number()]).optional()
    })
    .optional()
})
const manifest = z.object({
  fill,
  'fill-specializations': z.array(z.object({ appearance: z.string().optional(), value: fill })).optional(),
  groups: z.array(z.object({ ...groupFields, layers: z.array(layer).max(MAX_LAYERS) })).max(MAX_LAYERS)
})

type Layer = z.infer<typeof layer>
type Fill = z.infer<typeof fill>
type Source = { layer: Layer; image: IconImage }

function visible(item: Pick<Layer, 'hidden' | 'hidden-specializations'>) {
  return !(item.hidden ?? item['hidden-specializations']?.find((s) => !s.appearance)?.value)
}

/** Work entirely in pixels. No project strings are interpreted as markup or native colour names. */
function color(text: string): number[] | null {
  const match = /^(?:extended-)?(gray|srgb|display-p3):([0-9., +-]+)$/i.exec(text)
  if (!match) return null
  const values = match[2].split(',').map((part) => (part.trim() ? Number(part) : NaN))
  if (values.some((v) => !Number.isFinite(v))) return null
  if (match[1].toLowerCase() === 'gray' && values.length === 2) values.unshift(values[0], values[0])
  if (values.length !== 4) return null
  return values.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255))
}

// The default appearance is a static approximation. OS lighting and refraction are not applied.
function colorsFor(fill: Fill, width: number, height: number): Buffer | undefined {
  if (!fill || typeof fill === 'string') return
  const solid = fill.solid ?? fill['automatic-gradient']
  const colors = (solid ? [solid] : fill['linear-gradient'])?.map(color)
  if (!colors?.length || colors.some((c) => !c)) return
  const pixels = Buffer.alloc(width * height * 4)
  const start = fill.orientation?.start ?? { x: 0, y: 0 }
  const end = fill.orientation?.stop ?? { x: 0, y: 1 }
  const dx = end.x - start.x,
    dy = end.y - start.y
  const length = dx * dx + dy * dy || 1
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const projection = ((x / width - start.x) * dx + (y / height - start.y) * dy) / length
      const at = Math.min(1, Math.max(0, projection)) * (colors.length - 1)
      const first = Math.floor(at)
      const a = colors[first]!,
        b = colors[Math.ceil(at)]!
      for (let i = 0; i < 4; i++) pixels[4 * (y * width + x) + i] = Math.round(a[i] + (b[i] - a[i]) * (at - first))
    }
  }
  return pixels
}

async function compose(sources: Source[], background: Fill, signal: AbortSignal) {
  return workspaceIconDecoderService.runExclusive(async () => {
    signal.throwIfAborted()
    const sharp = (await import('sharp')).default
    const overlays: OverlayOptions[] = []
    // Composer stores the foreground first. Sharp overlays are painted from back to front.
    for (const { layer, image } of sources.toReversed()) {
      signal.throwIfAborted()
      const [tx, ty] = layer.position?.['translation-in-points'] ?? [0, 0]
      const longest = Math.max(image.width, image.height)
      const scale = ((layer.position?.scale ?? 1) * EDGE) / (longest < 256 ? longest : CANVAS_POINTS)
      const width = Math.max(1, Math.round(image.width * scale))
      const height = Math.max(1, Math.round(image.height * scale))
      if (width > EDGE * 4 || height > EDGE * 4) return null
      const left = Math.round((EDGE - width) / 2 + (tx * EDGE) / CANVAS_POINTS)
      const top = Math.round((EDGE - height) / 2 + (ty * EDGE) / CANVAS_POINTS)
      const w = Math.min(EDGE, left + width) - Math.max(0, left)
      const h = Math.min(EDGE, top + height) - Math.max(0, top)
      if (w <= 0 || h <= 0) continue
      const rgba = await sharp(image.thumbnail)
        .resize(width, height, { fit: 'fill' })
        .extract({ left: Math.max(0, -left), top: Math.max(0, -top), width: w, height: h })
        .ensureAlpha()
        .raw()
        .toBuffer()
      const tint = colorsFor(layer.fill, w, h)
      if (tint) for (let i = 3; i < tint.length; i += 4) tint[i] = Math.round((tint[i] * rgba[i]) / 255)
      overlays.push({
        input: tint ?? rgba,
        raw: { width: w, height: h, channels: 4 },
        left: Math.max(0, left),
        top: Math.max(0, top)
      })
    }
    if (!overlays.length) return null
    const base = colorsFor(background, EDGE, EDGE) ?? Buffer.alloc(EDGE * EDGE * 4)
    const thumbnail = await sharp(base, { raw: RAW }).composite(overlays).webp({ lossless: true }).toBuffer()
    signal.throwIfAborted()
    return thumbnail.length <= MAX_THUMBNAIL_BYTES ? thumbnail : null
  })
}

export interface ComposedImage extends IconImage {
  readonly assets: ReadonlyMap<string, string>
}

/** A bundle may reference only plain image names in its own Assets directory. */
export async function decodeIconComposer(
  reader: IconReader,
  path: string,
  bytes: Buffer,
  signal: AbortSignal
): Promise<ComposedImage | null> {
  const parsed = manifest.safeParse(parseIconDeclaration(path, bytes))
  if (!parsed.success) return null
  const layers = parsed.data.groups.filter(visible).flatMap((group) => group.layers.filter(visible))
  if (!layers.length || layers.length > MAX_LAYERS) return null
  const assets = new Map<string, string>()
  const images = new Map<string, IconImage>()
  const sources: Source[] = []
  for (const layer of layers) {
    const variants = layer['image-name-specializations']
    const name = layer['image-name'] ?? variants?.find((s) => !s.appearance)?.value
    if (!name || !isIconPathSegment(name) || !['jpeg', 'svg', 'png', 'webp'].includes(iconFormat(name) ?? ''))
      return null
    const file = posix.join(posix.dirname(path), 'Assets', name)
    let image = images.get(file)
    if (!image) {
      const source = await reader.read(file, ICON_LIMITS.imageBytes)
      if (!source) return null
      const decoded = await workspaceIconDecoderService.decodeIcon(file, source.bytes, signal)
      if (!decoded) return null
      assets.set(file, source.fingerprint)
      images.set(file, decoded)
      image = decoded
    }
    sources.push({ layer, image })
  }
  const background = parsed.data.fill ?? parsed.data['fill-specializations']?.find((s) => !s.appearance)?.value
  const thumbnail = await compose(sources, background, signal).catch(() => null)
  signal.throwIfAborted()
  return thumbnail ? { thumbnail, width: EDGE, height: EDGE, assets } : null
}
