import { XMLValidator } from 'fast-xml-parser'
import { Parser } from 'htmlparser2'

import { WORKSPACE_ICON_EDGE, WORKSPACE_ICON_MAX_PIXELS } from '@shared/utils/workspaceIcon'

import { ICON_LIMITS } from './types'

const SVG_NS = 'http://www.w3.org/2000/svg'
const MAX_DEPTH = 20
const MAX_ELEMENTS = 768
const MAX_NUMERIC_TOKENS = 24000
const MAX_CLIP_REFERENCES = 32
const MAX_CLIP_TOKENS = 8000
const MAX_GRADIENT_STOPS = 32
const MAX_COORDINATE = 1_000_000
const MAX_TRANSFORM_SCALE = 16_384
const MAX_SVG_EDGE = 4096

const NUMBER = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/
const LENGTH = new RegExp('^(' + NUMBER.source + ')(?:px|%)?$')
const LOCAL_REFERENCE = /^url\(\s*#([A-Za-z_][\w.-]{0,63})\s*\)$/
const IDENTIFIER = /^[A-Za-z_][\w.-]{0,63}$/
const COLOR = /^(?:#[\da-f]{3,8}|[a-z]+|(?:rgb|rgba|hsl|hsla)\([+\d.,%/\s-]+\))$/i
const TRANSFORM = /(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^()]*)\)/g
const TRANSFORM_ARITY: Record<string, readonly number[]> = {
  matrix: [6],
  translate: [1, 2],
  scale: [1, 2],
  rotate: [1, 3],
  skewX: [1],
  skewY: [1]
}
const NUMERIC_LIST = new RegExp(NUMBER.source, 'g')
const PATH_TOKENS = new RegExp(NUMBER.source + '|[AaCcHhLlMmQqSsTtVvZz]', 'g')
const OPACITY = new Set(['opacity', 'fill-opacity', 'stroke-opacity', 'stop-opacity', 'offset'])
const COLOR_ATTRIBUTES = new Set(['fill', 'stroke', 'color', 'stop-color'])
const PRESENTATION = new Set([
  ...OPACITY,
  ...COLOR_ATTRIBUTES,
  'clip-path',
  'display',
  'fill-rule',
  'clip-rule',
  'stroke-width',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-miterlimit',
  'transform'
])
const GEOMETRY: Record<string, readonly string[]> = {
  path: ['d'],
  rect: ['x', 'y', 'width', 'height', 'rx', 'ry'],
  circle: ['cx', 'cy', 'r'],
  ellipse: ['cx', 'cy', 'rx', 'ry'],
  line: ['x1', 'y1', 'x2', 'y2'],
  polyline: ['points'],
  polygon: ['points']
}
const TAG_ATTRIBUTES = new Map<string, readonly string[]>([
  ...Object.entries(GEOMETRY),
  ['svg', ['xmlns', 'width', 'height', 'viewBox', 'preserveAspectRatio', 'version']],
  ['g', []],
  ['defs', []],
  ['linearGradient', ['x1', 'y1', 'x2', 'y2', 'gradientUnits', 'gradientTransform', 'spreadMethod']],
  ['radialGradient', ['cx', 'cy', 'fx', 'fy', 'fr', 'r', 'gradientUnits', 'gradientTransform', 'spreadMethod']],
  ['clipPath', ['clipPathUnits', 'transform']],
  ['stop', ['offset', 'stop-color', 'stop-opacity']],
  ['title', []],
  ['desc', []]
])
const TEXT_TAGS = new Set(['title', 'desc'])
const RESOURCES = new Set(['clipPath', 'linearGradient', 'radialGradient'])

interface Element {
  name: string
  transformScale: number
  clipTokens: number
  stops: number
}

function invalid(): never {
  throw new Error('Unsupported workspace icon SVG')
}

function boundedNumber(value: string): number {
  const number = Number(value)
  if (!Number.isFinite(number) || Math.abs(number) > MAX_COORDINATE) invalid()
  return number
}

function checkedTokens(value: string, pattern: RegExp): string[] {
  const tokens = value.match(pattern) ?? []
  if (tokens.length === 0 || /\S/.test(value.replace(pattern, '').replace(/,/g, ''))) invalid()
  for (const token of tokens) {
    if (pattern !== PATH_TOKENS || token.length !== 1 || !/[a-z]/i.test(token)) boundedNumber(token)
  }
  return tokens
}

function validateTransform(value: string) {
  const operations = [...value.matchAll(TRANSFORM)]
  if (operations.length === 0 || operations.length > 8 || /[^\s,]/.test(value.replace(TRANSFORM, ''))) invalid()
  let scale = 1
  for (const [, name, argumentsText] of operations) {
    const args = checkedTokens(argumentsText, NUMERIC_LIST).map(Number)
    if (!TRANSFORM_ARITY[name].includes(args.length)) invalid()
    const [a, b, c, d] = args
    if (name === 'scale') {
      scale *= Math.max(1, Math.abs(a), Math.abs(b ?? a))
    } else if (name === 'matrix') {
      scale *= Math.max(1, Math.abs(a) + Math.abs(c), Math.abs(b) + Math.abs(d))
    } else if (name === 'skewX' || name === 'skewY') {
      scale *= 1 + Math.abs(Math.tan((a * Math.PI) / 180))
    }
  }
  return scale
}

function expandStyle(attributes: Record<string, string>): Record<string, string> {
  if (attributes.style === undefined) return attributes
  const { style, ...expanded } = attributes
  for (const declaration of style.split(';')) {
    if (!declaration.trim()) continue
    const [property, value, extra] = declaration.split(':')
    const name = property.trim()
    if (value === undefined || extra !== undefined || !PRESENTATION.has(name) || Object.hasOwn(expanded, name))
      invalid()
    expanded[name] = value
  }
  return expanded
}

function dimensions(attributes: Record<string, string>): [number, number] {
  let viewBox: number[] | undefined
  if (attributes.viewBox !== undefined) {
    viewBox = checkedTokens(attributes.viewBox, NUMERIC_LIST).map(Number)
    if (viewBox.length !== 4 || viewBox[2] < 0.001 || viewBox[3] < 0.001) invalid()
  }

  function edge(value: string | undefined, fallback: number | undefined): number {
    value = value?.trim()
    if (value === undefined || value === '100%') {
      if (fallback === undefined) invalid()
      return fallback
    }
    const match = LENGTH.exec(value)
    if (!match || value.endsWith('%')) invalid()
    return boundedNumber(match[1])
  }

  const width = edge(attributes.width, viewBox?.[2])
  const height = edge(attributes.height, viewBox?.[3])
  if (width <= 0 || height <= 0 || Math.max(width, height) > MAX_SVG_EDGE) invalid()
  if (Math.ceil(width) * Math.ceil(height) > WORKSPACE_ICON_MAX_PIXELS) invalid()
  return [width, height]
}

function escapeAttribute(value: string) {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
}

function validateAttribute(name: string, value: string): number {
  if (name === 'd' || name === 'points') {
    const tokens = checkedTokens(value, name === 'd' ? PATH_TOKENS : NUMERIC_LIST)
    if (name === 'd' ? !/^[mM]$/.test(tokens[0]) : tokens.length % 2 !== 0) invalid()
    return tokens.length
  } else if (COLOR_ATTRIBUTES.has(name)) {
    if (!COLOR.test(value)) invalid()
  } else if (OPACITY.has(name)) {
    const match = LENGTH.exec(value)
    if (!match || value.endsWith('px')) invalid()
    const opacity = boundedNumber(match[1])
    if (opacity < 0 || opacity > (value.endsWith('%') ? 100 : 1)) invalid()
  } else if (name === 'xmlns') {
    if (value !== SVG_NS) invalid()
  } else if (name === 'display') {
    if (value !== 'none') invalid()
  } else if (name === 'version') {
    if (value !== '1.0' && value !== '1.1' && value !== '2.0') invalid()
  } else if (name === 'preserveAspectRatio') {
    if (!/^(?:none|x(?:Min|Mid|Max)Y(?:Min|Mid|Max)(?:\s+(?:meet|slice))?)$/.test(value)) invalid()
  } else if (name === 'fill-rule' || name === 'clip-rule') {
    if (value !== 'nonzero' && value !== 'evenodd') invalid()
  } else if (name === 'stroke-linecap') {
    if (!['butt', 'round', 'square'].includes(value)) invalid()
  } else if (name === 'stroke-linejoin') {
    if (!['miter', 'round', 'bevel'].includes(value)) invalid()
  } else if (name === 'gradientUnits' || name === 'clipPathUnits') {
    if (value !== 'userSpaceOnUse' && value !== 'objectBoundingBox') invalid()
  } else if (name === 'spreadMethod') {
    if (value !== 'pad' && value !== 'reflect' && value !== 'repeat') invalid()
  } else if (name !== 'viewBox') {
    const match = LENGTH.exec(value)
    if (!match) invalid()
    boundedNumber(match[1])
  }
  return 0
}

function allowChild(parent: string | undefined, name: string): boolean {
  if (!parent) return name === 'svg'
  if (parent === 'svg' || parent === 'g') {
    return (
      name === 'g' || name === 'defs' || Object.hasOwn(GEOMETRY, name) || TEXT_TAGS.has(name) || RESOURCES.has(name)
    )
  }
  if (parent === 'defs') return RESOURCES.has(name)
  if (parent === 'clipPath') return Object.hasOwn(GEOMETRY, name)
  return (parent === 'linearGradient' || parent === 'radialGradient') && name === 'stop'
}

/** Rebuild a bounded, self-contained document before passing SVG to the native renderer. */
export function sanitizeWorkspaceSvg(bytes: Buffer): { bytes: Buffer; width: number; height: number } | null {
  if (bytes.length === 0 || bytes.length > ICON_LIMITS.svgBytes) return null
  try {
    const svg = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    if (/<!\s*(?:DOCTYPE|ENTITY)/i.test(svg) || XMLValidator.validate(svg) !== true) return null

    const output: string[] = []
    const stack: Element[] = []
    const ids = new Map<string, Element>()
    const references: { id: string; type: 'clip' | 'paint' }[] = []
    let declaration = false
    let elements = 0
    let tokens = 0
    let sourceWidth = 0
    let sourceHeight = 0
    const parser = new Parser(
      {
        onprocessinginstruction(name, value) {
          if (
            name !== '?xml' ||
            declaration ||
            elements > 0 ||
            !/^\?xml\s+version=(["'])1\.0\1(?:\s+encoding=(["'])utf-8\2)?(?:\s+standalone=(["'])(?:yes|no)\3)?\s*\?$/i.test(
              value
            )
          )
            invalid()
          declaration = true
        },
        oncdatastart: invalid,
        ontext(value) {
          if (!TEXT_TAGS.has(stack.at(-1)?.name ?? '') && value.trim()) invalid()
        },
        onopentag(name, attributes) {
          const parent = stack.at(-1)
          const allowed = TAG_ATTRIBUTES.get(name)
          if (
            !allowed ||
            !allowChild(parent?.name, name) ||
            (!parent && elements > 0) ||
            ++elements > MAX_ELEMENTS ||
            stack.length >= MAX_DEPTH
          )
            invalid()

          const element: Element = { name, transformScale: parent?.transformScale ?? 1, clipTokens: 0, stops: 0 }
          stack.push(element)
          if (name === 'stop' && parent && ++parent.stops > MAX_GRADIENT_STOPS) invalid()
          if (TEXT_TAGS.has(name)) {
            if (Object.keys(attributes).length > 0) invalid()
            return
          }

          const isGraphic = name === 'svg' || name === 'g' || Object.hasOwn(GEOMETRY, name)
          const inClip = parent?.name === 'clipPath'
          const attrs: string[] = []
          for (const [attr, rawValue] of Object.entries(expandStyle(attributes))) {
            const value = rawValue.trim()
            // UI metadata and unused namespaces have no effect on a self-contained thumbnail.
            if (attr === 'class' || attr === 'role' || attr.startsWith('aria-')) continue
            if (name === 'svg' && attr === 'xmlns:xlink' && value === 'http://www.w3.org/1999/xlink') continue
            if (name === 'svg' && attr === 'xmlns:svg' && value === SVG_NS) continue
            if (isGraphic && attr === 'display' && value === 'inline') continue
            if (attr === 'id') {
              if (!IDENTIFIER.test(value) || ids.has(value)) invalid()
              ids.set(value, element)
            } else {
              if (!allowed.includes(attr) && (!isGraphic || !PRESENTATION.has(attr))) invalid()
              const url = LOCAL_REFERENCE.exec(value)
              if (attr === 'transform' || attr === 'gradientTransform') {
                element.transformScale *= validateTransform(value)
                if (element.transformScale > MAX_TRANSFORM_SCALE) invalid()
              } else if (attr === 'clip-path' || (url && (attr === 'fill' || attr === 'stroke'))) {
                if (!url || inClip) invalid()
                references.push({ id: url[1], type: attr === 'clip-path' ? 'clip' : 'paint' })
              } else {
                const cost = validateAttribute(attr, value)
                tokens += cost
                if (inClip) parent.clipTokens += cost
                if (tokens > MAX_NUMERIC_TOKENS) invalid()
              }
            }

            // Root dimensions are emitted only after validating both dimensions.
            if (name === 'svg' && ['xmlns', 'width', 'height'].includes(attr)) continue
            attrs.push(' ' + attr + '="' + escapeAttribute(value) + '"')
          }

          if (name === 'svg') {
            const [width, height] = dimensions(attributes)
            sourceWidth = Math.max(1, Math.round(width))
            sourceHeight = Math.max(1, Math.round(height))
            // Bound the raster surface even when the source declares a large intrinsic size.
            const scale = Math.min(1, WORKSPACE_ICON_EDGE / Math.max(width, height))
            const renderWidth = Math.max(1, width * scale)
            const renderHeight = Math.max(1, height * scale)
            attrs.push(' xmlns="' + SVG_NS + '" width="' + renderWidth + '" height="' + renderHeight + '"')
            if (attributes.viewBox === undefined) attrs.push(' viewBox="0 0 ' + width + ' ' + height + '"')
          }
          if (inClip) parent.clipTokens += 1
          output.push('<' + name + attrs.join('') + '>')
        },
        onclosetag(name) {
          if (stack.pop()?.name !== name) invalid()
          if (!TEXT_TAGS.has(name)) output.push('</' + name + '>')
        }
      },
      { xmlMode: true }
    )
    parser.end(svg)
    if (elements === 0 || stack.length !== 0) return null

    let clipReferences = 0
    let clipTokens = 0
    for (const { id, type } of references) {
      const target = ids.get(id)
      if (!target) return null
      if (type === 'clip') {
        if (target.name !== 'clipPath' || ++clipReferences > MAX_CLIP_REFERENCES) return null
        clipTokens += target.clipTokens
        if (clipTokens > MAX_CLIP_TOKENS) return null
      } else if (target.name !== 'linearGradient' && target.name !== 'radialGradient') {
        return null
      }
    }
    return { bytes: Buffer.from(output.join('')), width: sourceWidth, height: sourceHeight }
  } catch {
    return null
  }
}
