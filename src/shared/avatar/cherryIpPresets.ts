import * as z from 'zod'

export const CHERRY_IP_AVATAR_PREFIX = 'cherry-ip:'

// Classic default first, then newly added tech & enterprise profession outfits, followed by classic & fun outfits.
export const CHERRY_IP_OUTFIT_IDS = [
  'none',
  // New Tech & Internet Professions (10)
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
  // New Enterprise & Cross-Industry Roles (6)
  'legal',
  'hr',
  'procurement',
  'finance',
  'sales',
  'doctor',
  // Classic & Fun Outfits (15)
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
] as const

export type CherryIpOutfitId = (typeof CHERRY_IP_OUTFIT_IDS)[number]

export const CherryIpOutfitIdSchema = z.enum(CHERRY_IP_OUTFIT_IDS)

export function tagCherryIpAvatar(outfit: CherryIpOutfitId): string {
  return `${CHERRY_IP_AVATAR_PREFIX}${outfit}`
}

export function parseCherryIpAvatar(value: string | undefined): CherryIpOutfitId | undefined {
  if (!value || !value.startsWith(CHERRY_IP_AVATAR_PREFIX)) return undefined
  const raw = value.slice(CHERRY_IP_AVATAR_PREFIX.length)
  const parsed = CherryIpOutfitIdSchema.safeParse(raw)
  return parsed.success ? parsed.data : undefined
}

export function isCherryIpAvatar(value: string | undefined): boolean {
  return parseCherryIpAvatar(value) !== undefined
}
