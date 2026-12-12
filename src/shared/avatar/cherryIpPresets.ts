import * as z from 'zod'

export const CHERRY_IP_AVATAR_PREFIX = 'cherry-ip:'

/**
 * Minimal flat multi-shape Cherry IP avatars (11 shapes from minimal-face.html).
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

export const CherryIpOutfitIdSchema = z.enum(CHERRY_IP_OUTFIT_IDS)

/**
 * Curated flat studio color palettes for Cherry IP avatars.
 * First 3 match minimal-face.html (cherry, cobalt, ink); 5 more vibrant flat options follow.
 */
export const CHERRY_IP_COLOR_IDS = ['cherry', 'cobalt', 'ink', 'emerald', 'amber', 'violet', 'cyan', 'pink'] as const

export type CherryIpColorId = (typeof CHERRY_IP_COLOR_IDS)[number]

export const DEFAULT_CHERRY_IP_COLOR: CherryIpColorId = 'cherry'

export const CherryIpColorIdSchema = z.enum(CHERRY_IP_COLOR_IDS)

export interface CherryIpAvatarSpec {
  outfit: CherryIpOutfitId
  color: CherryIpColorId
}

/** Legacy outfit IDs from the previous Cherry fruit set, migrated on read to the new default. */
const LEGACY_CHERRY_IP_OUTFIT_IDS = new Set([
  'none',
  'pm',
  'designer',
  'ailab',
  'analyst',
  'growth',
  'qa',
  'secops',
  'creator',
  'support',
  'founder',
  'legal',
  'hr',
  'procurement',
  'finance',
  'sales',
  'doctor',
  'coder',
  'astro',
  'artist',
  'chef',
  'wizard',
  'detective',
  'pirate',
  'royal',
  'ninja',
  'music',
  'cool',
  'kitty',
  'frog',
  'bot',
  'imp'
])

export function tagCherryIpAvatar(outfit: CherryIpOutfitId, color?: CherryIpColorId): string {
  if (!color || color === DEFAULT_CHERRY_IP_COLOR) {
    return `${CHERRY_IP_AVATAR_PREFIX}${outfit}`
  }
  return `${CHERRY_IP_AVATAR_PREFIX}${outfit}:${color}`
}

export function parseCherryIpAvatarSpec(value: string | undefined): CherryIpAvatarSpec | undefined {
  if (!value || !value.startsWith(CHERRY_IP_AVATAR_PREFIX)) return undefined
  const body = value.slice(CHERRY_IP_AVATAR_PREFIX.length)
  if (!body) return undefined

  const parts = body.split(':')
  if (parts.length > 2) return undefined

  const [rawOutfit, rawColor] = parts
  let outfit: CherryIpOutfitId | undefined
  const parsedOutfit = CherryIpOutfitIdSchema.safeParse(rawOutfit)
  if (parsedOutfit.success) {
    outfit = parsedOutfit.data
  } else if (LEGACY_CHERRY_IP_OUTFIT_IDS.has(rawOutfit)) {
    outfit = DEFAULT_CHERRY_IP_OUTFIT
  } else {
    return undefined
  }

  let color: CherryIpColorId = DEFAULT_CHERRY_IP_COLOR
  if (rawColor !== undefined) {
    const parsedColor = CherryIpColorIdSchema.safeParse(rawColor)
    if (!parsedColor.success) return undefined
    color = parsedColor.data
  }

  return { outfit, color }
}

export function parseCherryIpAvatar(value: string | undefined): CherryIpOutfitId | undefined {
  return parseCherryIpAvatarSpec(value)?.outfit
}

export function parseCherryIpAvatarColor(value: string | undefined): CherryIpColorId {
  return parseCherryIpAvatarSpec(value)?.color ?? DEFAULT_CHERRY_IP_COLOR
}

export function isCherryIpAvatar(value: string | undefined): boolean {
  return parseCherryIpAvatarSpec(value) !== undefined
}
