import { memo, useEffect, useLayoutEffect, useRef } from 'react'

import { cn } from '@cherrystudio/ui/lib/utils'
import { useTheme } from '@renderer/hooks/useTheme'
import {
  CHERRY_IP_OUTFIT_IDS,
  type CherryIpColorId,
  type CherryIpOutfitId,
  DEFAULT_CHERRY_IP_COLOR
} from '@shared/avatar/cherryIpPresets'
import { ThemeMode } from '@shared/data/preference/preferenceTypes'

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

interface ResolvedPalette {
  body: string
  eye: string
  prop: string
  blush: string
}

function resolvePalette(color: CherryIpColorId, isDark: boolean): ResolvedPalette {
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

// ============================================================================
// Core geometry, palettes & closed-form spring motion (from minimal-face.html)
// ============================================================================

const SVG_NS = 'http://www.w3.org/2000/svg'
const GLOBAL_STIFFNESS = 200
const GLOBAL_DAMPING = 16
const GLOBAL_ENERGY = 1.0

function makeOval(rx: number, ry: number): number[] {
  const k = 0.55228
  const kx = rx * k
  const ky = ry * k
  return [0, -ry, kx, -ry, rx, -ky, rx, 0, rx, ky, kx, ry, 0, ry, -kx, ry, -rx, ky, -rx, 0, -rx, -ky, -kx, -ry]
}

function makePill(rx: number, ry: number, sq = 0.88): number[] {
  const kx = rx * sq
  const ky = ry * sq
  return [0, -ry, kx, -ry, rx, -ky, rx, 0, rx, ky, kx, ry, 0, ry, -kx, ry, -rx, ky, -rx, 0, -rx, -ky, -kx, -ry]
}

function pathFrom24(p: readonly number[], ox = 0, oy = 0, sx = 1, sy = 1): string {
  const x = (i: number) => (p[i] * sx + ox).toFixed(2)
  const y = (i: number) => (p[i] * sy + oy).toFixed(2)
  return (
    `M ${x(0)} ${y(1)} ` +
    `C ${x(2)} ${y(3)}, ${x(4)} ${y(5)}, ${x(6)} ${y(7)} ` +
    `C ${x(8)} ${y(9)}, ${x(10)} ${y(11)}, ${x(12)} ${y(13)} ` +
    `C ${x(14)} ${y(15)}, ${x(16)} ${y(17)}, ${x(18)} ${y(19)} ` +
    `C ${x(20)} ${y(21)}, ${x(22)} ${y(23)}, ${x(0)} ${y(1)} Z`
  )
}

const FLAT_SMILE_ARC = [
  0, -10, 8.5, -10, 14, -2.5, 12, 4, 10.5, 7.5, 5.5, -2.5, 0, -2.5, -5.5, -2.5, -10.5, 7.5, -12, 4, -14, -2.5, -8.5, -10
]
const FLAT_SLEEP_ARC = [
  0, 0.5, 5.5, 0.5, 9.5, -4, 11, -1.5, 12.5, 1.5, 7, 6.5, 0, 6.5, -7, 6.5, -12.5, 1.5, -11, -1.5, -9.5, -4, -5.5, 0.5
]
const FLAT_WEDGE_L = [2, -4, 9, 0, 15, 5, 13, 9, 9, 13, -3, 12, -8, 6, -14, 0, -13, -7, -9, -9, -6, -10, -2, -7]
const FLAT_WEDGE_R = [-2, -4, 2, -7, 6, -10, 9, -9, 13, -7, 14, 0, 8, 6, 3, 12, -9, 13, -13, 9, -15, 5, -9, 0]

interface ExtraElementSpec {
  tag: 'path' | 'rect' | 'line' | 'circle'
  attrs: Record<string, string | number>
}

interface ShapeSpec {
  eyeOffset: readonly [number, number]
  personality: readonly [number, number]
  path: (wave: number, stretch: number, lag: number, tuck: number) => string
  extra?: (pal: ResolvedPalette, wave: number, stretch: number, lag: number, tuck: number) => ExtraElementSpec[]
}

const SHAPES: Record<CherryIpOutfitId, ShapeSpec> = {
  sprout: {
    eyeOffset: [-12, 13],
    personality: [0.96, 1.26],
    path(wave, stretch, _lag, tuck) {
      const x = stretch * 7
      const foot = (1 - tuck) * wave * 3
      const top = 58 + tuck * 4
      return `M${100 + x} ${top} C${138 + x} ${top} 160 85 160 121 Q160 148 135 153 C137 ${170 - foot} 111 ${172 - foot} 110 156 Q100 157 90 156 C88 ${172 + foot} 62 ${170 + foot} 65 153 Q40 148 40 121 C40 85 ${62 + x} ${top} ${100 + x} ${top}Z`
    },
    extra(pal, wave, stretch, lag, tuck) {
      const bend = 7 * wave + 0.42 * lag - 14 * stretch
      const shift = 7 * stretch
      const d =
        'M98 72 Q96 63 95 56 C77 57 58 47 56 32 Q55 26 61 26 C79 26 95 35 99 49 C103 29 119 19 137 19 Q144 19 143 25 C140 44 125 55 103 56 Q103 65 107 72Z'
      return [
        {
          tag: 'path',
          attrs: { d, fill: pal.body, transform: `translate(${shift} ${tuck * 4}) rotate(${bend} 100 64)` }
        }
      ]
    }
  },
  flame: {
    eyeOffset: [-11, 16],
    personality: [0.84, 1.22],
    path(wave, stretch, lag, tuck) {
      const bend = wave * 6 + 0.47 * lag - 13 * stretch
      const h = tuck * 14
      const r = wave * 3
      return `M${107 + bend} ${27 + h} C${87 + bend} ${34 + h} ${73 + bend * 0.6} 55 72 77 Q${61 + r} 75 ${57 + r} ${61 + h * 0.7} Q${55 + r} ${56 + h * 0.7} ${51 + r} ${62 + h * 0.7} C44 73 37 91 37 108 C37 144 64 166 100 166 C137 166 163 144 163 111 Q163 90 ${151 - r} 78 Q${148 - r} 74 ${145 - r} 80 Q${141 - r} 89 134 90 C136 69 ${108 + bend} ${58 + h} ${113 + bend} ${33 + h} Q${115 + bend} ${24 + h} ${107 + bend} ${27 + h}Z`
    }
  },
  whale: {
    eyeOffset: [1, 11],
    personality: [1.15, 1.18],
    path(wave, stretch, lag) {
      const tx = stretch * 6
      const f = wave * 3.8 + lag * 0.28
      return `M${111 + tx} 54 C${149 + tx} 53 171 82 171 112 C171 145 144 161 109 161 C68 161 37 ${139 + f} 30 ${106 + f} Q29 ${100 + f} 35 ${103 + f} Q51 ${115 + f} 59 93 C67 69 ${86 + tx} 55 ${111 + tx} 54Z`
    },
    extra(pal, wave, stretch, lag, tuck) {
      const dy = wave * 3.8 + lag * 0.28
      const y = wave * 3.1
      return [
        {
          tag: 'path',
          attrs: {
            fill: pal.body,
            transform: `translate(0 ${dy}) rotate(${wave * 8 + stretch * 9} 41 116)`,
            d: 'M38 119 Q39 108 32 104 C18 100 12 87 14 76 Q15 72 19 73 Q32 75 38 87 Q43 74 55 71 Q59 70 59 75 C60 91 50 101 44 103 Q41 107 48 118Z'
          }
        },
        {
          tag: 'path',
          attrs: {
            d: 'M104 47C93 46 81 42 83 34C85 26 98 30 104 47Z',
            fill: pal.prop,
            transform: `translate(${stretch * 6} ${y + 3 * tuck})`
          }
        },
        {
          tag: 'path',
          attrs: {
            d: 'M112 46C111 27 126 17 132 26C138 35 126 41 112 46Z',
            fill: pal.prop,
            transform: `translate(${stretch * 6} ${-y + 3 * tuck})`
          }
        }
      ]
    }
  },
  orbit: {
    eyeOffset: [-13, -4],
    personality: [1.23, 0.85],
    path(wave, _stretch, lag, tuck) {
      const w = wave * 3.4 + lag * 0.12
      const lift = tuck * 3
      return `M45 105 A55 55 0 1 1 155 105 Q155 109 154 112 C126 ${124 - w} 82 ${132 + w} 50 128 Q45 117 45 105Z M62 ${145 + lift} Q107 ${147 + w} 148 132 C132 163 88 170 62 ${145 + lift}Z`
    },
    extra(pal, wave, _stretch, lag) {
      const w = wave * 3.4 + lag * 0.12
      const d = `M61 98 C33 108 18 ${120 + w} 24 ${131 + w * 0.6} C36 ${151 + w} 153 ${132 - w} 174 ${109 - w} C187 ${95 - w} 169 88 143 89`
      return [
        {
          tag: 'path',
          attrs: { d, fill: 'none', stroke: pal.body, 'stroke-width': 9.5, 'stroke-linecap': 'round' }
        }
      ]
    }
  },
  spirit: {
    eyeOffset: [0, 0],
    personality: [1, 1.14],
    path(wave, stretchX, tailLag, tuck) {
      const tx = stretchX * 10
      const w1 = wave * 6.5
      const w2 = Math.cos(wave * 1.1) * 3.5
      const notchX = 67 - tuck * 6 + tailLag * 0.55
      const notchY = 135 + tuck * 12 + w1 * 0.55
      const tailTipX = 32 + tuck * 10 + tailLag * 1.1 - stretchX * 12
      const tailTipY = 114 + tuck * 6 + w1 * 0.85
      const bellyY = 166 - tuck * 4 - w1 * 0.35
      return (
        `M ${(96 + tx * 0.6).toFixed(1)} 42 ` +
        `C ${(142 + tx).toFixed(1)} 42, ${(168 + tx).toFixed(1)} 74, ${(164 + tx * 0.7).toFixed(1)} ${(114 - w2 * 0.4).toFixed(1)} ` +
        `C ${(160 + tx * 0.3).toFixed(1)} ${(140 + w2 * 0.5).toFixed(1)}, 142 ${(162 - w1 * 0.25).toFixed(1)}, 106 ${bellyY.toFixed(1)} ` +
        `C 82 ${(168 - tuck * 4 + w1 * 0.3).toFixed(1)}, ${(65 - tuck * 3 + tailLag * 0.3).toFixed(1)} ${(160 + w1 * 0.4).toFixed(1)}, ${(58 + tailLag * 0.4).toFixed(1)} ${(146 + tuck * 6 + w1 * 0.45).toFixed(1)} ` +
        `C ${(65 + tailLag * 0.45).toFixed(1)} ${(142 + tuck * 8 + w1 * 0.4).toFixed(1)}, ${(69 + tailLag * 0.5).toFixed(1)} ${(138 + tuck * 10 + w1 * 0.5).toFixed(1)}, ${notchX.toFixed(1)} ${notchY.toFixed(1)} ` +
        `C ${(52 + tailLag * 0.8 - stretchX * 8).toFixed(1)} ${(148 + tuck * 4 + w1 * 0.9).toFixed(1)}, ${tailTipX.toFixed(1)} ${(138 + tuck * 2 + w1 * 0.9).toFixed(1)}, ${tailTipX.toFixed(1)} ${tailTipY.toFixed(1)} ` +
        `C ${(32 + tailLag * 0.4).toFixed(1)} 72, ${(58 + tx * 0.3).toFixed(1)} 42, ${(96 + tx * 0.6).toFixed(1)} 42 Z`
      )
    }
  },
  ghost: {
    eyeOffset: [-12, -2],
    personality: [1.09, 1.1],
    path(wave, stretchX, tailLag, tuck) {
      const tx = stretchX * 8
      const tl = tailLag * 0.85
      const w = wave * 5.2 * (1 - tuck * 0.6)
      const hem = 158 - tuck * 8
      return (
        `M ${(100 + tx * 0.5).toFixed(1)} 38 ` +
        `C ${(142 + tx).toFixed(1)} 38, ${(160 + tx * 0.6).toFixed(1)} 68, ${(160 + tx * 0.3).toFixed(1)} 110 ` +
        `C ${(160 + tl * 0.4).toFixed(1)} 136, ${(164 + tl * 0.7).toFixed(1)} ${(hem - 4 + w * 0.4).toFixed(1)}, ${(154 + tl * 0.7).toFixed(1)} ${(hem + w * 0.6).toFixed(1)} ` +
        `C ${(142 + tl * 0.6).toFixed(1)} ${(hem + 8 + w).toFixed(1)}, ${(132 + tl * 0.5).toFixed(1)} ${(hem - 10 - w * 0.5).toFixed(1)}, ${(120 + tl * 0.5).toFixed(1)} ${(hem - 8 - w * 0.4).toFixed(1)} ` +
        `C ${(110 + tl * 0.5).toFixed(1)} ${(hem - 6 - w * 0.3).toFixed(1)}, ${(108 + tl * 0.5).toFixed(1)} ${(hem + 10 - w * 0.7).toFixed(1)}, ${(100 + tl * 0.5).toFixed(1)} ${(hem + 10 - w * 0.7).toFixed(1)} ` +
        `C ${(92 + tl * 0.5).toFixed(1)} ${(hem + 10 - w * 0.7).toFixed(1)}, ${(90 + tl * 0.5).toFixed(1)} ${(hem - 6 + w * 0.3).toFixed(1)}, ${(80 + tl * 0.5).toFixed(1)} ${(hem - 8 + w * 0.4).toFixed(1)} ` +
        `C ${(68 + tl * 0.6).toFixed(1)} ${(hem - 10 + w * 0.5).toFixed(1)}, ${(58 + tl * 0.7).toFixed(1)} ${(hem + 8 - w).toFixed(1)}, ${(46 + tl * 0.8).toFixed(1)} ${(hem - w * 0.6).toFixed(1)} ` +
        `C ${(36 + tl * 0.7).toFixed(1)} ${(hem - 4 - w * 0.4).toFixed(1)}, ${(40 + tl * 0.3).toFixed(1)} 136, ${(40 + tx * 0.1).toFixed(1)} 110 ` +
        `C ${(40 + tx * 0.2).toFixed(1)} 68, ${(58 + tx * 0.4).toFixed(1)} 38, ${(100 + tx * 0.5).toFixed(1)} 38 Z`
      )
    }
  },
  spark: {
    eyeOffset: [-12, 4],
    personality: [0.89, 1.1],
    path(wave, stretchX, tailLag, tuck) {
      const tx = stretchX * 8
      const w = wave * 3.0 * (1 - tuck * 0.6)
      const tl = tailLag * 0.4
      const k = 1 - tuck * 0.1
      return (
        `M ${(90 + tx * 0.5).toFixed(1)} ${(42 - w * 0.5).toFixed(1)} ` +
        `C ${(95 + tx * 0.6).toFixed(1)} ${(31 - w).toFixed(1)}, ${(105 + tx * 0.6).toFixed(1)} ${(31 - w).toFixed(1)}, ${(110 + tx * 0.5).toFixed(1)} ${(42 - w * 0.5).toFixed(1)} ` +
        `C ${(121 + tx * 0.3).toFixed(1)} 67, 136 81, ${(160 + w * k + tx * 0.4).toFixed(1)} 92 ` +
        `C ${(171 + w * k + tx * 0.4).toFixed(1)} 97, ${(171 + w * k + tx * 0.4).toFixed(1)} 107, ${(160 + w * k + tx * 0.3).toFixed(1)} 112 ` +
        `C 136 123, 121 137, ${(110 + tl).toFixed(1)} ${(162 + w * 0.5).toFixed(1)} ` +
        `C ${(105 + tl).toFixed(1)} ${(173 + w).toFixed(1)}, ${(95 + tl).toFixed(1)} ${(173 + w).toFixed(1)}, ${(90 + tl).toFixed(1)} ${(162 + w * 0.5).toFixed(1)} ` +
        `C 79 137, 64 123, ${(40 - w * k + tl * 0.4).toFixed(1)} 112 ` +
        `C ${(29 - w * k + tl * 0.4).toFixed(1)} 107, ${(29 - w * k + tl * 0.4).toFixed(1)} 97, ${(40 - w * k + tl * 0.4).toFixed(1)} 92 ` +
        `C 64 81, 79 67, ${(90 + tx * 0.5).toFixed(1)} ${(42 - w * 0.5).toFixed(1)} Z`
      )
    }
  },
  mochi: {
    eyeOffset: [-12, 8],
    personality: [1.13, 1.3],
    path(wave, stretchX, tailLag, tuck) {
      const tx = stretchX * 9 + wave * 3.6 + tailLag * 0.35
      const topY = 50 + tuck * 6
      const botY = 164 - tuck * 2
      const spread = tuck * 3
      return (
        `M ${(100 + tx * 0.7).toFixed(1)} ${topY.toFixed(1)} ` +
        `C ${(134 + tx * 0.8).toFixed(1)} ${topY.toFixed(1)}, ${(152 + tx * 0.6).toFixed(1)} 68, ${(160 + spread + tx * 0.2).toFixed(1)} 114 ` +
        `C ${(166 + spread + tx * 0.1).toFixed(1)} 148, ${(148 + spread).toFixed(1)} ${botY.toFixed(1)}, 100 ${botY.toFixed(1)} ` +
        `C ${(52 - spread).toFixed(1)} ${botY.toFixed(1)}, ${(34 - spread).toFixed(1)} 148, ${(40 - spread + tx * 0.2).toFixed(1)} 114 ` +
        `C ${(48 + tx * 0.6).toFixed(1)} 68, ${(66 + tx * 0.8).toFixed(1)} ${topY.toFixed(1)}, ${(100 + tx * 0.7).toFixed(1)} ${topY.toFixed(1)} Z`
      )
    }
  },
  visor: {
    eyeOffset: [-12, 4],
    personality: [1.05, 0.75],
    path(_wave, stretchX, _tailLag, tuck) {
      const tx = stretchX * 7
      const yTop = 52 + tuck * 3
      const yBot = 156 - tuck * 2
      const rx = 44
      const xL = 44 + tx * 0.2
      const xR = 156 + tx * 0.4
      return (
        `M ${(xL + rx).toFixed(1)} ${yTop.toFixed(1)} ` +
        `L ${(xR - rx).toFixed(1)} ${yTop.toFixed(1)} ` +
        `C ${xR.toFixed(1)} ${yTop.toFixed(1)}, ${xR.toFixed(1)} ${(yTop + rx).toFixed(1)}, ${xR.toFixed(1)} ${((yTop + yBot) / 2).toFixed(1)} ` +
        `C ${xR.toFixed(1)} ${(yBot - rx).toFixed(1)}, ${xR.toFixed(1)} ${yBot.toFixed(1)}, ${(xR - rx).toFixed(1)} ${yBot.toFixed(1)} ` +
        `L ${(xL + rx).toFixed(1)} ${yBot.toFixed(1)} ` +
        `C ${xL.toFixed(1)} ${yBot.toFixed(1)}, ${xL.toFixed(1)} ${(yBot - rx).toFixed(1)}, ${xL.toFixed(1)} ${((yTop + yBot) / 2).toFixed(1)} ` +
        `C ${xL.toFixed(1)} ${(yTop + rx).toFixed(1)}, ${xL.toFixed(1)} ${yTop.toFixed(1)}, ${(xL + rx).toFixed(1)} ${yTop.toFixed(1)} Z`
      )
    },
    extra(pal, wave, _stretchX, tailLag): ExtraElementSpec[] {
      const bob = Number((wave * 2.8).toFixed(1))
      const ant = (tailLag * 0.7 + wave * 3.5).toFixed(1)
      const spin = `rotate(${ant} 100 52)`
      return [
        { tag: 'rect', attrs: { x: 26, y: 88 + bob, width: 12, height: 32, rx: 6, fill: pal.body, opacity: 0.88 } },
        {
          tag: 'rect',
          attrs: { x: 162, y: 88 - bob, width: 12, height: 32, rx: 6, fill: pal.body, opacity: 0.88 }
        },
        {
          tag: 'line',
          attrs: {
            x1: 100,
            y1: 52,
            x2: 100,
            y2: 36,
            stroke: pal.body,
            'stroke-width': 5.5,
            'stroke-linecap': 'round',
            transform: spin
          }
        },
        { tag: 'circle', attrs: { cx: 100, cy: 32, r: 6.5, fill: pal.prop, transform: spin } }
      ]
    }
  },
  fox: {
    eyeOffset: [-12, 10],
    personality: [0.91, 1.27],
    path(wave, stretchX) {
      const tx = stretchX * 7
      const earW = wave * 2.4
      return (
        `M ${(50 + tx * 0.3).toFixed(1)} ${(44 + earW).toFixed(1)} ` +
        `Q ${(74 + tx * 0.3).toFixed(1)} 56, ${(84 + tx * 0.3).toFixed(1)} 68 ` +
        `Q ${(100 + tx * 0.3).toFixed(1)} 64, ${(116 + tx * 0.3).toFixed(1)} 68 ` +
        `Q ${(126 + tx * 0.4).toFixed(1)} 56, ${(150 + tx * 0.5).toFixed(1)} ${(44 - earW).toFixed(1)} ` +
        `C ${(164 + tx * 0.4).toFixed(1)} 72, ${(164 + tx * 0.2).toFixed(1)} 114, 152 138 ` +
        `C 138 162, 62 162, 48 138 ` +
        `C 36 114, ${(36 + tx * 0.2).toFixed(1)} 72, ${(50 + tx * 0.3).toFixed(1)} ${(44 + earW).toFixed(1)} Z`
      )
    },
    extra(pal, wave, _stretchX, tailLag) {
      const wag = (tailLag * 0.9 + wave * 6).toFixed(1)
      return [
        {
          tag: 'path',
          attrs: {
            d: 'M 48 136 C 18 138, 12 108, 30 96 C 36 112, 46 122, 54 128 Z',
            fill: pal.body,
            opacity: '0.86',
            transform: `rotate(${wag}, 50, 134)`
          }
        }
      ]
    }
  },
  cloud: {
    eyeOffset: [-12, 6],
    personality: [1.2, 0.96],
    path(wave, stretchX, tailLag, tuck) {
      const tx = stretchX * 7
      const w = wave * 2.8 * (1 - tuck * 0.5)
      return (
        `M ${(68 + tx * 0.3).toFixed(1)} ${(68 - w * 0.4).toFixed(1)} ` +
        `C ${(72 + tx * 0.5).toFixed(1)} ${(38 - w).toFixed(1)}, ${(128 + tx * 0.5).toFixed(1)} ${(38 - w).toFixed(1)}, ${(132 + tx * 0.4).toFixed(1)} ${(68 - w * 0.4).toFixed(1)} ` +
        `C ${(162 + tx * 0.4 + w).toFixed(1)} 68, ${(174 + tx * 0.3 + w).toFixed(1)} 104, ${(154 + tx * 0.2).toFixed(1)} 124 ` +
        `C ${(164 + tx * 0.1).toFixed(1)} 148, 136 164, 114 156 ` +
        `C 104 166, 96 166, 86 156 ` +
        `C 64 164, 36 148, ${(46 + tailLag * 0.2).toFixed(1)} 124 ` +
        `C ${(26 - w + tailLag * 0.3).toFixed(1)} 104, ${(38 - w + tx * 0.2).toFixed(1)} 68, ${(68 + tx * 0.3).toFixed(1)} ${(68 - w * 0.4).toFixed(1)} Z`
      )
    }
  }
}

interface FlatStateSpec {
  sx: number
  sy: number
  tilt: number
  offY: number
  stretch: number
  tuck: number
  canBlink: boolean
}

const FLAT_STATES: Record<CherryIpState, FlatStateSpec> = {
  idle: { sx: 1, sy: 1, tilt: 0, offY: 0, stretch: 0, tuck: 0, canBlink: true },
  thinking: { sx: 0.989, sy: 1.014, tilt: -6.7, offY: -2.7, stretch: -0.12, tuck: 0.12, canBlink: true },
  searching: { sx: 1.012, sy: 0.991, tilt: 0, offY: -1.6, stretch: 0, tuck: 0, canBlink: true },
  running: { sx: 1.055, sy: 0.963, tilt: 7, offY: -1, stretch: 0.55, tuck: 0, canBlink: false },
  paused: { sx: 0.986, sy: 1.01, tilt: 0, offY: 2.8, stretch: 0, tuck: 0.72, canBlink: false },
  success: { sx: 1.012, sy: 0.995, tilt: -1, offY: 0, stretch: 0, tuck: 0.04, canBlink: false },
  error: { sx: 1.012, sy: 0.992, tilt: 6.5, offY: 3, stretch: -0.12, tuck: 0.24, canBlink: false },
  sleeping: { sx: 1.051, sy: 0.94, tilt: -4.4, offY: 5, stretch: -0.1, tuck: 0.67, canBlink: false }
}

interface BotEyeSpec {
  blush: number
  eL: readonly number[]
  eR: readonly number[]
  pL: readonly [number, number]
  pR: readonly [number, number]
  xMarks: number
}

const BOT_EYES: Record<CherryIpState, BotEyeSpec> = {
  idle: {
    blush: 0.3,
    eL: makePill(8.6, 11.6, 0.83),
    eR: makePill(8.6, 11.6, 0.83),
    pL: [95, 98],
    pR: [129, 96],
    xMarks: 0
  },
  thinking: {
    blush: 0.2,
    eL: makePill(9.2, 11.8, 0.92),
    eR: makePill(9.8, 4.5, 0.84),
    pL: [96, 92],
    pR: [129, 90],
    xMarks: 0
  },
  searching: {
    blush: 0.2,
    eL: makePill(9.4, 10, 0.79),
    eR: makePill(9.4, 10, 0.79),
    pL: [94, 97],
    pR: [128, 96],
    xMarks: 0
  },
  running: { blush: 0, eL: FLAT_WEDGE_L, eR: FLAT_WEDGE_R, pL: [100, 99], pR: [132, 97], xMarks: 0 },
  paused: {
    blush: 0,
    eL: makePill(5.0, 13.5, 0.92),
    eR: makePill(5.0, 13.5, 0.92),
    pL: [99, 99],
    pR: [123, 99],
    xMarks: 0
  },
  success: { blush: 0.6, eL: FLAT_SMILE_ARC, eR: FLAT_SMILE_ARC, pL: [94, 97], pR: [128, 95], xMarks: 0 },
  error: { blush: 0, eL: makeOval(1, 1), eR: makeOval(1, 1), pL: [95, 98], pR: [127, 98], xMarks: 1 },
  sleeping: { blush: 0.35, eL: FLAT_SLEEP_ARC, eR: FLAT_SLEEP_ARC, pL: [94, 105], pR: [126, 105], xMarks: 0 }
}

const clamp = (n: number, a = 0, b = 1) => Math.max(a, Math.min(b, n))
const mix = (a: number, b: number, t: number) => a + (b - a) * t
const smooth = (a: number, b: number, x: number) => {
  const u = clamp((x - a) / (b - a))
  return u * u * (3 - 2 * u)
}
const pulse = (t: number, a: number, b: number, c: number, d: number) => smooth(a, b, t) * (1 - smooth(c, d, t))
const waveAt = (t: number, period: number) => Math.sin((t * Math.PI * 2) / period)
const bell = (t: number, a: number, b: number, c: number) => pulse(t, a, b, b, c)
const phase = (t: number, p: number) => t - p * Math.floor(t / p)
const round = (n: number) => +n.toFixed(3)
const blendPoints = (a: readonly number[], b: readonly number[], p: number) => a.map((n, i) => mix(n, b[i], p))

function settle(t: number, rate = 1): number {
  if (t <= 0) return 0
  const z = clamp(0.76 + (GLOBAL_DAMPING - 16) * 0.023, 0.56, 0.985)
  const w = Math.sqrt(GLOBAL_STIFFNESS) * rate
  const h = Math.sqrt(1 - z * z)
  const p = w * t
  if (p * z > 8) return 1
  return 1 - Math.exp(-z * p) * (Math.cos(p * h) + (z * Math.sin(p * h)) / h)
}

function jump(t: number, start: number, duration: number): number {
  const u = clamp((t - start) / duration)
  return 4 * u * (1 - u)
}

function eyelid(t: number): number {
  return pulse(t, 0, 0.055, 0.074, 0.187)
}

function glance(t: number): number {
  const p = phase(t, 8.6)
  return (
    0.87 * pulse(p, 1.22, 1.38, 2.02, 2.27) -
    0.72 * pulse(p, 4.65, 4.81, 5.17, 5.39) +
    0.48 * pulse(p, 5.4, 5.57, 6.04, 6.26)
  )
}

function sweep(t: number): number {
  const p = phase(t, 2.22)
  return (
    -0.92 * pulse(p, 0.045, 0.235, 0.57, 0.78) +
    pulse(p, 0.56, 0.79, 1.23, 1.51) -
    0.35 * pulse(p, 1.34, 1.56, 1.75, 1.96)
  )
}

const STILL_TIME: Record<CherryIpState, number> = {
  idle: 0.2,
  thinking: 0.69,
  searching: 0.92,
  running: 0.43,
  paused: 1,
  success: 0.55,
  error: 1,
  sleeping: 1.7
}

interface Pose {
  x: number
  y: number
  tilt: number
  sx: number
  sy: number
  stretch: number
  tuck: number
  wave: number
  lag: number
  gx: number
  gy: number
  lw: number
  rw: number
  lh: number
  rh: number
  blush: number
  cross: number
  lx: number
  ly: number
  rx: number
  ry: number
  left: readonly number[]
  right: readonly number[]
}

type ScalarPoseKey = Exclude<keyof Pose, 'left' | 'right'>

const SCALAR_KEYS: readonly ScalarPoseKey[] = [
  'x',
  'y',
  'tilt',
  'sx',
  'sy',
  'stretch',
  'tuck',
  'wave',
  'lag',
  'gx',
  'gy',
  'lw',
  'rw',
  'lh',
  'rh',
  'blush',
  'cross',
  'lx',
  'ly',
  'rx',
  'ry'
]
const FAST_KEYS = new Set<ScalarPoseKey>(['gx', 'gy', 'lh', 'rh', 'lw', 'rw', 'lx', 'ly', 'rx', 'ry', 'cross'])

interface RigRuntime {
  shape: CherryIpOutfitId
  state: CherryIpState
  numericSize: number
  trackMouse: boolean
  age: number
  elapsed: number
  idleTime: number
  nextBlink: number
  blinkStart: number
  doubleBlink: boolean
  touch: number
  pop: number
  focusX: number
  focusY: number
  headX: number
  headY: number
  cursorX: number
  cursorY: number
  cursorClientX: number
  cursorClientY: number
  cursorDirty: boolean
  cursorAge: number
  dirty: boolean
  from: Pose | null
  lastPose: Pose | null
}

function computePose(rig: RigRuntime, staticFrame: boolean): Pose {
  const state = rig.state
  const st = FLAT_STATES[state]
  const eyes = BOT_EYES[state]
  const [pace, flex] = SHAPES[rig.shape].personality
  const t = staticFrame ? STILL_TIME[state] : rig.age
  const time = staticFrame ? 0 : rig.elapsed / pace
  const en = staticFrame ? 1 : GLOBAL_ENERGY * (rig.numericSize < 32 ? 0.76 : 1)
  const breath = waveAt(time, 3.85)
  const slow = waveAt(time - 0.17, 3.85)

  let x = 0
  let y = 0
  let angle = 0
  let squash = 0
  let wave = 0
  let lag = 0
  let gx = 0
  let gy = 0
  let lw = 1
  let rw = 1
  let lh = 1
  let rh = 1
  let stretch = st.stretch
  const tuck = st.tuck
  const a = staticFrame ? 99 : rig.touch
  const pop = staticFrame ? 99 : rig.pop

  if (state === 'idle') {
    const u = staticFrame ? 0 : rig.idleTime
    const gaze = glance(u)
    const head = glance(u - 0.105)
    const look = rig.trackMouse && !staticFrame ? 1 - smooth(1.3, 1.94, rig.cursorAge) : 0
    const eyeX = mix(gaze, rig.focusX, look)
    const eyeY = mix(-0.32 * Math.abs(gaze), rig.focusY, look)
    const headX = mix(head, rig.headX, look)
    const headY = mix(0, rig.headY, look)
    gx = eyeX * 10.7
    gy = eyeY * 7.6
    x = headX * 3.5
    y = -1.95 * breath + headY * 1.8
    angle = headX * 4.4 + 0.58 * slow
    squash = -0.012 * breath
    wave = 0.34 * slow + headX * 0.29
    lag = -4.1 * (eyeX - headX)
    const lift = bell(u, 0, 0.12, 0.36)
    gy -= lift * 2
    lh += lift * 0.12
    rh += lift * 0.12
    const dip = bell(a, 0, 0.087, 0.16)
    const flight = jump(a, 0.103, 0.355)
    const land = bell(a, 0.415, 0.48, 0.65)
    const wink = pulse(a, 0.112, 0.197, 0.339, 0.484)
    y += 4 * dip - 11.6 * flight + 3.2 * land
    angle += -3 * dip + 8.2 * flight - 1.7 * land
    squash += 0.088 * dip - 0.051 * flight + 0.064 * land
    gx *= 1 - wink
    gy *= 1 - wink
    lh += 0.16 * wink
    rh *= 1 - 0.86 * wink
    rw += 0.21 * wink
    wave += 0.95 * bell(a, 0.22, 0.39, 0.55) - 0.56 * bell(a, 0.43, 0.56, 0.78)
  } else if (state === 'thinking') {
    const p = phase(t, 3.72)
    const reconsider = pulse(p, 1.34, 1.55, 2.51, 2.77)
    const follow = pulse(p, 1.43, 1.75, 2.61, 2.96)
    const focus = bell(p, 2.9, 3.07, 3.38)
    gx = 5.5 - 11.4 * reconsider
    gy = -3.1 + 1.78 * focus
    y = -1.4 * breath + 2.55 * focus
    angle = 8.9 * follow - 1.8 * focus
    lh -= 0.45 * reconsider
    rh += 1.48 * reconsider
    wave = 0.27 * slow + 0.6 * follow
    lag = 3.1 * follow
    x = -2.8 * follow
  } else if (state === 'searching') {
    const eye = sweep(t)
    const head = sweep(t - 0.096)
    const tail = sweep(t - 0.205)
    gx = eye * 12.4
    gy = -1 - 2.75 * eye
    x = head * 8.3
    y = -2.8 * Math.abs(head) + 0.7 * slow
    angle = 5 * head
    stretch = head * 0.23
    lag = (tail - head) * 9
    squash = 0.038 * Math.abs(eye - head)
    wave = (head - tail) * 0.72 + 0.16 * slow
    const narrow = clamp(Math.abs(eye - head))
    lh = 1.04 - 0.42 * narrow
    rh = lh
    lw = 1 + 0.085 * narrow
    rw = lw
  } else if (state === 'running') {
    const p = phase(t, 1.36)
    const load = bell(p, 0, 0.12, 0.26)
    const dash = pulse(p, 0.13, 0.32, 0.44, 0.79)
    const next = bell(p, 0.72, 0.89, 1.19)
    x = 4.6 * dash + 2.5 * next - 3.3 * load
    y = -3.7 * dash - 2.4 * next + 1.7 * load
    angle = 2.6 * dash + 1.4 * next - 3.25 * load
    stretch += 0.32 * dash + 0.13 * next - 0.31 * load
    squash = 0.043 * load + 0.022 * dash + 0.013 * next - 0.022 * bell(p, 0.49, 0.63, 0.81)
    wave = -0.68 * load + 0.86 * bell(p, 0.25, 0.45, 0.71) + 0.45 * bell(p, 0.78, 1, 1.32)
    lag = -2.8 - 4.9 * dash - 2 * next
    gx = 1.8 * dash
    lh = 1 - 0.15 * load + 0.085 * next
    rh = lh
  } else if (state === 'paused') {
    const brake = bell(t, 0.04, 0.15, 0.34)
    squash = 0.045 * brake
    y = 2.8 * brake
    angle = -1.9 * brake
    wave = -0.42 * brake
  } else if (state === 'success') {
    const pre = bell(t, 0, 0.105, 0.18)
    const leap = jump(t, 0.125, 0.414)
    const impact = bell(t, 0.49, 0.558, 0.68)
    const rebound = jump(t, 0.59, 0.21)
    const rest = bell(t, 0.765, 0.818, 0.965)
    y = 5.4 * pre - 18.5 * leap + 4.4 * impact - 3.1 * rebound + rest
    squash =
      0.105 * pre -
      0.086 * bell(t, 0.119, 0.205, 0.343) +
      0.025 * leap +
      0.093 * impact -
      0.023 * rebound +
      0.013 * rest
    angle = 3.4 * pre - 6.3 * leap + 2.65 * impact - 1.3 * rebound
    wave = -0.46 * pre + 0.98 * bell(t, 0.22, 0.406, 0.58) - 0.79 * impact + 0.32 * rebound
    lag = 6.2 * leap - 3 * impact
    lw = 1 + 0.11 * leap
    rw = lw
    if (t > 1) y -= 0.66 * breath * smooth(1, 1.55, t)
  } else if (state === 'error') {
    const recoil = bell(t, 0.012, 0.126, 0.324)
    const shake =
      waveAt(Math.max(0, t - 0.066), 0.217) *
      Math.exp(-Math.max(0, t - 0.125) * 7.5) *
      smooth(0.02, 0.117, t) *
      (1 - smooth(0.49, 0.65, t))
    x = 5.8 * shake
    angle = 4.2 * shake
    y = -3.1 * recoil
    wave = -0.48 * shake
    squash = -0.045 * recoil
  } else if (state === 'sleeping') {
    const p = phase(t, 4.6)
    const inhale = pulse(p, 0.36, 2.06, 2.19, 4.29)
    const nod = bell(t, 0.13, 0.42, 0.83)
    squash = 0.059 * (0.4 - inhale) + 0.033 * nod
    y = 1.4 - 4.35 * inhale + 2.8 * nod
    angle = -1.8 * nod + 1.5 * inhale
    wave = 0.4 * inhale - 0.19
    gy = 1.3 - 1.3 * inhale
  }

  const enter = bell(pop, 0, 0.108, 0.32)
  y -= 4.8 * enter
  squash -= 0.041 * enter
  wave += 0.59 * bell(pop, 0.08, 0.21, 0.47)

  const delta = clamp(squash * en, -0.14, 0.16)
  return {
    x: x * en,
    y: st.offY + y * en,
    tilt: st.tilt + angle * en,
    sx: st.sx * (1 + delta),
    sy: st.sy / (1 + delta),
    stretch,
    tuck,
    wave: clamp(wave * en * flex, -1.58, 1.58),
    lag: clamp(lag * en, -16, 16),
    gx: gx * clamp(0.63 + 0.37 * en, 0.74, 1.12),
    gy: gy * en,
    lw,
    rw,
    lh,
    rh,
    blush: eyes.blush,
    cross: eyes.xMarks,
    lx: eyes.pL[0],
    ly: eyes.pL[1],
    rx: eyes.pR[0],
    ry: eyes.pR[1],
    left: eyes.eL,
    right: eyes.eR
  }
}

function blendPose(from: Pose, to: Pose, t: number, state: CherryIpState): Pose {
  const speed = state === 'sleeping' ? 0.61 : state === 'paused' ? 1.24 : 1
  const face = clamp(settle(t, speed * 1.66))
  const body = settle(t - 0.035, speed * 1.1)
  const tail = settle(t - 0.075, speed * 0.98)
  const out: Record<string, unknown> = {}
  for (const key of SCALAR_KEYS) {
    const f = FAST_KEYS.has(key) ? face : key === 'lag' || key === 'wave' ? tail : body
    out[key] = mix(from[key], to[key], f)
  }
  out.left = blendPoints(from.left, to.left, face)
  out.right = blendPoints(from.right, to.right, face)
  return out as unknown as Pose
}

function syncExtraGroup(group: SVGGElement, specs: ExtraElementSpec[] | undefined): void {
  if (!specs || specs.length === 0) {
    while (group.firstChild) group.removeChild(group.firstChild)
    return
  }
  while (group.children.length > specs.length) {
    group.removeChild(group.lastChild!)
  }
  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i]
    let node = group.children[i] as SVGElement | undefined
    if (!node || node.tagName.toLowerCase() !== spec.tag) {
      const created = document.createElementNS(SVG_NS, spec.tag)
      if (node) group.replaceChild(created, node)
      else group.appendChild(created)
      node = created
    }
    for (const [key, val] of Object.entries(spec.attrs)) {
      const strVal = String(val)
      if (node.getAttribute(key) !== strVal) {
        node.setAttribute(key, strVal)
      }
    }
  }
}

export interface CherryIpAvatarProps {
  outfit: CherryIpOutfitId
  color?: CherryIpColorId
  state?: CherryIpState
  size?: number | string
  shape?: 'circle' | 'square'
  animated?: boolean
  /** Eyes (and subtle head tilt) smoothly follow the mouse cursor across the window. */
  eyeTrackMouse?: boolean
  className?: string
}

export const CherryIpAvatar = memo(function CherryIpAvatar({
  outfit,
  color = DEFAULT_CHERRY_IP_COLOR,
  state = 'idle',
  size = '100%',
  shape = 'square',
  animated = true,
  eyeTrackMouse = false,
  className
}: CherryIpAvatarProps) {
  const { theme } = useTheme()
  const isDark = theme === ThemeMode.dark
  const safeOutfit: CherryIpOutfitId = SHAPES[outfit] ? outfit : 'sprout'
  const safeColor: CherryIpColorId = CHERRY_IP_COLORS[color] ? color : DEFAULT_CHERRY_IP_COLOR
  const palette = resolvePalette(safeColor, isDark)
  const paletteRef = useRef(palette)
  paletteRef.current = palette
  const numericSize = typeof size === 'number' ? size : 64

  const rootRef = useRef<HTMLSpanElement>(null)
  const spiritGRef = useRef<SVGGElement>(null)
  const extraGRef = useRef<SVGGElement>(null)
  const bodyPathRef = useRef<SVGPathElement>(null)
  const blushLRef = useRef<SVGEllipseElement>(null)
  const blushRRef = useRef<SVGEllipseElement>(null)
  const eyeLRef = useRef<SVGPathElement>(null)
  const eyeRRef = useRef<SVGPathElement>(null)
  const xEyesGRef = useRef<SVGGElement>(null)
  const accentGRef = useRef<SVGGElement>(null)
  const dotARef = useRef<SVGCircleElement>(null)
  const dotBRef = useRef<SVGCircleElement>(null)
  const star0Ref = useRef<SVGPathElement>(null)
  const star1Ref = useRef<SVGPathElement>(null)
  const line0Ref = useRef<SVGPathElement>(null)
  const line1Ref = useRef<SVGPathElement>(null)

  const rigRef = useRef<RigRuntime | null>(null)
  if (!rigRef.current) {
    const startElapsed = eyeTrackMouse || !animated ? 0 : Math.random() * 5
    rigRef.current = {
      shape: safeOutfit,
      state,
      numericSize,
      trackMouse: eyeTrackMouse,
      age: animated ? 0 : STILL_TIME[state],
      elapsed: startElapsed,
      idleTime: eyeTrackMouse || !animated ? 0 : startElapsed,
      nextBlink: eyeTrackMouse ? 1.02 : 1.2 + Math.random() * 3,
      blinkStart: -100,
      doubleBlink: false,
      touch: 90,
      pop: 90,
      focusX: 0,
      focusY: 0,
      headX: 0,
      headY: 0,
      cursorX: 0,
      cursorY: 0,
      cursorClientX: 0,
      cursorClientY: 0,
      cursorDirty: false,
      cursorAge: 10,
      dirty: true,
      from: null,
      lastPose: null
    }
  }

  rigRef.current.numericSize = numericSize
  rigRef.current.trackMouse = eyeTrackMouse

  // Sync initial / shape-changed / color-changed silhouette details synchronously before paint.
  useLayoutEffect(() => {
    const rig = rigRef.current
    if (!rig || !extraGRef.current) return
    rig.dirty = true
    const def = SHAPES[safeOutfit]
    const pose = computePose(rig, !animated)
    syncExtraGroup(extraGRef.current, def.extra?.(paletteRef.current, pose.wave, pose.stretch, pose.lag, pose.tuck))
  }, [safeOutfit, safeColor, isDark, animated])

  // Smoothly pop when switching shapes.
  useEffect(() => {
    const rig = rigRef.current
    if (!rig || rig.shape === safeOutfit) return
    rig.shape = safeOutfit
    rig.pop = 0
    rig.touch = 90
    rig.dirty = true
  }, [safeOutfit])

  // Blend into new task states using closed-form spring transition.
  useEffect(() => {
    const rig = rigRef.current
    if (!rig || rig.state === state) return
    const old = rig.state
    rig.state = state
    rig.from = animated ? rig.lastPose : null
    rig.age = 0
    rig.touch = 90
    rig.blinkStart = -100
    rig.dirty = true
    if (state === 'idle') {
      rig.idleTime = rig.trackMouse ? 0 : Math.random() * 8.6
      rig.nextBlink = rig.elapsed + (old === 'sleeping' ? 0.32 : 0.94) + Math.random() * (rig.trackMouse ? 0.42 : 2.95)
    } else {
      rig.nextBlink = rig.elapsed + 1.75 + Math.random() * 1.6
    }
  }, [state, animated])

  // Cursor gaze tracking: record raw coordinates passively; layout read is deferred to at most once per rAF.
  useEffect(() => {
    const rig = rigRef.current
    if (!eyeTrackMouse || !animated) {
      if (rig) {
        rig.cursorAge = 10
        rig.cursorDirty = false
      }
      return
    }

    const recordClientPos = (clientX: number, clientY: number) => {
      const r = rigRef.current
      if (!r) return
      r.cursorClientX = clientX
      r.cursorClientY = clientY
      r.cursorDirty = true
    }

    const handlePointerMove = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return
      recordClientPos(event.clientX, event.clientY)
    }
    const handleMouseMove = (event: MouseEvent) => recordClientPos(event.clientX, event.clientY)
    const handleRelease = () => {
      const r = rigRef.current
      if (!r) return
      r.cursorAge = 10
      r.cursorDirty = false
    }

    window.addEventListener('pointermove', handlePointerMove, { passive: true })
    window.addEventListener('mousemove', handleMouseMove, { passive: true })
    document.addEventListener('pointerleave', handleRelease)
    window.addEventListener('blur', handleRelease)
    return () => {
      window.removeEventListener('pointermove', handlePointerMove)
      window.removeEventListener('mousemove', handleMouseMove)
      document.removeEventListener('pointerleave', handleRelease)
      window.removeEventListener('blur', handleRelease)
    }
  }, [eyeTrackMouse, animated])

  // Animation loop driven by requestAnimationFrame when animated=true.
  useEffect(() => {
    const paint = (rig: RigRuntime, fixed: boolean) => {
      const key = rig.state
      const st = FLAT_STATES[key]
      const t = fixed ? STILL_TIME[key] : rig.age
      let pose = computePose(rig, fixed)
      if (rig.from && !fixed && rig.age < 1.4) {
        pose = blendPose(rig.from, pose, rig.age, key)
      } else {
        rig.from = null
      }
      rig.lastPose = pose

      const canBlink = !fixed && st.canBlink && rig.touch > 0.66
      if (canBlink && rig.elapsed >= rig.nextBlink) {
        rig.blinkStart = rig.elapsed
        rig.doubleBlink = key === 'idle' && Math.random() < 0.18
        rig.nextBlink = rig.elapsed + 2.72 + Math.random() * 2.38
      }
      const bt = rig.elapsed - rig.blinkStart
      const close = canBlink ? Math.max(eyelid(bt), rig.doubleBlink ? eyelid(bt - 0.268) : 0) : 0

      const def = SHAPES[rig.shape]
      const [offsetX, offsetY] = def.eyeOffset
      const { x, y, tilt, sx, sy, stretch, wave, lag, tuck, gx, gy } = pose

      bodyPathRef.current?.setAttribute('d', def.path(wave, stretch, lag, tuck))
      if (extraGRef.current) {
        syncExtraGroup(extraGRef.current, def.extra?.(paletteRef.current, wave, stretch, lag, tuck))
      }

      const cross = clamp(pose.cross)
      const eyeOp = 1 - smooth(0.04, 0.79, cross)
      if (xEyesGRef.current) {
        xEyesGRef.current.setAttribute('opacity', String(round(smooth(0.18, 0.97, cross))))
        const xSize = round(0.54 + 0.46 * cross)
        xEyesGRef.current.setAttribute(
          'transform',
          `translate(${111 + offsetX} ${98 + offsetY}) scale(${xSize}) translate(-111 -98)`
        )
      }

      const lid = Math.max(0.11, 1 - close * 0.89)
      const shiftX = offsetX + gx
      const shiftY = offsetY + gy + 1.05 * close
      eyeLRef.current?.setAttribute('opacity', String(round(eyeOp)))
      eyeRRef.current?.setAttribute('opacity', String(round(eyeOp)))
      eyeLRef.current?.setAttribute(
        'd',
        pathFrom24(
          pose.left,
          pose.lx + shiftX,
          pose.ly + shiftY,
          pose.lw * (1 + close * 0.1),
          Math.max(0.1, pose.lh * lid)
        )
      )
      eyeRRef.current?.setAttribute(
        'd',
        pathFrom24(
          pose.right,
          pose.rx + shiftX,
          pose.ry + shiftY,
          pose.rw * (1 + close * 0.1),
          Math.max(0.1, pose.rh * lid)
        )
      )

      blushLRef.current?.setAttribute('cx', String(round(79 + offsetX + gx * 0.47)))
      blushRRef.current?.setAttribute('cx', String(round(143 + offsetX + gx * 0.47)))
      blushLRef.current?.setAttribute('cy', String(round(114 + offsetY + gy * 0.35)))
      blushRRef.current?.setAttribute('cy', String(round(112 + offsetY + gy * 0.35)))
      const blush = String(round(clamp(pose.blush + 0.12 * bell(rig.touch, 0.07, 0.26, 0.53))))
      blushLRef.current?.setAttribute('opacity', blush)
      blushRRef.current?.setAttribute('opacity', blush)

      spiritGRef.current?.setAttribute(
        'transform',
        `translate(${round(100 + x)} ${round(106 + y)}) rotate(${round(tilt)}) scale(${sx.toFixed(4)} ${sy.toFixed(4)}) translate(-100 -106)`
      )

      // Micro-accents (dots, glints, speed lines) only when large enough & in active states.
      const tiny = rig.numericSize < 48
      const showAccents = !tiny && (key === 'thinking' || key === 'running' || (key === 'success' && t < 0.84))
      accentGRef.current?.setAttribute('opacity', showAccents ? '1' : '0')
      if (showAccents) {
        const thinking = key === 'thinking'
        const running = key === 'running'
        const win = key === 'success'
        const cycle = phase(t, 3.72)
        const dots = [dotARef.current, dotBRef.current]
        const stars = [star0Ref.current, star1Ref.current]
        const lines = [line0Ref.current, line1Ref.current]
        const narrow = rig.shape === 'whale' || rig.shape === 'orbit' || rig.shape === 'fox' || rig.shape === 'spirit'

        for (let i = 0; i < 2; i += 1) {
          const dot = dots[i]
          const a = thinking ? pulse(cycle, 0.18 + 0.19 * i, 0.36 + 0.19 * i, 1.04 + 0.08 * i, 1.37 + 0.09 * i) : 0
          dot?.setAttribute('opacity', String(round(a)))
          if (a && dot) {
            dot.setAttribute(
              'transform',
              `translate(${159 + i * 12} ${round(51 - i * 13 + (1 - a) * 5)}) scale(${round(0.64 + 0.36 * a)})`
            )
          }

          const star = stars[i]
          const sdt = t - (i ? 0.31 : 0.19)
          const k = win ? pulse(sdt, 0, 0.14, 0.19, 0.52) : 0
          star?.setAttribute('opacity', String(round(k)))
          if (k && star) {
            const advance = smooth(0, 0.55, sdt)
            const sxPos = i ? 34 - advance * 9 : 164 + advance * 11
            const syPos = (i ? 57 : 50) - advance * 18
            star.setAttribute(
              'transform',
              `translate(${round(sxPos)} ${round(syPos)}) rotate(${round(-16 + advance * 41)}) scale(${round(k * (i ? 0.69 : 1.04))})`
            )
          }

          const dash = lines[i]
          const dPhase = phase(t, 1.36) - 0.17 - 0.105 * i
          const on = running ? pulse(dPhase, 0, 0.085, 0.188, 0.365) : 0
          dash?.setAttribute('opacity', String(round(on * 0.88)))
          if (on && dash) {
            const tip = (narrow ? 21 : 33) - 11 * smooth(0, 0.38, dPhase)
            const span = (i ? 10 : 15) * on
            dash.setAttribute('d', `M${round(Math.max(3, tip - span))} ${105 + i * 14} L${round(tip)} ${103 + i * 14}`)
          }
        }
      }
    }

    const prefersReducedMotion =
      typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

    if (!animated || prefersReducedMotion) {
      if (rigRef.current) paint(rigRef.current, true)
      return
    }

    let rafId = 0
    let last = performance.now()
    let inViewport = true
    let pageVisible = typeof document === 'undefined' ? true : !document.hidden

    const stopLoop = () => {
      if (rafId) {
        cancelAnimationFrame(rafId)
        rafId = 0
      }
    }

    const tick = (now: number) => {
      rafId = 0
      const rig = rigRef.current
      if (!rig || !inViewport || !pageVisible) return

      const dt = Math.min((now - last) / 1000, 0.05)
      last = now
      rig.age += dt
      rig.elapsed += dt
      rig.touch += dt
      rig.pop += dt
      rig.cursorAge += dt
      if (rig.state === 'idle') rig.idleTime += dt

      if (rig.trackMouse) {
        if (rig.cursorDirty) {
          rig.cursorDirty = false
          const el = rootRef.current
          if (el) {
            const rect = el.getBoundingClientRect()
            if (rect.width > 0 && rect.height > 0) {
              const dx = rig.cursorClientX - rect.left - rect.width / 2
              const dy = rig.cursorClientY - rect.top - rect.height / 2
              const distance = Math.sqrt(dx * dx + dy * dy + Math.pow(Math.max(55, rect.width * 0.48), 2))
              rig.cursorX = dx / distance
              rig.cursorY = dy / distance
              rig.cursorAge = 0
            }
          }
        }
        const first = 1 - Math.exp(-24 * dt)
        const follow = 1 - Math.exp(-9.4 * dt)
        rig.focusX += first * (rig.cursorX - rig.focusX)
        rig.focusY += first * (rig.cursorY - rig.focusY)
        rig.headX += follow * (rig.focusX - rig.headX)
        rig.headY += follow * (rig.focusY - rig.headY)
      }

      // Skip DOM writes once settled in stationary terminal states (paused / error).
      const isSettledStationary =
        !rig.dirty && rig.age > 1.42 && rig.pop > 0.65 && (rig.state === 'paused' || rig.state === 'error')
      if (!isSettledStationary) {
        rig.dirty = false
        paint(rig, false)
      }

      rafId = requestAnimationFrame(tick)
    }

    const startLoop = () => {
      if (rafId || !inViewport || !pageVisible) return
      last = performance.now()
      rafId = requestAnimationFrame(tick)
    }

    const handleVisibilityChange = () => {
      pageVisible = !document.hidden
      if (pageVisible) startLoop()
      else stopLoop()
    }
    document.addEventListener('visibilitychange', handleVisibilityChange)

    let observer: IntersectionObserver | undefined
    const rootEl = rootRef.current
    if (rootEl && typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(
        (entries) => {
          const entry = entries[0]
          if (!entry) return
          inViewport = entry.isIntersecting
          if (inViewport) startLoop()
          else stopLoop()
        },
        { threshold: 0.01 }
      )
      observer.observe(rootEl)
    }

    startLoop()
    return () => {
      stopLoop()
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      observer?.disconnect()
    }
  }, [animated])

  // Compute deterministic initial frame so static/SSR/test renders are immediately complete.
  const def = SHAPES[safeOutfit]
  const [offsetX, offsetY] = def.eyeOffset
  const initPose = computePose(rigRef.current, true)
  const initBodyD = def.path(initPose.wave, initPose.stretch, initPose.lag, initPose.tuck)
  const initCross = clamp(initPose.cross)
  const initEyeOp = round(1 - smooth(0.04, 0.79, initCross))
  const initXOp = round(smooth(0.18, 0.97, initCross))
  const initXSize = round(0.54 + 0.46 * initCross)
  const initEyeLD = pathFrom24(
    initPose.left,
    initPose.lx + offsetX + initPose.gx,
    initPose.ly + offsetY + initPose.gy,
    initPose.lw,
    initPose.lh
  )
  const initEyeRD = pathFrom24(
    initPose.right,
    initPose.rx + offsetX + initPose.gx,
    initPose.ry + offsetY + initPose.gy,
    initPose.rw,
    initPose.rh
  )

  return (
    <span
      ref={rootRef}
      data-cherry-ip-outfit={safeOutfit}
      data-cherry-ip-color={safeColor}
      data-cherry-ip-state={state}
      style={{ width: size, height: size }}
      className={cn(
        'inline-flex shrink-0 items-center justify-center overflow-visible select-none',
        shape === 'circle' ? 'rounded-full' : 'rounded-[24%]',
        className
      )}>
      <svg
        viewBox="8 14 184 172"
        style={{ width: '100%', height: '100%' }}
        className="block overflow-visible"
        aria-hidden="true">
        <g
          ref={spiritGRef}
          transform={`translate(${round(100 + initPose.x)} ${round(106 + initPose.y)}) rotate(${round(initPose.tilt)}) scale(${initPose.sx.toFixed(4)} ${initPose.sy.toFixed(4)}) translate(-100 -106)`}>
          <g key={safeOutfit} ref={extraGRef} />
          <path ref={bodyPathRef} d={initBodyD} fill={palette.body} />
          <ellipse
            ref={blushLRef}
            cx={round(79 + offsetX + initPose.gx * 0.47)}
            cy={round(114 + offsetY + initPose.gy * 0.35)}
            rx={8.5}
            ry={4.8}
            fill={palette.blush}
            opacity={round(initPose.blush)}
          />
          <ellipse
            ref={blushRRef}
            cx={round(143 + offsetX + initPose.gx * 0.47)}
            cy={round(112 + offsetY + initPose.gy * 0.35)}
            rx={8.5}
            ry={4.8}
            fill={palette.blush}
            opacity={round(initPose.blush)}
          />
          <path ref={eyeLRef} d={initEyeLD} fill={palette.eye} opacity={initEyeOp} />
          <path ref={eyeRRef} d={initEyeRD} fill={palette.eye} opacity={initEyeOp} />
          <g
            ref={xEyesGRef}
            opacity={initXOp}
            transform={`translate(${111 + offsetX} ${98 + offsetY}) scale(${initXSize}) translate(-111 -98)`}>
            <path
              d="M 86 90 L 104 108 M 104 90 L 86 108"
              fill="none"
              stroke={palette.eye}
              strokeWidth={6}
              strokeLinecap="round"
            />
            <path
              d="M 118 89 L 136 107 M 136 89 L 118 107"
              fill="none"
              stroke={palette.eye}
              strokeWidth={6}
              strokeLinecap="round"
            />
          </g>
        </g>

        {/* Action micro-accents */}
        <g ref={accentGRef} aria-hidden="true" opacity={0}>
          <circle ref={dotARef} r={3.6} fill={palette.prop} opacity={0} />
          <circle ref={dotBRef} r={5.3} fill={palette.prop} opacity={0} />
          <path ref={star0Ref} d="M0 -11 Q1 -1 10 0 Q1 1 0 11 Q-1 1 -10 0 Q-1 -1 0 -11Z" fill="#FFB62E" opacity={0} />
          <path ref={star1Ref} d="M0 -11 Q1 -1 10 0 Q1 1 0 11 Q-1 1 -10 0 Q-1 -1 0 -11Z" fill="#FFB62E" opacity={0} />
          <path ref={line0Ref} stroke={palette.prop} strokeWidth={4.2} strokeLinecap="round" fill="none" opacity={0} />
          <path ref={line1Ref} stroke={palette.prop} strokeWidth={4.2} strokeLinecap="round" fill="none" opacity={0} />
        </g>
      </svg>
    </span>
  )
})
