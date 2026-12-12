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

export interface CherryIpAvatarSpec {
  outfit: CherryIpOutfitId
  color: CherryIpColorId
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
  labelZh: string
  labelEn: string
}

export const CHERRY_IP_STATE_META: Record<CherryIpState, CherryIpStateMeta> = {
  idle: { id: 'idle', labelZh: '待机', labelEn: 'Idle' },
  thinking: { id: 'thinking', labelZh: '思考', labelEn: 'Thinking' },
  searching: { id: 'searching', labelZh: '检索', labelEn: 'Searching' },
  running: { id: 'running', labelZh: '执行', labelEn: 'Running' },
  paused: { id: 'paused', labelZh: '暂停', labelEn: 'Paused' },
  success: { id: 'success', labelZh: '完成', labelEn: 'Success' },
  error: { id: 'error', labelZh: '异常', labelEn: 'Error' },
  sleeping: { id: 'sleeping', labelZh: '休眠', labelEn: 'Sleeping' }
}

export interface CherryIpOutfitMeta {
  id: CherryIpOutfitId
  nameZh: string
  nameEn: string
  tagZh: string
  tagEn: string
}

export const CHERRY_IP_OUTFITS: Record<CherryIpOutfitId, CherryIpOutfitMeta> = {
  sprout: {
    id: 'sprout',
    nameZh: '双叶小芽',
    nameEn: 'Sprout',
    tagZh: '头顶双叶轻摆 · 小脚交替起落',
    tagEn: 'Swaying twin leaves & tiny steps'
  },
  flame: {
    id: 'flame',
    nameZh: '卷卷火苗',
    nameEn: 'Ember',
    tagZh: '一簇弯弯的火苗 · 随速度拉长',
    tagEn: 'Curled flame that stretches with speed'
  },
  whale: {
    id: 'whale',
    nameZh: '喷水小鲸',
    nameEn: 'Splash',
    tagZh: '鲸尾上下轻拍 · 水花错落跳动',
    tagEn: 'Flapping tail & bouncing water drops'
  },
  orbit: {
    id: 'orbit',
    nameZh: '星环小豆',
    nameEn: 'Orbit',
    tagZh: '一圈倾斜的星环 · 绕着脸轻摇',
    tagEn: 'Tilted planetary ring swaying gently'
  },
  spirit: {
    id: 'spirit',
    nameZh: '灵动飘尾',
    nameEn: 'Spirit',
    tagZh: '非对称圆顶 · 灵动小缺口尾',
    tagEn: 'Asymmetric dome & playful notched tail'
  },
  ghost: {
    id: 'ghost',
    nameZh: '波浪幽灵',
    nameEn: 'Ghost',
    tagZh: '经典拱顶 · 三瓣飘动裙摆',
    tagEn: 'Classic dome & three-wave skirt'
  },
  spark: {
    id: 'spark',
    nameZh: '四角星灵',
    nameEn: 'AI Spark',
    tagZh: '胖圆星芒 · AI 灵感符号',
    tagEn: 'Plump four-point AI spark'
  },
  mochi: {
    id: 'mochi',
    nameZh: '麻薯软糖',
    nameEn: 'Mochi Gum',
    tagZh: 'Q 弹布丁梯形 · 软萌果冻感',
    tagEn: 'Bouncy pudding silhouette'
  },
  visor: {
    id: 'visor',
    nameZh: '机甲小豆',
    nameEn: 'Bot Pod',
    tagZh: '胶囊机身 · 悬浮双耳信号灯',
    tagEn: 'Capsule pod & antenna beacon'
  },
  fox: {
    id: 'fox',
    nameZh: '极简小狐',
    nameEn: 'Minimal Kit',
    tagZh: '尖耳与摇摆扁平尾',
    tagEn: 'Pointed ears & wagging tail'
  },
  cloud: {
    id: 'cloud',
    nameZh: '云朵精灵',
    nameEn: 'Cloud Puff',
    tagZh: '五瓣蓬松云团',
    tagEn: 'Fluffy five-lobe cloud puff'
  }
}

export interface CherryIpColorMeta {
  id: CherryIpColorId
  nameZh: string
  nameEn: string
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
    nameZh: '樱桃红',
    nameEn: 'Cherry',
    swatch: '#F43F5E',
    body: '#F43F5E',
    eye: '#FFFDF7',
    prop: '#FB7185',
    blush: '#FF9EB5'
  },
  cobalt: {
    id: 'cobalt',
    nameZh: '钴蓝',
    nameEn: 'Cobalt',
    swatch: '#3B6EF6',
    body: '#3B6EF6',
    eye: '#FFFFFF',
    prop: '#60A5FA',
    blush: '#93C5FD'
  },
  ink: {
    id: 'ink',
    nameZh: '极简黑',
    nameEn: 'Ink',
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
    nameZh: '薄荷绿',
    nameEn: 'Emerald',
    swatch: '#10B981',
    body: '#10B981',
    eye: '#FFFFFF',
    prop: '#34D399',
    blush: '#6EE7B7'
  },
  amber: {
    id: 'amber',
    nameZh: '琥珀橙',
    nameEn: 'Amber',
    swatch: '#F59E0B',
    body: '#F59E0B',
    eye: '#FFFFFF',
    prop: '#FBBF24',
    blush: '#FDE68A'
  },
  violet: {
    id: 'violet',
    nameZh: '电光紫',
    nameEn: 'Violet',
    swatch: '#8B5CF6',
    body: '#8B5CF6',
    eye: '#FFFFFF',
    prop: '#A78BFA',
    blush: '#C4B5FD'
  },
  cyan: {
    id: 'cyan',
    nameZh: '晴空青',
    nameEn: 'Cyan',
    swatch: '#06B6D4',
    body: '#06B6D4',
    eye: '#FFFFFF',
    prop: '#22D3EE',
    blush: '#67E8F9'
  },
  pink: {
    id: 'pink',
    nameZh: '蜜桃粉',
    nameEn: 'Pink',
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

export function resolveCherryIpPalette(color: CherryIpColorId, isDark: boolean): ResolvedCherryIpPalette {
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

export function isCherryIpOutfitId(value: string): value is CherryIpOutfitId {
  return CHERRY_IP_OUTFIT_ID_SET.has(value)
}

export function isCherryIpColorId(value: string): value is CherryIpColorId {
  return CHERRY_IP_COLOR_ID_SET.has(value)
}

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
  if (isCherryIpOutfitId(rawOutfit)) {
    outfit = rawOutfit
  } else if (LEGACY_CHERRY_IP_OUTFIT_IDS.has(rawOutfit)) {
    outfit = DEFAULT_CHERRY_IP_OUTFIT
  } else {
    return undefined
  }

  let color: CherryIpColorId = DEFAULT_CHERRY_IP_COLOR
  if (rawColor !== undefined) {
    if (!isCherryIpColorId(rawColor)) return undefined
    color = rawColor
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
