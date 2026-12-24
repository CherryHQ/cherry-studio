import type { CherryIpOutfitId, CherryIpState, ResolvedCherryIpPalette } from './presets'

export const CHERRY_IP_VIEWBOX = '8 14 184 172' as const

export const CHERRY_IP_X_EYE_LEFT_PATH = 'M 86 90 L 104 108 M 104 90 L 86 108'
export const CHERRY_IP_X_EYE_RIGHT_PATH = 'M 118 89 L 136 107 M 136 89 L 118 107'
export const CHERRY_IP_STAR_PATH = 'M0 -11 Q1 -1 10 0 Q1 1 0 11 Q-1 1 -10 0 Q-1 -1 0 -11Z'

export function makeOval(rx: number, ry: number): number[] {
  const k = 0.55228
  const kx = rx * k
  const ky = ry * k
  return [0, -ry, kx, -ry, rx, -ky, rx, 0, rx, ky, kx, ry, 0, ry, -kx, ry, -rx, ky, -rx, 0, -rx, -ky, -kx, -ry]
}

export function makePill(rx: number, ry: number, sq = 0.88): number[] {
  const kx = rx * sq
  const ky = ry * sq
  return [0, -ry, kx, -ry, rx, -ky, rx, 0, rx, ky, kx, ry, 0, ry, -kx, ry, -rx, ky, -rx, 0, -rx, -ky, -kx, -ry]
}

export function pathFrom24(p: readonly number[], ox = 0, oy = 0, sx = 1, sy = 1): string {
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

/**
 * Platform-neutral 2D transform specification.
 *
 * Composition order (equivalent to SVG / Canvas / Skia matrix multiplication):
 * `translate(pivotX + tx, pivotY + ty) * rotate(rotate deg) * scale(sx, sy) * translate(-pivotX, -pivotY)`
 * where omitted translation/pivot/rotation default to `0` and omitted scale defaults to `1`.
 */
export interface CherryIpTransform {
  tx?: number
  ty?: number
  rotate?: number
  pivotX?: number
  pivotY?: number
  sx?: number
  sy?: number
}

/** Platform-neutral vector styling fields (camelCase, no DOM kebab-case keys). */
export interface ExtraElementStyle {
  fill?: string
  stroke?: string
  strokeWidth?: number
  strokeLinecap?: 'butt' | 'round' | 'square'
  opacity?: number
}

export type ExtraElementSpec =
  | {
      tag: 'path'
      d: string
      style: ExtraElementStyle
      transform?: CherryIpTransform
    }
  | {
      tag: 'rect'
      x: number
      y: number
      width: number
      height: number
      rx?: number
      style: ExtraElementStyle
      transform?: CherryIpTransform
    }
  | {
      tag: 'line'
      x1: number
      y1: number
      x2: number
      y2: number
      style: ExtraElementStyle
      transform?: CherryIpTransform
    }
  | {
      tag: 'circle'
      cx: number
      cy: number
      r: number
      style: ExtraElementStyle
      transform?: CherryIpTransform
    }

export interface ShapeSpec {
  eyeOffset: readonly [number, number]
  personality: readonly [number, number]
  /** Shapes with wider left-side silhouettes (tails/rings) shift running speed lines outward. */
  narrow?: boolean
  path: (wave: number, stretch: number, lag: number, tuck: number) => string
  extra?: (pal: ResolvedCherryIpPalette, wave: number, stretch: number, lag: number, tuck: number) => ExtraElementSpec[]
}

const round1 = (n: number) => Number(n.toFixed(1))

export const CHERRY_IP_SHAPES: Record<CherryIpOutfitId, ShapeSpec> = {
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
          d,
          style: { fill: pal.body },
          transform: { tx: shift, ty: tuck * 4, rotate: bend, pivotX: 100, pivotY: 64 }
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
    narrow: true,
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
          d: 'M38 119 Q39 108 32 104 C18 100 12 87 14 76 Q15 72 19 73 Q32 75 38 87 Q43 74 55 71 Q59 70 59 75 C60 91 50 101 44 103 Q41 107 48 118Z',
          style: { fill: pal.body },
          transform: { tx: 0, ty: dy, rotate: wave * 8 + stretch * 9, pivotX: 41, pivotY: 116 }
        },
        {
          tag: 'path',
          d: 'M104 47C93 46 81 42 83 34C85 26 98 30 104 47Z',
          style: { fill: pal.prop },
          transform: { tx: stretch * 6, ty: y + 3 * tuck }
        },
        {
          tag: 'path',
          d: 'M112 46C111 27 126 17 132 26C138 35 126 41 112 46Z',
          style: { fill: pal.prop },
          transform: { tx: stretch * 6, ty: -y + 3 * tuck }
        }
      ]
    }
  },
  orbit: {
    eyeOffset: [-13, -4],
    personality: [1.23, 0.85],
    narrow: true,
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
          d,
          style: { fill: 'none', stroke: pal.body, strokeWidth: 9.5, strokeLinecap: 'round' }
        }
      ]
    }
  },
  spirit: {
    eyeOffset: [0, 0],
    personality: [1, 1.14],
    narrow: true,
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
      const bob = round1(wave * 2.8)
      const ant = round1(tailLag * 0.7 + wave * 3.5)
      const spin: CherryIpTransform = { rotate: ant, pivotX: 100, pivotY: 52 }
      return [
        { tag: 'rect', x: 26, y: 88 + bob, width: 12, height: 32, rx: 6, style: { fill: pal.body, opacity: 0.88 } },
        { tag: 'rect', x: 162, y: 88 - bob, width: 12, height: 32, rx: 6, style: { fill: pal.body, opacity: 0.88 } },
        {
          tag: 'line',
          x1: 100,
          y1: 52,
          x2: 100,
          y2: 36,
          style: { stroke: pal.body, strokeWidth: 5.5, strokeLinecap: 'round' },
          transform: spin
        },
        { tag: 'circle', cx: 100, cy: 32, r: 6.5, style: { fill: pal.prop }, transform: spin }
      ]
    }
  },
  fox: {
    eyeOffset: [-12, 10],
    personality: [0.91, 1.27],
    narrow: true,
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
      const wag = round1(tailLag * 0.9 + wave * 6)
      return [
        {
          tag: 'path',
          d: 'M 48 136 C 18 138, 12 108, 30 96 C 36 112, 46 122, 54 128 Z',
          style: { fill: pal.body, opacity: 0.86 },
          transform: { rotate: wag, pivotX: 50, pivotY: 134 }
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

export interface FlatStateSpec {
  sx: number
  sy: number
  tilt: number
  offY: number
  stretch: number
  tuck: number
  canBlink: boolean
}

export const FLAT_STATES: Record<CherryIpState, FlatStateSpec> = {
  idle: { sx: 1, sy: 1, tilt: 0, offY: 0, stretch: 0, tuck: 0, canBlink: true },
  thinking: { sx: 0.989, sy: 1.014, tilt: -6.7, offY: -2.7, stretch: -0.12, tuck: 0.12, canBlink: true },
  searching: { sx: 1.012, sy: 0.991, tilt: 0, offY: -1.6, stretch: 0, tuck: 0, canBlink: true },
  running: { sx: 1.055, sy: 0.963, tilt: 7, offY: -1, stretch: 0.55, tuck: 0, canBlink: false },
  paused: { sx: 0.986, sy: 1.01, tilt: 0, offY: 2.8, stretch: 0, tuck: 0.72, canBlink: false },
  success: { sx: 1.012, sy: 0.995, tilt: -1, offY: 0, stretch: 0, tuck: 0.04, canBlink: false },
  error: { sx: 1.012, sy: 0.992, tilt: 6.5, offY: 3, stretch: -0.12, tuck: 0.24, canBlink: false },
  sleeping: { sx: 1.051, sy: 0.94, tilt: -4.4, offY: 5, stretch: -0.1, tuck: 0.67, canBlink: false }
}

export interface BotEyeSpec {
  blush: number
  eL: readonly number[]
  eR: readonly number[]
  pL: readonly [number, number]
  pR: readonly [number, number]
  xMarks: number
}

export const BOT_EYES: Record<CherryIpState, BotEyeSpec> = {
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
