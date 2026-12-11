/**
 * Markdown sanitize schema + SVG element/attribute allow-lists.
 *
 * Moved verbatim from src/renderer/src/components/chat/messages/markdown/Markdown.tsx
 * (lines 39-225). Extended `defaultSchema` allows the SVG subset Streamdown's
 * Mermaid plugin (and inline SVG content) emits, plus `<sup data-citation>`
 * for the citation pipeline.
 */

export const SVG_ELEMENT_REGEX = /<svg[\s>]/i
export const DISALLOWED_ELEMENTS = ['iframe', 'script']

const SAFE_COLOR_VALUE = String.raw`(?:#[\da-f]{3,8}|(?:rgb|hsl)a?\([\d.%+,\s-]+\)|[a-z]+)`
const SAFE_INLINE_COLOR_STYLE = new RegExp(
  String.raw`^\s*(?:(?:color|background-color)\s*:\s*${SAFE_COLOR_VALUE}\s*;?\s*){1,2}$`,
  'i'
)
// Restrict inline SVG resource attributes to intra-document #id references and URL-free CSS syntax.
const SAFE_SVG_FRAGMENT_REF = /^#[^\s'"()]+$/
const SAFE_SVG_URL_REF_SOURCE = String.raw`url\(\s*(?:#[^\s'")(]+|'#[^\s'")(]+'|"#[^\s'")(]+")\s*\)`
const SAFE_SVG_RESOURCE_REF = new RegExp(String.raw`^\s*(?:none|${SAFE_SVG_URL_REF_SOURCE})\s*$`, 'i')
const SAFE_CSS_CALC_ATOM = String.raw`(?:[\d.%+,\sa-z*-]|\/(?!\*))`
const SAFE_CSS_CALC_INNER = String.raw`(?<![a-z0-9_-])(?:calc|min|max|clamp)?\(${SAFE_CSS_CALC_ATOM}+\)`
const SAFE_CSS_CALC_ARGS = String.raw`(?:${SAFE_CSS_CALC_ATOM}*${SAFE_CSS_CALC_INNER})*${SAFE_CSS_CALC_ATOM}*`
const SAFE_CSS_MATH_FUNC = String.raw`(?<![a-z0-9_-])(?:calc|min|max|clamp)\((?!\s*\))${SAFE_CSS_CALC_ARGS}\)`
const SAFE_CSS_FUNC_ARGS = String.raw`(?:[\d.%+,/\sa-z-]*${SAFE_CSS_MATH_FUNC})*[\d.%+,/\sa-z-]*`
const SAFE_SVG_HEX_COLOR = String.raw`#[\da-f]{3,8}(?![a-z0-9_-])`
const SAFE_SVG_COLOR_FUNC = String.raw`(?<![a-z0-9_-])(?:rgba?|hsla?|hwb|oklab|oklch|lab|lch|color)\((?!\s*\))${SAFE_CSS_FUNC_ARGS}\)`
const SAFE_SVG_COLOR_ARG_TOKEN = String.raw`(?:${SAFE_CSS_MATH_FUNC}|${SAFE_SVG_COLOR_FUNC}|${SAFE_SVG_HEX_COLOR})`
const SAFE_SVG_MIXED_COLOR_INNER = String.raw`(?<![a-z0-9_-])(?:color-mix|light-dark)\((?!\s*\))(?:[\d.%+,/\sa-z-]*${SAFE_SVG_COLOR_ARG_TOKEN})*[\d.%+,/\sa-z-]*\)`
const SAFE_SVG_MIXED_COLOR_ARG = String.raw`(?:${SAFE_SVG_MIXED_COLOR_INNER}|${SAFE_SVG_COLOR_ARG_TOKEN})`
const SAFE_SVG_MIXED_COLOR_FUNC = String.raw`(?<![a-z0-9_-])(?:color-mix|light-dark)\((?!\s*\))(?:[\d.%+,/\sa-z-]*${SAFE_SVG_MIXED_COLOR_ARG})*[\d.%+,/\sa-z-]*\)`
const SAFE_SVG_COLOR_VALUE = String.raw`(?:${SAFE_SVG_HEX_COLOR}|${SAFE_SVG_MIXED_COLOR_FUNC}|${SAFE_SVG_COLOR_FUNC}|[a-z-]+)`
const SAFE_SVG_PAINT_VALUE = new RegExp(
  String.raw`^\s*(?:${SAFE_SVG_COLOR_VALUE}|${SAFE_SVG_URL_REF_SOURCE}(?:\s+${SAFE_SVG_COLOR_VALUE})?)\s*$`,
  'i'
)
const SAFE_SVG_GEOMETRY_BOX = String.raw`(?:margin|border|padding|content|fill|stroke|view)-box`
const SAFE_SVG_PATH_DATA = String.raw`[mzlhvcsqtae\d.+,\s-]+`
const SAFE_SVG_BASIC_SHAPE = String.raw`(?:(?:inset|circle|ellipse|polygon|rect|xywh)\((?!\s*\))${SAFE_CSS_FUNC_ARGS}\)|path\(\s*(?:(?:nonzero|evenodd)\s*,\s*)?(?:'${SAFE_SVG_PATH_DATA}'|"${SAFE_SVG_PATH_DATA}")\s*\))`
const SAFE_SVG_CLIP_PATH_VALUE = new RegExp(
  String.raw`^\s*(?:none|${SAFE_SVG_URL_REF_SOURCE}|${SAFE_SVG_GEOMETRY_BOX}(?:\s+${SAFE_SVG_BASIC_SHAPE})?|${SAFE_SVG_BASIC_SHAPE}(?:\s+${SAFE_SVG_GEOMETRY_BOX})?)\s*$`,
  'i'
)
const SAFE_SVG_SIMPLE_FILTER_FUNC = String.raw`(?:blur|brightness|contrast|grayscale|hue-rotate|invert|opacity|saturate|sepia)\(${SAFE_CSS_FUNC_ARGS}\)`
const SAFE_SVG_DROP_SHADOW_FUNC = String.raw`drop-shadow\((?!\s*\))(?:[\d.%+,/\sa-z-]*${SAFE_SVG_COLOR_ARG_TOKEN})*[\d.%+,/\sa-z-]*\)`
const SAFE_SVG_FILTER_ITEM = String.raw`(?:${SAFE_SVG_URL_REF_SOURCE}|${SAFE_SVG_SIMPLE_FILTER_FUNC}|${SAFE_SVG_DROP_SHADOW_FUNC})`
const SAFE_SVG_FILTER_VALUE = new RegExp(
  String.raw`^\s*(?:none|${SAFE_SVG_FILTER_ITEM}(?:\s*${SAFE_SVG_FILTER_ITEM})*)\s*$`,
  'i'
)

// Validate the whole <source srcset> attribute with an anchored http(s) rule; drop the attribute if any candidate fails.
const SAFE_SRCSET_WS = String.raw`[ \t\n\f\r]`
const SAFE_SRCSET_URL_CHAR = String.raw`[^\s,\\\p{Cc}]`
const SAFE_SRCSET_HOST = String.raw`(?:[^\s,/\\?#:@[\]<>^|%\p{Cc}]+|\[[0-9A-Fa-f:.]+\])`
const SAFE_SRCSET_PORT = String.raw`(?::(?:6553[0-5]|655[0-2]\d|65[0-4]\d{2}|6[0-4]\d{3}|[1-5]\d{4}|[1-9]\d{0,3}|0))`
const SAFE_SRCSET_URL = String.raw`[Hh][Tt][Tt][Pp][Ss]?://${SAFE_SRCSET_HOST}${SAFE_SRCSET_PORT}?(?:[/?#]${SAFE_SRCSET_URL_CHAR}*(?:,+(?![A-Za-z][A-Za-z0-9+.-]*:)${SAFE_SRCSET_URL_CHAR}+)*)?`
const SAFE_SRCSET_DESCRIPTOR = String.raw`(?:0*[1-9]\d*w|(?:0*[1-9]\d*(?:\.\d+)?|0*\.0*[1-9]\d*)(?:[Ee][+-]?\d+)?x)`
const SAFE_SRCSET_SEP = String.raw`(?:,${SAFE_SRCSET_WS}+|${SAFE_SRCSET_WS}+(?:,${SAFE_SRCSET_WS}*|${SAFE_SRCSET_DESCRIPTOR}${SAFE_SRCSET_WS}*,${SAFE_SRCSET_WS}*))`
const SAFE_WEB_SRCSET_VALUE = new RegExp(
  String.raw`^${SAFE_SRCSET_WS}*${SAFE_SRCSET_URL}(?:${SAFE_SRCSET_SEP}${SAFE_SRCSET_URL})*(?:${SAFE_SRCSET_WS}+${SAFE_SRCSET_DESCRIPTOR})?${SAFE_SRCSET_WS}*$`,
  'u'
)

const SVG_RESOURCE_ATTRIBUTE_RULES: Readonly<Record<string, RegExp>> = {
  clipPath: SAFE_SVG_CLIP_PATH_VALUE,
  'clip-path': SAFE_SVG_CLIP_PATH_VALUE,
  fill: SAFE_SVG_PAINT_VALUE,
  filter: SAFE_SVG_FILTER_VALUE,
  href: SAFE_SVG_FRAGMENT_REF,
  markerEnd: SAFE_SVG_RESOURCE_REF,
  'marker-end': SAFE_SVG_RESOURCE_REF,
  markerMid: SAFE_SVG_RESOURCE_REF,
  'marker-mid': SAFE_SVG_RESOURCE_REF,
  markerStart: SAFE_SVG_RESOURCE_REF,
  'marker-start': SAFE_SVG_RESOURCE_REF,
  mask: SAFE_SVG_RESOURCE_REF,
  stroke: SAFE_SVG_PAINT_VALUE,
  xlinkHref: SAFE_SVG_FRAGMENT_REF,
  xLinkHref: SAFE_SVG_FRAGMENT_REF,
  'xlink:href': SAFE_SVG_FRAGMENT_REF
}

export const SVG_ELEMENTS = [
  'svg',
  'defs',
  'desc',
  'title',
  'symbol',
  'use',
  'g',
  'circle',
  'clipPath',
  'ellipse',
  'filter',
  'feBlend',
  'feColorMatrix',
  'feComposite',
  'feDropShadow',
  'feFlood',
  'feGaussianBlur',
  'feMerge',
  'feMergeNode',
  'feMorphology',
  'feOffset',
  'feTile',
  'feTurbulence',
  'line',
  'linearGradient',
  'marker',
  'mask',
  'path',
  'pattern',
  'polygon',
  'polyline',
  'radialGradient',
  'rect',
  'stop',
  'text',
  'textPath',
  'tspan'
]

export const SVG_ATTRIBUTES = [
  'aria-label',
  'ariaHidden',
  'baseFrequency',
  'className',
  'clipPath',
  'clip-path',
  'clipRule',
  'clip-rule',
  'colorInterpolationFilters',
  'color-interpolation-filters',
  'cx',
  'cy',
  'd',
  'data-needs-measurement',
  'dominantBaseline',
  'dominant-baseline',
  'dx',
  'dy',
  'fill',
  'fillOpacity',
  'fill-opacity',
  'fillRule',
  'fill-rule',
  'filter',
  'floodColor',
  'flood-color',
  'floodOpacity',
  'flood-opacity',
  'fontFamily',
  'font-family',
  'fontSize',
  'font-size',
  'fontStyle',
  'font-style',
  'fontWeight',
  'font-weight',
  'gradientTransform',
  'gradientUnits',
  'height',
  'href',
  'id',
  'in',
  'in2',
  'k1',
  'k2',
  'k3',
  'k4',
  'lengthAdjust',
  'markerEnd',
  'marker-end',
  'markerHeight',
  'markerMid',
  'marker-mid',
  'markerStart',
  'marker-start',
  'markerWidth',
  'mask',
  'mode',
  'numOctaves',
  'offset',
  'opacity',
  'operator',
  'orient',
  'pathLength',
  'patternContentUnits',
  'patternTransform',
  'patternUnits',
  'points',
  'preserveAspectRatio',
  'r',
  'refX',
  'refY',
  'result',
  'role',
  'rotate',
  'rx',
  'ry',
  'scale',
  'seed',
  'spreadMethod',
  'stdDeviation',
  'stitchTiles',
  'stopColor',
  'stop-color',
  'stopOpacity',
  'stop-opacity',
  'stroke',
  'strokeDasharray',
  'stroke-dasharray',
  'strokeDashoffset',
  'stroke-dashoffset',
  'strokeLinecap',
  'stroke-linecap',
  'strokeLinejoin',
  'stroke-linejoin',
  'strokeMiterlimit',
  'stroke-miterlimit',
  'strokeOpacity',
  'stroke-opacity',
  'strokeWidth',
  'stroke-width',
  'surfaceScale',
  'targetX',
  'targetY',
  'textAnchor',
  'text-anchor',
  'textLength',
  'transform',
  'type',
  'values',
  'viewBox',
  'width',
  'x',
  'y',
  'x1',
  'x2',
  'xlinkHref',
  'xLinkHref',
  'xlink:href',
  'xmlns',
  'xmlnsXlink',
  'xmlns:xlink',
  'y1',
  'y2'
]

type SanitizeAttribute = string | [string, ...unknown[]]

export interface MarkdownSanitizeSchema {
  tagNames?: string[]
  attributes?: Record<string, SanitizeAttribute[] | undefined>
  protocols?: Record<string, string[] | null | undefined>
  strip?: string[]
  clobberPrefix?: string
  [key: string]: unknown
}

function mergeUnique<T>(...groups: readonly (readonly T[] | null | undefined)[]): T[] {
  return Array.from(new Set(groups.flatMap((group) => group ?? [])))
}

function sanitizeAttributeName(attribute: SanitizeAttribute): string {
  return Array.isArray(attribute) ? attribute[0] : attribute
}

export function createMarkdownSanitizeSchema(
  schema: MarkdownSanitizeSchema,
  additionalLinkProtocols?: readonly string[]
): MarkdownSanitizeSchema {
  const restrictedSvgAttributes: SanitizeAttribute[] = SVG_ATTRIBUTES.map((attribute) => {
    const rule = SVG_RESOURCE_ATTRIBUTE_RULES[attribute]
    return rule ? [attribute, rule] : attribute
  })
  const svgAttributes = Object.fromEntries(
    SVG_ELEMENTS.map((tagName) => [
      tagName,
      mergeUnique(
        schema.attributes?.[tagName]?.filter(
          (attribute) => !(sanitizeAttributeName(attribute) in SVG_RESOURCE_ATTRIBUTE_RULES)
        ),
        restrictedSvgAttributes
      )
    ])
  )
  const safeLinkProtocols = mergeUnique(schema.protocols?.href, ['http', 'https'], additionalLinkProtocols)

  return {
    ...schema,
    tagNames: mergeUnique(schema.tagNames, ['mark', 'progress', 'small', 'span', 'u'], SVG_ELEMENTS),
    strip: mergeUnique(schema.strip, ['style']),
    attributes: {
      ...schema.attributes,
      div: mergeUnique(schema.attributes?.div, [
        [
          'className',
          'markdown-alert',
          'markdown-alert-note',
          'markdown-alert-tip',
          'markdown-alert-important',
          'markdown-alert-warning',
          'markdown-alert-caution'
        ]
      ]),
      p: mergeUnique(schema.attributes?.p, [['className', 'markdown-alert-title']]),
      span: mergeUnique(schema.attributes?.span, [
        'data-composer-token-index',
        'dataComposerTokenIndex',
        'data-composer-token-block',
        'dataComposerTokenBlock',
        ['style', SAFE_INLINE_COLOR_STYLE]
      ]),
      progress: mergeUnique(schema.attributes?.progress, ['max', 'value']),
      // Sanitize protocols only check the first scheme and allow relative URLs; validate the whole srcSet string.
      source: mergeUnique(
        schema.attributes?.source?.filter((attribute) => sanitizeAttributeName(attribute) !== 'srcSet'),
        [['srcSet', SAFE_WEB_SRCSET_VALUE]]
      ),
      // The attribute is an opaque display id. Full citation JSON is deliberately rejected so
      // untrusted markdown cannot supply tooltip URLs, titles, or content.
      sup: mergeUnique(
        schema.attributes?.sup?.filter((attribute) => sanitizeAttributeName(attribute) !== 'dataCitation'),
        [['dataCitation', /^[1-9]\d*$/]]
      ),
      ...svgAttributes
    },
    protocols: {
      ...schema.protocols,
      href: safeLinkProtocols,
      xlinkHref: safeLinkProtocols,
      xLinkHref: safeLinkProtocols,
      'xlink:href': safeLinkProtocols,
      src: mergeUnique(schema.protocols?.src, ['data'])
    }
  }
}
