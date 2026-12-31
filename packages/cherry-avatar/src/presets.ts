export const CHERRY_IP_AVATAR_PREFIX = 'cherry-ip:'

/**
 * Minimal flat multi-shape Cherry IP avatars (11 shapes).
 * "sprout" is pinned first as the default avatar for newly created agents.
 */
export const CHERRY_IP_OUTFIT_IDS = [
  'sprout',
  'flame',
  'whale',
  'orbit',
  'spirit',
  'ghost',
  'spark',
  'mochi',
  'visor',
  'fox',
  'cloud'
] as const

export type CherryIpOutfitId = (typeof CHERRY_IP_OUTFIT_IDS)[number]

export const DEFAULT_CHERRY_IP_OUTFIT: CherryIpOutfitId = 'sprout'

const CHERRY_IP_OUTFIT_ID_SET = new Set<string>(CHERRY_IP_OUTFIT_IDS)

/**
 * Curated flat studio color palettes for Cherry IP avatars.
 * First 3 match minimal-face.html (cherry, cobalt, ink); 5 more vibrant flat options follow.
 */
export const CHERRY_IP_COLOR_IDS = ['cherry', 'cobalt', 'ink', 'emerald', 'amber', 'violet', 'cyan', 'pink'] as const

export type CherryIpColorId = (typeof CHERRY_IP_COLOR_IDS)[number]

export const DEFAULT_CHERRY_IP_COLOR: CherryIpColorId = 'cherry'

const CHERRY_IP_COLOR_ID_SET = new Set<string>(CHERRY_IP_COLOR_IDS)

/** A user-picked body color as lowercase `#rrggbb`. */
export type CherryIpCustomColor = `#${string}`

/** A curated palette ID or a user-picked body color. */
export type CherryIpColor = CherryIpColorId | CherryIpCustomColor

const CHERRY_IP_CUSTOM_COLOR_PATTERN = /^#[0-9a-f]{6}$/

/** Custom colors are tagged as `hex-rrggbb`, a slug older clients read as the default color. */
const CHERRY_IP_CUSTOM_COLOR_TAG_PREFIX = 'hex-'

/** Valid slug format for forward-compatible Cherry IP outfit and color IDs. */
const CHERRY_IP_SLUG_PATTERN = /^[a-z][a-z0-9-]*$/

export interface CherryIpAvatarSpec {
  outfit: CherryIpOutfitId
  color: CherryIpColor
}

export const CHERRY_IP_STATES = [
  'idle',
  'thinking',
  'searching',
  'running',
  'paused',
  'success',
  'error',
  'sleeping'
] as const

export type CherryIpState = (typeof CHERRY_IP_STATES)[number]

export interface CherryIpStateMeta {
  id: CherryIpState
}

export const CHERRY_IP_STATE_META: Record<CherryIpState, CherryIpStateMeta> = {
  idle: { id: 'idle' },
  thinking: { id: 'thinking' },
  searching: { id: 'searching' },
  running: { id: 'running' },
  paused: { id: 'paused' },
  success: { id: 'success' },
  error: { id: 'error' },
  sleeping: { id: 'sleeping' }
}

export interface CherryIpOutfitMeta {
  id: CherryIpOutfitId
}

export const CHERRY_IP_OUTFITS: Record<CherryIpOutfitId, CherryIpOutfitMeta> = {
  sprout: { id: 'sprout' },
  flame: { id: 'flame' },
  whale: { id: 'whale' },
  orbit: { id: 'orbit' },
  spirit: { id: 'spirit' },
  ghost: { id: 'ghost' },
  spark: { id: 'spark' },
  mochi: { id: 'mochi' },
  visor: { id: 'visor' },
  fox: { id: 'fox' },
  cloud: { id: 'cloud' }
}

export interface CherryIpColorMeta {
  id: CherryIpColorId
  swatch: string
  body: string
  eye: string
  prop: string
  blush: string
  darkBody?: string
  darkEye?: string
}

export const CHERRY_IP_COLORS: Record<CherryIpColorId, CherryIpColorMeta> = {
  cherry: {
    id: 'cherry',
    swatch: '#F43F5E',
    body: '#F43F5E',
    eye: '#FFFDF7',
    prop: '#FB7185',
    blush: '#FF9EB5'
  },
  cobalt: {
    id: 'cobalt',
    swatch: '#3B6EF6',
    body: '#3B6EF6',
    eye: '#FFFFFF',
    prop: '#60A5FA',
    blush: '#93C5FD'
  },
  ink: {
    id: 'ink',
    swatch: '#18181B',
    body: '#18181B',
    eye: '#FFFFFF',
    prop: '#F43F5E',
    blush: '#FB7185',
    darkBody: '#F3F4F6',
    darkEye: '#18181B'
  },
  emerald: {
    id: 'emerald',
    swatch: '#10B981',
    body: '#10B981',
    eye: '#FFFFFF',
    prop: '#34D399',
    blush: '#6EE7B7'
  },
  amber: {
    id: 'amber',
    swatch: '#F59E0B',
    body: '#F59E0B',
    eye: '#FFFFFF',
    prop: '#FBBF24',
    blush: '#FDE68A'
  },
  violet: {
    id: 'violet',
    swatch: '#8B5CF6',
    body: '#8B5CF6',
    eye: '#FFFFFF',
    prop: '#A78BFA',
    blush: '#C4B5FD'
  },
  cyan: {
    id: 'cyan',
    swatch: '#06B6D4',
    body: '#06B6D4',
    eye: '#FFFFFF',
    prop: '#22D3EE',
    blush: '#67E8F9'
  },
  pink: {
    id: 'pink',
    swatch: '#EC4899',
    body: '#EC4899',
    eye: '#FFFFFF',
    prop: '#F472B6',
    blush: '#FBCFE8'
  }
}

export interface ResolvedCherryIpPalette {
  body: string
  eye: string
  prop: string
  blush: string
}

function hexToRgb(hex: CherryIpCustomColor): [number, number, number] {
  const value = Number.parseInt(hex.slice(1), 16)
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255]
}

/** Mixes `hex` toward white by `amount` (0–1). */
function tintHex(hex: CherryIpCustomColor, amount: number): string {
  const channels = hexToRgb(hex).map((channel) => Math.round(channel + (255 - channel) * amount))
  return `#${channels.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`
}

/** WCAG relative luminance, 0 (black) to 1 (white). */
function relativeLuminance(hex: CherryIpCustomColor): number {
  const [r, g, b] = hexToRgb(hex).map((channel) => {
    const c = channel / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** Derives a palette from a picked body color, following the curated palettes' tints. */
function customCherryIpPalette(body: CherryIpCustomColor, isDark: boolean): ResolvedCherryIpPalette {
  const luminance = relativeLuminance(body)
  // Like ink, a near-black body flips to a light body on dark backgrounds.
  if (isDark && luminance < 0.03) {
    return { body: '#F3F4F6', eye: body, prop: tintHex(body, 0.35), blush: tintHex(body, 0.55) }
  }
  return {
    body,
    eye: luminance > 0.6 ? '#18181B' : '#FFFFFF',
    prop: tintHex(body, 0.25),
    blush: tintHex(body, 0.5)
  }
}

export function resolveCherryIpPalette(color: CherryIpColor, isDark: boolean): ResolvedCherryIpPalette {
  if (isCherryIpCustomColor(color)) return customCherryIpPalette(color, isDark)
  const meta = CHERRY_IP_COLORS[color] ?? CHERRY_IP_COLORS[DEFAULT_CHERRY_IP_COLOR]
  return {
    body: isDark && meta.darkBody ? meta.darkBody : meta.body,
    eye: isDark && meta.darkEye ? meta.darkEye : meta.eye,
    prop: meta.prop,
    blush: meta.blush
  }
}

export function pickRandomCherryIpOutfit(current?: CherryIpOutfitId): CherryIpOutfitId {
  const pool = CHERRY_IP_OUTFIT_IDS.filter((id) => id !== current)
  return pool[Math.floor(Math.random() * pool.length)]
}

const CHERRY_IP_AVATAR_COUNT = CHERRY_IP_OUTFIT_IDS.length * CHERRY_IP_COLOR_IDS.length

/** Index 0 is the default sprout/cherry pairing; every outfit × color pairing has one index. */
function cherryIpAvatarAt(index: number): string {
  return tagCherryIpAvatar(
    CHERRY_IP_OUTFIT_IDS[index % CHERRY_IP_OUTFIT_IDS.length],
    CHERRY_IP_COLOR_IDS[Math.floor(index / CHERRY_IP_OUTFIT_IDS.length) % CHERRY_IP_COLOR_IDS.length]
  )
}

/**
 * A random outfit and color as a `cherry-ip:` tag. Never the default sprout/cherry pairing,
 * so a random avatar stays distinguishable from an untouched default.
 */
export function pickRandomCherryIpAvatar(): string {
  return cherryIpAvatarAt(1 + Math.floor(Math.random() * (CHERRY_IP_AVATAR_COUNT - 1)))
}

/** A stable outfit and color for `seed` (e.g. an entity ID) as a `cherry-ip:` tag. */
export function deriveCherryIpAvatar(seed: string): string {
  let hash = 0
  for (const char of seed) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0
  return cherryIpAvatarAt(hash)
}

export function isCherryIpOutfitId(value: string): value is CherryIpOutfitId {
  return CHERRY_IP_OUTFIT_ID_SET.has(value)
}

export function isCherryIpColorId(value: string): value is CherryIpColorId {
  return CHERRY_IP_COLOR_ID_SET.has(value)
}

export function isCherryIpCustomColor(value: string): value is CherryIpCustomColor {
  return CHERRY_IP_CUSTOM_COLOR_PATTERN.test(value)
}

/** Normalizes `#RRGGBB` / `#rrggbb` input to a custom color, or `undefined` when it is not one. */
export function normalizeCherryIpCustomColor(value: string): CherryIpCustomColor | undefined {
  const normalized = value.trim().toLowerCase()
  return isCherryIpCustomColor(normalized) ? normalized : undefined
}

export function tagCherryIpAvatar(outfit: CherryIpOutfitId, color?: CherryIpColor): string {
  if (!color || color === DEFAULT_CHERRY_IP_COLOR) {
    return `${CHERRY_IP_AVATAR_PREFIX}${outfit}`
  }
  const custom = normalizeCherryIpCustomColor(color)
  if (custom) return `${CHERRY_IP_AVATAR_PREFIX}${outfit}:${CHERRY_IP_CUSTOM_COLOR_TAG_PREFIX}${custom.slice(1)}`
  return `${CHERRY_IP_AVATAR_PREFIX}${outfit}:${color}`
}

/**
 * Parses a serialized `cherry-ip:<outfit>[:<color>]` avatar tag.
 *
 * Unknown well-formed lowercase slug IDs (including legacy presets and future shapes/colors
 * synced from newer clients) gracefully degrade to the default outfit/color on read rather
 * than exposing raw `cherry-ip:` strings in UI. Malformed tags still return `undefined`.
 */
export function parseCherryIpAvatarSpec(value: string | undefined): CherryIpAvatarSpec | undefined {
  if (!value || !value.startsWith(CHERRY_IP_AVATAR_PREFIX)) return undefined
  const body = value.slice(CHERRY_IP_AVATAR_PREFIX.length)
  if (!body) return undefined

  const parts = body.split(':')
  if (parts.length > 2) return undefined

  const [rawOutfit, rawColor] = parts
  let outfit: CherryIpOutfitId
  if (isCherryIpOutfitId(rawOutfit)) {
    outfit = rawOutfit
  } else if (CHERRY_IP_SLUG_PATTERN.test(rawOutfit)) {
    outfit = DEFAULT_CHERRY_IP_OUTFIT
  } else {
    return undefined
  }

  let color: CherryIpColor = DEFAULT_CHERRY_IP_COLOR
  if (rawColor !== undefined) {
    const custom = rawColor.startsWith(CHERRY_IP_CUSTOM_COLOR_TAG_PREFIX)
      ? normalizeCherryIpCustomColor(`#${rawColor.slice(CHERRY_IP_CUSTOM_COLOR_TAG_PREFIX.length)}`)
      : undefined
    if (isCherryIpColorId(rawColor)) {
      color = rawColor
    } else if (custom) {
      color = custom
    } else if (CHERRY_IP_SLUG_PATTERN.test(rawColor)) {
      color = DEFAULT_CHERRY_IP_COLOR
    } else {
      return undefined
    }
  }

  return { outfit, color }
}

export function parseCherryIpAvatar(value: string | undefined): CherryIpOutfitId | undefined {
  return parseCherryIpAvatarSpec(value)?.outfit
}

export function parseCherryIpAvatarColor(value: string | undefined): CherryIpColor {
  return parseCherryIpAvatarSpec(value)?.color ?? DEFAULT_CHERRY_IP_COLOR
}

export function isCherryIpAvatar(value: string | undefined): boolean {
  return parseCherryIpAvatarSpec(value) !== undefined
}
