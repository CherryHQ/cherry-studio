import { memo, type ReactNode, useEffect, useRef } from 'react'

import { cn } from '@cherrystudio/ui/lib/utils'
import { CHERRY_IP_OUTFIT_IDS, type CherryIpOutfitId } from '@shared/avatar/cherryIpPresets'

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
  // Tech & Internet Professions
  pm: { id: 'pm', nameZh: '产品经理', nameEn: 'PM', tagZh: '挂绳工牌 · 休闲西装领', tagEn: 'Lanyard badge & blazer' },
  designer: {
    id: 'designer',
    nameZh: 'UI 设计师',
    nameEn: 'Designer',
    tagZh: '极简黑高领 · 触控笔',
    tagEn: 'Turtleneck & stylus'
  },
  ailab: {
    id: 'ailab',
    nameZh: 'AI 研究员',
    nameEn: 'AI Lab',
    tagZh: '额头护目镜 · 实验白褂',
    tagEn: 'Goggles & lab coat'
  },
  analyst: {
    id: 'analyst',
    nameZh: '数据分析',
    nameEn: 'Analyst',
    tagZh: '金丝圆镜 · 衬衫领带',
    tagEn: 'Round glasses & tie'
  },
  growth: {
    id: 'growth',
    nameZh: '运营增长',
    nameEn: 'Growth',
    tagZh: '活力橙棒球帽 · 潮领',
    tagEn: 'Orange cap & collar'
  },
  qa: { id: 'qa', nameZh: '测试工程师', nameEn: 'QA', tagZh: '警戒发带 · 绿色对勾', tagEn: 'Caution band & check' },
  secops: {
    id: 'secops',
    nameZh: '运维安全',
    nameEn: 'SecOps',
    tagZh: '安全盾牌帽 · 战术立领',
    tagEn: 'Shield cap & zip collar'
  },
  creator: {
    id: 'creator',
    nameZh: '自媒体博主',
    nameEn: 'Creator',
    tagZh: '主播麦 · 撞色潮卫衣',
    tagEn: 'Streamer mic & hoodie'
  },
  support: {
    id: 'support',
    nameZh: '智能客服',
    nameEn: 'Support',
    tagZh: '天蓝耳麦 · 温柔领结',
    tagEn: 'Headset & ribbon bow'
  },
  founder: {
    id: 'founder',
    nameZh: '创业者',
    nameEn: 'Founder',
    tagZh: '深灰西装 · 红领带口袋巾',
    tagEn: 'Suit & red tie'
  },
  // Enterprise & Cross-Industry Roles
  legal: { id: 'legal', nameZh: '法务', nameEn: 'Legal', tagZh: '黑法袍白双领 · 金天平', tagEn: 'Robe & scales pin' },
  hr: { id: 'hr', nameZh: '招聘 HR', nameEn: 'Recruiter', tagZh: '柔紫西装 · 丝巾绿徽章', tagEn: 'Blazer & silk bow' },
  procurement: {
    id: 'procurement',
    nameZh: '采购',
    nameEn: 'Procurement',
    tagZh: '工装马甲 · 橙色清单标',
    tagEn: 'Utility vest & clipboard'
  },
  finance: {
    id: 'finance',
    nameZh: '财务',
    nameEn: 'Finance',
    tagZh: '墨绿马甲 · 半框镜金夹',
    tagEn: 'Emerald vest & browline'
  },
  sales: {
    id: 'sales',
    nameZh: '销售 BD',
    nameEn: 'Sales',
    tagZh: '宝蓝西装 · 金领带星章',
    tagEn: 'Blue suit & gold tie'
  },
  doctor: {
    id: 'doctor',
    nameZh: '医疗健康',
    nameEn: 'Doctor',
    tagZh: '白大褂 · 挂脖听诊器',
    tagEn: 'Lab coat & stethoscope'
  },
  // Classic & Fun Outfits
  coder: { id: 'coder', nameZh: '极客', nameEn: 'Coder', tagZh: '粗框眼镜 · 卫衣抽绳', tagEn: 'Glasses & hoodie' },
  none: { id: 'none', nameZh: '原版素体', nameEn: 'Classic', tagZh: '纯净樱桃造型', tagEn: 'Classic cherry' },
  astro: { id: 'astro', nameZh: '宇航员', nameEn: 'Astro', tagZh: '太空头盔 · 宇航领环', tagEn: 'Space helmet' },
  artist: { id: 'artist', nameZh: '画家', nameEn: 'Artist', tagZh: '鹅黄贝雷帽 · 领巾', tagEn: 'Beret & scarf' },
  chef: { id: 'chef', nameZh: '大厨', nameEn: 'Chef', tagZh: '白高帽 · 小领结', tagEn: 'Toque & bow tie' },
  wizard: { id: 'wizard', nameZh: '魔法师', nameEn: 'Mage', tagZh: '星空巫师帽 · 披风', tagEn: 'Wizard hat & cape' },
  detective: {
    id: 'detective',
    nameZh: '侦探',
    nameEn: 'Sherlock',
    tagZh: '卡其猎鹿帽 · 翻领',
    tagEn: 'Deerstalker cap'
  },
  pirate: { id: 'pirate', nameZh: '海盗', nameEn: 'Pirate', tagZh: '船长帽 · 红领巾', tagEn: 'Captain hat' },
  royal: { id: 'royal', nameZh: '小国王', nameEn: 'Royal', tagZh: '三尖皇冠 · 绒边披风', tagEn: 'Crown & cape' },
  ninja: { id: 'ninja', nameZh: '忍者', nameEn: 'Ninja', tagZh: '银牌护额 · 飘带', tagEn: 'Headband & ribbon' },
  music: { id: 'music', nameZh: '音乐人', nameEn: 'Music', tagZh: '头戴耳机 · 薄荷耳罩', tagEn: 'Headphones' },
  cool: { id: 'cool', nameZh: '潮酷墨镜', nameEn: 'Cool', tagZh: '半透墨镜 · 金链', tagEn: 'Shades & chain' },
  kitty: { id: 'kitty', nameZh: '小猫咪', nameEn: 'Kitty', tagZh: '猫耳发箍 · 小铃铛', tagEn: 'Cat ears & bell' },
  frog: { id: 'frog', nameZh: '小青蛙', nameEn: 'Frog', tagZh: '青蛙眼罩 · 绿围嘴', tagEn: 'Frog headband' },
  bot: { id: 'bot', nameZh: '机器人', nameEn: 'Bot', tagZh: '信号天线 · 科技领', tagEn: 'Antenna & LEDs' },
  imp: { id: 'imp', nameZh: '小恶魔', nameEn: 'Imp', tagZh: '尖尖恶魔角 · 蝙蝠领', tagEn: 'Horns & bat collar' }
}

export function pickRandomCherryIpOutfit(current?: CherryIpOutfitId): CherryIpOutfitId {
  const pool = CHERRY_IP_OUTFIT_IDS.filter((id) => id !== current)
  return pool[Math.floor(Math.random() * pool.length)]
}

// =========================================================================
// 1. Unified 4-Segment Closed Cubic Bezier Geometry Engine (Classic Flat)
// =========================================================================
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

function pathFrom24(p: number[], ox = 0, oy = 0, sx = 1, sy = 1): string {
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

const CLASSIC_BODY = [
  100, 74, 122, 58, 156, 76, 156, 114, 156, 148, 126, 164, 100, 158, 74, 164, 44, 148, 44, 114, 44, 76, 78, 58
]

function deformBody(sx: number, sy: number, skewX = 0, liftBottom = 0): number[] {
  const out: number[] = []
  for (let i = 0; i < CLASSIC_BODY.length; i += 2) {
    const dx = CLASSIC_BODY[i] - 100
    const dy = CLASSIC_BODY[i + 1] - 114
    out.push(100 + dx * sx + dy * skewX, 114 + dy * sy + (dy > 0 ? liftBottom : 0))
  }
  return out
}

// =========================================================================
// 2. Eight Task-Progress Morph States (from cherryIP/index.html)
// =========================================================================
interface MorphStateSpec {
  sx: number
  sy: number
  skewX: number
  lift: number
  tilt: number
  offsetY: number
  eyeLPos: [number, number]
  eyeRPos: [number, number]
  eyeL: number[]
  eyeR: number[]
  blush: number
  xMarks: number
  blink: boolean
}

const SMILE_ARC = [
  0, -9, 7.5, -9, 13.5, -2.5, 11.5, 3.5, 10, 6.5, 5.5, -2.2, 0, -2.2, -5.5, -2.2, -10, 6.5, -11.5, 3.5, -13.5, -2.5,
  -7.5, -9
]
const WEDGE_L = [
  2, -3, 8, 0, 13, 4, 11.5, 7, 8.5, 10.5, -2, 10, -7, 5, -12, 0, -11.5, -6, -8.5, -7.5, -5.5, -8.5, -2, -5.5
]
const WEDGE_R = [
  -2, -3, 2, -5.5, 5.5, -8.5, 8.5, -7.5, 11.5, -6, 12, 0, 7, 5, 2, 10, -8.5, 10.5, -11.5, 7, -13, 4, -8, 0
]

// Cute Bot digital eyes ("萌宠电眼"): rounded-square glowing eyes, O — thinking wink, X X error eyes & rosy blush.
const MORPH_STATES: Record<CherryIpState, MorphStateSpec> = {
  idle: {
    sx: 1.03,
    sy: 0.98,
    skewX: 0,
    lift: 0,
    tilt: 0,
    offsetY: 0,
    eyeLPos: [82, 115],
    eyeRPos: [118, 115],
    eyeL: makePill(8.2, 10.6, 0.94),
    eyeR: makePill(8.2, 10.6, 0.94),
    blush: 0.3,
    xMarks: 0,
    blink: true
  },
  thinking: {
    sx: 0.99,
    sy: 1.03,
    skewX: -0.05,
    lift: 0,
    tilt: -8,
    offsetY: -3,
    eyeLPos: [88, 110],
    eyeRPos: [119, 108],
    eyeL: makePill(8.8, 11.2, 0.92),
    eyeR: makePill(9.5, 3.6, 0.9),
    blush: 0.2,
    xMarks: 0,
    blink: true
  },
  searching: {
    sx: 1.01,
    sy: 1.0,
    skewX: 0,
    lift: 0,
    tilt: 2,
    offsetY: -2,
    eyeLPos: [83, 113],
    eyeRPos: [117, 113],
    eyeL: makePill(9.4, 8.2, 0.94),
    eyeR: makePill(9.4, 8.2, 0.94),
    blush: 0.2,
    xMarks: 0,
    blink: true
  },
  running: {
    sx: 1.05,
    sy: 0.96,
    skewX: -0.09,
    lift: -2,
    tilt: 10,
    offsetY: -2,
    eyeLPos: [99, 115],
    eyeRPos: [128, 113],
    eyeL: WEDGE_L,
    eyeR: WEDGE_R,
    blush: 0,
    xMarks: 0,
    blink: false
  },
  paused: {
    sx: 0.97,
    sy: 1.02,
    skewX: 0,
    lift: 0,
    tilt: 0,
    offsetY: 1,
    eyeLPos: [88, 117],
    eyeRPos: [112, 117],
    eyeL: makePill(4.6, 12.6, 0.92),
    eyeR: makePill(4.6, 12.6, 0.92),
    blush: 0,
    xMarks: 0,
    blink: false
  },
  success: {
    sx: 1.06,
    sy: 0.95,
    skewX: 0,
    lift: -3,
    tilt: -3,
    offsetY: -6,
    eyeLPos: [82, 113],
    eyeRPos: [118, 113],
    eyeL: SMILE_ARC,
    eyeR: SMILE_ARC,
    blush: 0.55,
    xMarks: 0,
    blink: false
  },
  error: {
    sx: 1.02,
    sy: 0.98,
    skewX: 0.06,
    lift: 2,
    tilt: 11,
    offsetY: 4,
    eyeLPos: [84, 116],
    eyeRPos: [116, 116],
    eyeL: makeOval(1, 1),
    eyeR: makeOval(1, 1),
    blush: 0,
    xMarks: 1,
    blink: false
  },
  sleeping: {
    sx: 1.08,
    sy: 0.92,
    skewX: 0,
    lift: 4,
    tilt: -5,
    offsetY: 5,
    eyeLPos: [83, 123],
    eyeRPos: [117, 123],
    eyeL: makePill(10.5, 3.2, 0.9),
    eyeR: makePill(10.5, 3.2, 0.9),
    blush: 0.35,
    xMarks: 0,
    blink: false
  }
}

const STIFFNESS = 200
const DAMPING = 16

type ArrSpring = { val: number[]; vel: number[]; target: number[] }
type NumSpring = { val: number; vel: number; target: number }
type PropKey = 'thinking' | 'searching' | 'running' | 'success' | 'error' | 'sleeping'
const PROP_KEYS: readonly PropKey[] = ['thinking', 'searching', 'running', 'success', 'error', 'sleeping']

function makeArrSpring(arr: number[]): ArrSpring {
  return { val: arr.slice(), vel: arr.map(() => 0), target: arr.slice() }
}

function makeNumSpring(v: number): NumSpring {
  return { val: v, vel: 0, target: v }
}

function stepArr(s: ArrSpring, dt: number, k: number, d: number) {
  const decay = Math.exp(-d * dt)
  for (let i = 0; i < s.val.length; i++) {
    s.vel[i] = (s.vel[i] + (s.target[i] - s.val[i]) * k * dt) * decay
    s.val[i] += s.vel[i] * dt
  }
}

function stepNum(s: NumSpring, dt: number, k: number, d: number) {
  s.vel = (s.vel + (s.target - s.val) * k * dt) * Math.exp(-d * dt)
  s.val += s.vel * dt
}

// =========================================================================
// 3. Fifteen Collectible Flat Outfits (Pure Flat 2D · Zero Eye Obstruction)
// =========================================================================
interface OutfitLayers {
  back?: ReactNode
  front?: ReactNode
  hat?: ReactNode
}

function renderOutfitLayers(outfit: CherryIpOutfitId): OutfitLayers {
  switch (outfit) {
    case 'none':
      return {}
    case 'coder':
      return {
        front: (
          <>
            <path
              d="M 42 138 C 54 154 146 154 158 138 C 163 145 160 157 148 162 C 130 169 70 169 52 162 C 40 157 37 145 42 138 Z"
              fill="#2D3748"
            />
            <path d="M 74 152 Q 100 168 126 152 L 118 164 Q 100 171 82 164 Z" fill="#1E293B" />
            <line x1={90} y1={155} x2={90} y2={171} stroke="#4ADE80" strokeWidth={4} strokeLinecap="round" />
            <line x1={110} y1={155} x2={110} y2={171} stroke="#4ADE80" strokeWidth={4} strokeLinecap="round" />
            <g>
              <rect x={60} y={100} width={35} height={29} rx={10} fill="none" stroke="#1E293B" strokeWidth={5.5} />
              <rect x={105} y={100} width={35} height={29} rx={10} fill="none" stroke="#1E293B" strokeWidth={5.5} />
              <line x1={95} y1={113} x2={105} y2={113} stroke="#1E293B" strokeWidth={5.5} />
            </g>
          </>
        )
      }
    case 'astro':
      return {
        back: <circle cx={100} cy={106} r={71} fill="#BAE6FD" opacity={0.32} />,
        front: (
          <>
            <circle cx={100} cy={106} r={71} fill="none" stroke="#7DD3FC" strokeWidth={5.5} />
            <path
              d="M 47 70 A 62 62 0 0 1 78 48"
              fill="none"
              stroke="#FFFFFF"
              strokeWidth={5.5}
              strokeLinecap="round"
              opacity={0.88}
            />
            <path d="M 54 152 Q 100 165 146 152 L 143 166 Q 100 178 57 166 Z" fill="#CBD5E1" />
            <rect x={87} y={158} width={26} height={14} rx={4} fill="#FFFFFF" />
          </>
        )
      }
    case 'artist':
      return {
        hat: (
          <>
            <path d="M 39 84 C 34 58 68 38 102 48 C 110 51 108 63 95 70 C 75 79 51 91 39 84 Z" fill="#F59E0B" />
            <rect x={64} y={40} width={7} height={10} rx={3.5} fill="#D97706" transform="rotate(-24 67 45)" />
          </>
        ),
        front: (
          <>
            <path d="M 56 145 Q 100 166 144 145 L 136 160 Q 100 175 64 160 Z" fill="#1E293B" />
            <path d="M 93 162 L 78 180 L 91 181 L 101 166 Z" fill="#1E293B" />
            <path d="M 107 162 L 122 180 L 109 181 L 99 166 Z" fill="#1E293B" />
            <line x1={83} y1={174} x2={91} y2={175} stroke="#FFFDF7" strokeWidth={2.8} strokeLinecap="round" />
            <line x1={109} y1={175} x2={117} y2={174} stroke="#FFFDF7" strokeWidth={2.8} strokeLinecap="round" />
          </>
        )
      }
    case 'chef':
      return {
        hat: (
          <g transform="rotate(-14 74 64)">
            <circle cx={52} cy={39} r={16} fill="#E2E8F0" />
            <circle cx={74} cy={29} r={19} fill="#E2E8F0" />
            <circle cx={95} cy={39} r={15} fill="#E2E8F0" />
            <rect x={49} y={46} width={49} height={22} rx={6} fill="#CBD5E1" />
            <rect x={49} y={61} width={49} height={7} rx={3.5} fill="#94A3B8" opacity={0.45} />
          </g>
        ),
        front: (
          <>
            <path d="M 100 163 L 80 153 L 80 173 Z M 100 163 L 120 153 L 120 173 Z" fill="#1E293B" />
            <circle cx={100} cy={163} r={5.5} fill="#0F172A" />
          </>
        )
      }
    case 'wizard':
      return {
        hat: (
          <g transform="rotate(-12 86 64)">
            <ellipse cx={84} cy={70} rx={52} ry={11} fill="#312E81" />
            <path d="M 54 68 Q 64 30 80 14 Q 98 28 112 64 Z" fill="#3730A3" />
            <path d="M 58 59 Q 84 53 108 57 L 110 64 Q 84 60 56 66 Z" fill="#FBBF24" />
            <path d="M 82 31 Q 82 38 89 38 Q 82 38 82 45 Q 82 38 75 38 Q 82 38 82 31 Z" fill="#FDE047" />
          </g>
        ),
        front: <path d="M 46 148 Q 100 164 154 148 L 160 163 L 124 172 L 100 163 L 76 172 L 40 163 Z" fill="#3730A3" />
      }
    case 'detective':
      return {
        hat: (
          <g transform="rotate(-14 78 62)">
            <path d="M 42 66 Q 76 28 110 66 Z" fill="#B48453" />
            <path d="M 33 67 Q 76 57 119 67 Q 76 76 33 67 Z" fill="#8C6239" />
            <circle cx={76} cy={40} r={4.5} fill="#6D4A28" />
          </g>
        ),
        front: (
          <>
            <path d="M 52 146 Q 100 164 148 146 L 142 164 Q 100 175 58 164 Z" fill="#B48453" />
            <path d="M 80 155 L 100 166 L 120 155 L 112 172 L 100 166 L 88 172 Z" fill="#7C532D" />
          </>
        )
      }
    case 'pirate':
      return {
        hat: (
          <g transform="rotate(-11 82 60)">
            <path d="M 34 68 C 46 34 114 34 124 68 Q 80 56 34 68 Z" fill="#1E293B" />
            <path d="M 42 64 Q 80 54 118 64" fill="none" stroke="#F59E0B" strokeWidth={4.5} strokeLinecap="round" />
            <line x1={73} y1={45} x2={85} y2={55} stroke="#FFFDF7" strokeWidth={3.5} strokeLinecap="round" />
            <line x1={85} y1={45} x2={73} y2={55} stroke="#FFFDF7" strokeWidth={3.5} strokeLinecap="round" />
          </g>
        ),
        front: (
          <>
            <path d="M 54 146 Q 100 165 146 146 L 138 162 Q 100 175 62 162 Z" fill="#B91C1C" />
            <circle cx={100} cy={162} r={5} fill="#FBBF24" />
          </>
        )
      }
    case 'royal':
      return {
        hat: (
          <g transform="rotate(-13 78 58)">
            <path d="M 52 68 L 48 36 L 67 52 L 78 30 L 89 52 L 108 36 L 104 68 Z" fill="#FBBF24" />
            <rect x={52} y={62} width={52} height={8} rx={3} fill="#F59E0B" />
            <circle cx={78} cy={52} r={4} fill="#EF4444" />
            <circle cx={61} cy={56} r={3} fill="#3B82F6" />
            <circle cx={95} cy={56} r={3} fill="#3B82F6" />
          </g>
        ),
        front: (
          <>
            <path d="M 48 146 Q 100 165 152 146 L 146 165 Q 100 177 54 165 Z" fill="#991B1B" />
            <path d="M 54 148 Q 100 165 146 148" fill="none" stroke="#FFFDF7" strokeWidth={6} strokeLinecap="round" />
          </>
        )
      }
    case 'ninja':
      return {
        back: (
          <>
            <path d="M 145 86 Q 168 78 176 92 Q 164 98 147 94 Z" fill="#1E293B" />
            <path d="M 148 94 Q 170 96 173 110 Q 160 110 146 102 Z" fill="#334155" />
          </>
        ),
        front: (
          <>
            <path d="M 47 93 Q 100 84 153 93 L 151 103 Q 100 94 49 103 Z" fill="#1E293B" />
            <rect x={84} y={84} width={32} height={13} rx={4} fill="#CBD5E1" />
            <circle cx={100} cy={90.5} r={2.5} fill="#475569" />
            <path d="M 52 144 Q 100 158 148 144 C 141 160 120 168 100 164 C 80 168 59 160 52 144 Z" fill="#1E293B" />
          </>
        )
      }
    case 'music':
      return {
        back: (
          <path
            d="M 40 112 C 36 44 164 44 160 112"
            fill="none"
            stroke="#1E293B"
            strokeWidth={8.5}
            strokeLinecap="round"
          />
        ),
        front: (
          <>
            <rect x={28} y={94} width={19} height={38} rx={9.5} fill="#1E293B" />
            <rect x={31} y={101} width={7} height={24} rx={3.5} fill="#34D399" />
            <rect x={153} y={94} width={19} height={38} rx={9.5} fill="#1E293B" />
            <rect x={162} y={101} width={7} height={24} rx={3.5} fill="#34D399" />
          </>
        )
      }
    case 'cool':
      return {
        front: (
          <>
            <g>
              <rect
                x={58}
                y={100}
                width={38}
                height={27}
                rx={8}
                fill="#0F172A"
                fillOpacity={0.45}
                stroke="#0F172A"
                strokeWidth={5}
              />
              <rect
                x={104}
                y={100}
                width={38}
                height={27}
                rx={8}
                fill="#0F172A"
                fillOpacity={0.45}
                stroke="#0F172A"
                strokeWidth={5}
              />
              <line x1={96} y1={110} x2={104} y2={110} stroke="#0F172A" strokeWidth={5} />
              <line
                x1={65}
                y1={106}
                x2={73}
                y2={114}
                stroke="#FFFFFF"
                strokeWidth={3}
                strokeLinecap="round"
                opacity={0.65}
              />
              <line
                x1={111}
                y1={106}
                x2={119}
                y2={114}
                stroke="#FFFFFF"
                strokeWidth={3}
                strokeLinecap="round"
                opacity={0.65}
              />
            </g>
            <path d="M 64 152 Q 100 172 136 152" fill="none" stroke="#FBBF24" strokeWidth={5.5} strokeLinecap="round" />
            <circle cx={100} cy={164} r={5} fill="#F59E0B" />
          </>
        )
      }
    case 'kitty':
      return {
        hat: (
          <>
            <path d="M 48 84 L 44 46 L 78 66 Z" fill="#334155" />
            <path d="M 52 77 L 50 55 L 70 67 Z" fill="#FDA4AF" />
            <path d="M 152 84 L 156 46 L 122 66 Z" fill="#334155" />
            <path d="M 148 77 L 150 55 L 130 67 Z" fill="#FDA4AF" />
          </>
        ),
        front: (
          <>
            <path d="M 60 151 Q 100 166 140 151" fill="none" stroke="#334155" strokeWidth={7} strokeLinecap="round" />
            <circle cx={100} cy={162} r={8} fill="#FBBF24" />
            <circle cx={100} cy={164} r={2.2} fill="#92400E" />
          </>
        )
      }
    case 'frog':
      return {
        hat: (
          <>
            <path d="M 46 82 Q 100 58 154 82" fill="none" stroke="#22C55E" strokeWidth={11} strokeLinecap="round" />
            <circle cx={66} cy={61} r={15} fill="#22C55E" />
            <circle cx={66} cy={61} r={9} fill="#FFFFFF" />
            <circle cx={68} cy={61} r={4.5} fill="#1E293B" />
            <circle cx={134} cy={61} r={15} fill="#22C55E" />
            <circle cx={134} cy={61} r={9} fill="#FFFFFF" />
            <circle cx={132} cy={61} r={4.5} fill="#1E293B" />
          </>
        ),
        front: <path d="M 64 150 Q 100 164 136 150 C 132 169 116 176 100 176 C 84 176 68 169 64 150 Z" fill="#4ADE80" />
      }
    case 'bot':
      return {
        hat: (
          <>
            <line x1={72} y1={68} x2={56} y2={34} stroke="#94A3B8" strokeWidth={5.5} strokeLinecap="round" />
            <circle cx={56} cy={32} r={8.5} fill="#38BDF8" />
            <circle cx={53} cy={29} r={2.5} fill="#FFFFFF" opacity={0.8} />
          </>
        ),
        front: (
          <>
            <rect x={58} y={151} width={84} height={17} rx={8.5} fill="#475569" />
            <circle cx={82} cy={159.5} r={3.5} fill="#38BDF8" />
            <circle cx={100} cy={159.5} r={3.5} fill="#4ADE80" />
            <circle cx={118} cy={159.5} r={3.5} fill="#FBBF24" />
          </>
        )
      }
    case 'imp':
      return {
        hat: (
          <>
            <path d="M 56 76 C 42 58 44 36 58 32 C 56 46 66 58 76 66 Z" fill="#6D28D9" />
            <path d="M 144 76 C 158 58 156 36 142 32 C 144 46 134 58 124 66 Z" fill="#6D28D9" />
          </>
        ),
        front: (
          <path
            d="M 48 148 Q 100 164 152 148 L 154 166 Q 138 158 126 172 Q 112 160 100 174 Q 88 160 74 172 Q 62 158 46 166 Z"
            fill="#4C1D95"
          />
        )
      }
    case 'pm':
      return {
        front: (
          <>
            <path d="M 48 145 Q 100 163 152 145 L 146 165 Q 100 176 54 165 Z" fill="#334155" />
            <path
              d="M 72 150 L 100 164 L 128 150"
              fill="none"
              stroke="#2563EB"
              strokeWidth={5}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <rect x={87} y={161} width={26} height={18} rx={3.5} fill="#FFFFFF" stroke="#CBD5E1" strokeWidth={1.5} />
            <rect x={92} y={166} width={16} height={3.5} rx={1.5} fill="#2563EB" />
            <rect x={92} y={172} width={10} height={2.5} rx={1} fill="#94A3B8" />
          </>
        )
      }
    case 'designer':
      return {
        hat: (
          <g transform="rotate(-36 56 64)">
            <rect x={48} y={26} width={9} height={52} rx={4.5} fill="#F8FAFC" stroke="#CBD5E1" strokeWidth={1.5} />
            <path d="M 48.5 76 L 52.5 88 L 56.5 76 Z" fill="#94A3B8" />
            <rect x={48} y={34} width={9} height={4} fill="#38BDF8" />
          </g>
        ),
        front: (
          <>
            <path d="M 52 146 Q 100 162 148 146 C 144 164 126 174 100 172 C 74 174 56 164 52 146 Z" fill="#111827" />
            <path d="M 64 156 Q 100 167 136 156" fill="none" stroke="#374151" strokeWidth={3} strokeLinecap="round" />
          </>
        )
      }
    case 'ailab':
      return {
        hat: (
          <g transform="rotate(-10 78 72)">
            <path d="M 44 76 Q 78 64 112 76" fill="none" stroke="#334155" strokeWidth={6} strokeLinecap="round" />
            <rect x={48} y={63} width={26} height={17} rx={8.5} fill="#38BDF8" stroke="#1E293B" strokeWidth={3.5} />
            <rect x={80} y={63} width={26} height={17} rx={8.5} fill="#38BDF8" stroke="#1E293B" strokeWidth={3.5} />
            <line
              x1={54}
              y1={68}
              x2={61}
              y2={74}
              stroke="#FFFFFF"
              strokeWidth={2.2}
              strokeLinecap="round"
              opacity={0.8}
            />
            <line
              x1={86}
              y1={68}
              x2={93}
              y2={74}
              stroke="#FFFFFF"
              strokeWidth={2.2}
              strokeLinecap="round"
              opacity={0.8}
            />
          </g>
        ),
        front: (
          <>
            <path d="M 48 146 Q 100 164 152 146 L 146 168 Q 100 177 54 168 Z" fill="#F1F5F9" />
            <path d="M 74 154 L 100 172 L 126 154 L 116 172 L 100 166 L 84 172 Z" fill="#38BDF8" />
          </>
        )
      }
    case 'analyst':
      return {
        front: (
          <>
            <circle cx={80} cy={115} r={16.5} fill="none" stroke="#D97706" strokeWidth={3.4} />
            <circle cx={120} cy={115} r={16.5} fill="none" stroke="#D97706" strokeWidth={3.4} />
            <line x1={96.5} y1={114} x2={103.5} y2={114} stroke="#D97706" strokeWidth={3.4} />
            <path d="M 54 147 Q 100 164 146 147 L 140 166 Q 100 176 60 166 Z" fill="#DBEAFE" />
            <path d="M 94 157 L 106 157 L 109 175 L 100 183 L 91 175 Z" fill="#1E3A8A" />
            <polygon points="94,155 106,155 103,161 97,161" fill="#172554" />
          </>
        )
      }
    case 'growth':
      return {
        hat: (
          <g transform="rotate(-16 76 64)">
            <path d="M 42 70 C 44 38 104 38 106 70 Z" fill="#F97316" />
            <path d="M 24 69 Q 52 60 80 69 Q 52 75 24 69 Z" fill="#EA580C" />
            <circle cx={74} cy={42} r={4} fill="#FED7AA" />
          </g>
        ),
        front: (
          <>
            <path d="M 52 146 Q 100 165 148 146 L 142 164 Q 100 176 58 164 Z" fill="#1E293B" />
            <path d="M 64 153 Q 100 167 136 153" fill="none" stroke="#F97316" strokeWidth={4.5} strokeLinecap="round" />
          </>
        )
      }
    case 'qa':
      return {
        front: (
          <>
            <path d="M 47 91 Q 100 82 153 91 L 151 101 Q 100 92 49 101 Z" fill="#FACC15" />
            <path
              d="M 66 89 L 74 88 L 69 97 L 61 98 Z M 88 86 L 96 86 L 91 95 L 83 95 Z M 110 86 L 118 86 L 113 95 L 105 95 Z M 132 88 L 140 89 L 135 98 L 127 97 Z"
              fill="#1E293B"
            />
            <path d="M 54 147 Q 100 164 146 147 L 140 164 Q 100 175 60 164 Z" fill="#1E293B" />
            <circle cx={100} cy={163} r={9.5} fill="#22C55E" />
            <path
              d="M 95.5 163 L 98.8 166.5 L 105 159.5"
              fill="none"
              stroke="#FFFFFF"
              strokeWidth={2.8}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        )
      }
    case 'secops':
      return {
        hat: (
          <g transform="rotate(-14 78 62)">
            <path d="M 44 68 C 46 38 104 38 106 68 Z" fill="#0F172A" />
            <path d="M 34 68 Q 75 60 116 68 Q 75 74 34 68 Z" fill="#1E293B" />
            <path d="M 75 46 L 83 49 L 82 58 Q 75 63 68 58 L 67 49 Z" fill="#06B6D4" />
          </g>
        ),
        front: (
          <>
            <path d="M 48 145 Q 100 163 152 145 L 146 167 Q 100 176 54 167 Z" fill="#1E293B" />
            <line x1={100} y1={155} x2={100} y2={172} stroke="#06B6D4" strokeWidth={3.5} strokeLinecap="round" />
          </>
        )
      }
    case 'creator':
      return {
        back: (
          <path
            d="M 40 108 C 40 50 158 50 158 108"
            fill="none"
            stroke="#6366F1"
            strokeWidth={6}
            strokeLinecap="round"
          />
        ),
        front: (
          <>
            <rect x={29} y={94} width={17} height={34} rx={8.5} fill="#4F46E5" />
            <path d="M 38 124 Q 54 148 82 144" fill="none" stroke="#1E293B" strokeWidth={4} strokeLinecap="round" />
            <ellipse cx={84} cy={144} rx={6.5} ry={4.5} fill="#EC4899" />
            <path d="M 52 148 Q 100 166 148 148 L 142 166 Q 100 177 58 166 Z" fill="#4F46E5" />
          </>
        )
      }
    case 'support':
      return {
        back: (
          <path
            d="M 44 106 C 46 52 156 52 156 106"
            fill="none"
            stroke="#94A3B8"
            strokeWidth={5}
            strokeLinecap="round"
          />
        ),
        front: (
          <>
            <rect x={151} y={96} width={16} height={30} rx={8} fill="#38BDF8" />
            <path
              d="M 158 123 Q 144 146 118 143"
              fill="none"
              stroke="#64748B"
              strokeWidth={3.5}
              strokeLinecap="round"
            />
            <circle cx={116} cy={143} r={4.5} fill="#0284C7" />
            <path d="M 56 148 Q 100 164 144 148 L 138 164 Q 100 174 62 164 Z" fill="#F8FAFC" />
            <path d="M 100 163 L 85 155 L 85 171 Z M 100 163 L 115 155 L 115 171 Z" fill="#38BDF8" />
            <circle cx={100} cy={163} r={4.5} fill="#0284C7" />
          </>
        )
      }
    case 'founder':
      return {
        front: (
          <>
            <path d="M 44 144 Q 100 164 156 144 L 150 168 Q 100 179 50 168 Z" fill="#1E293B" />
            <polygon points="82,155 118,155 100,174" fill="#FFFFFF" />
            <path d="M 95 156 L 105 156 L 107 172 L 100 180 L 93 172 Z" fill="#DC2626" />
            <polygon points="125,163 136,158 139,165" fill="#FFFFFF" />
          </>
        )
      }
    case 'legal':
      return {
        front: (
          <>
            <path d="M 44 144 Q 100 164 156 144 L 150 168 Q 100 179 50 168 Z" fill="#111827" />
            <rect x={90} y={155} width={9} height={22} rx={3} fill="#FFFFFF" />
            <rect x={101} y={155} width={9} height={22} rx={3} fill="#FFFFFF" />
            <line x1={124} y1={162} x2={138} y2={162} stroke="#FBBF24" strokeWidth={2.5} strokeLinecap="round" />
            <line x1={131} y1={158} x2={131} y2={169} stroke="#FBBF24" strokeWidth={2.5} strokeLinecap="round" />
            <circle cx={125} cy={166} r={2.5} fill="#FBBF24" />
            <circle cx={137} cy={166} r={2.5} fill="#FBBF24" />
          </>
        )
      }
    case 'hr':
      return {
        front: (
          <>
            <path d="M 46 145 Q 100 164 154 145 L 148 167 Q 100 178 52 167 Z" fill="#6366F1" />
            <path d="M 100 162 L 84 154 L 84 170 Z M 100 162 L 116 154 L 116 170 Z" fill="#FEF3C7" />
            <circle cx={100} cy={162} r={4.5} fill="#FDE68A" />
            <circle cx={132} cy={162} r={5} fill="#34D399" />
            <circle cx={132} cy={162} r={2} fill="#FFFFFF" />
          </>
        )
      }
    case 'procurement':
      return {
        front: (
          <>
            <path d="M 52 146 Q 100 164 148 146 L 143 166 Q 100 176 57 166 Z" fill="#FEF9C3" />
            <path d="M 46 145 L 86 164 L 80 173 L 52 166 Z" fill="#4D7C0F" />
            <path d="M 154 145 L 114 164 L 120 173 L 148 166 Z" fill="#4D7C0F" />
            <rect x={91} y={158} width={18} height={20} rx={3} fill="#F97316" />
            <rect x={96} y={155} width={8} height={4} rx={1.5} fill="#CBD5E1" />
            <line x1={95} y1={165} x2={105} y2={165} stroke="#FFFFFF" strokeWidth={2} strokeLinecap="round" />
            <line x1={95} y1={171} x2={102} y2={171} stroke="#FFFFFF" strokeWidth={2} strokeLinecap="round" />
          </>
        )
      }
    case 'finance':
      return {
        front: (
          <>
            <path d="M 62 103 Q 80 98 96 104" fill="none" stroke="#1E293B" strokeWidth={4.5} strokeLinecap="round" />
            <path d="M 104 104 Q 120 98 138 103" fill="none" stroke="#1E293B" strokeWidth={4.5} strokeLinecap="round" />
            <line x1={96} y1={106} x2={104} y2={106} stroke="#1E293B" strokeWidth={3.5} />
            <path d="M 46 145 Q 100 164 154 145 L 148 168 Q 100 178 52 168 Z" fill="#065F46" />
            <polygon points="84,155 116,155 100,173" fill="#FFFFFF" />
            <path d="M 96 156 L 104 156 L 106 172 L 100 179 L 94 172 Z" fill="#047857" />
            <line x1={95} y1={166} x2={105} y2={166} stroke="#FBBF24" strokeWidth={3} strokeLinecap="round" />
          </>
        )
      }
    case 'sales':
      return {
        front: (
          <>
            <path d="M 44 144 Q 100 164 156 144 L 150 168 Q 100 179 50 168 Z" fill="#1D4ED8" />
            <polygon points="82,155 118,155 100,174" fill="#FFFFFF" />
            <path d="M 95 156 L 105 156 L 107 172 L 100 180 L 93 172 Z" fill="#F59E0B" />
            <path
              d="M 131 156 Q 131 162 137 162 Q 131 162 131 168 Q 131 162 125 162 Q 131 162 131 156 Z"
              fill="#FDE047"
            />
          </>
        )
      }
    case 'doctor':
      return {
        front: (
          <>
            <path
              d="M 46 145 Q 100 164 154 145 L 148 168 Q 100 178 52 168 Z"
              fill="#F8FAFC"
              stroke="#E2E8F0"
              strokeWidth={1.5}
            />
            <polygon points="86,156 114,156 100,173" fill="#38BDF8" />
            <path d="M 64 150 Q 100 174 136 150" fill="none" stroke="#475569" strokeWidth={5} strokeLinecap="round" />
            <circle cx={128} cy={165} r={7} fill="#94A3B8" stroke="#475569" strokeWidth={2.5} />
            <circle cx={128} cy={165} r={2.5} fill="#E2E8F0" />
          </>
        )
      }
  }
}

export interface CherryIpAvatarProps {
  outfit: CherryIpOutfitId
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
  state = 'idle',
  size = '100%',
  shape = 'square',
  animated = true,
  eyeTrackMouse = false,
  className
}: CherryIpAvatarProps) {
  const rootRef = useRef<HTMLSpanElement>(null)
  const charGroupRef = useRef<SVGGElement>(null)
  const stemGroupRef = useRef<SVGGElement>(null)
  const hatGroupRef = useRef<SVGGElement>(null)
  const bodyPathRef = useRef<SVGPathElement>(null)
  const blushLRef = useRef<SVGEllipseElement>(null)
  const blushRRef = useRef<SVGEllipseElement>(null)
  const eyeLRef = useRef<SVGPathElement>(null)
  const eyeRRef = useRef<SVGPathElement>(null)
  const xEyesRef = useRef<SVGGElement>(null)

  const propThinkingRef = useRef<SVGGElement>(null)
  const propSearchingRef = useRef<SVGGElement>(null)
  const propRunningRef = useRef<SVGGElement>(null)
  const speed1Ref = useRef<SVGRectElement>(null)
  const speed2Ref = useRef<SVGRectElement>(null)
  const propSuccessRef = useRef<SVGGElement>(null)
  const propErrorRef = useRef<SVGGElement>(null)
  const propSleepingRef = useRef<SVGGElement>(null)

  // Normalized pointer look target (-1..1) and active flag for mouse eye-tracking.
  const eyeTrackMouseRef = useRef(eyeTrackMouse)
  eyeTrackMouseRef.current = eyeTrackMouse
  const lookTargetRef = useRef({ x: 0, y: 0, active: false })
  const lookSpringRef = useRef({
    x: makeNumSpring(0),
    y: makeNumSpring(0),
    focus: makeNumSpring(0)
  })

  useEffect(() => {
    if (!eyeTrackMouse || !animated) {
      lookTargetRef.current = { x: 0, y: 0, active: false }
      return
    }

    let idleTimer: ReturnType<typeof setTimeout> | undefined

    const updateFromClientPos = (clientX: number, clientY: number) => {
      const el = rootRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) return
      const cx = rect.left + rect.width / 2
      const cy = rect.top + rect.height / 2
      const dx = clientX - cx
      const dy = clientY - cy
      const dist = Math.hypot(dx, dy)
      if (dist < 1) {
        lookTargetRef.current = { x: 0, y: 0, active: true }
      } else {
        const mag = Math.tanh(dist / 180)
        lookTargetRef.current = {
          x: (dx / dist) * mag,
          y: (dy / dist) * mag,
          active: true
        }
      }

      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        lookTargetRef.current = { x: 0, y: 0, active: false }
      }, 2800)
    }

    const handlePointerMove = (event: PointerEvent) => updateFromClientPos(event.clientX, event.clientY)
    const handleMouseMove = (event: MouseEvent) => updateFromClientPos(event.clientX, event.clientY)

    const handlePointerLeave = () => {
      if (idleTimer) clearTimeout(idleTimer)
      lookTargetRef.current = { x: 0, y: 0, active: false }
    }

    window.addEventListener('pointermove', handlePointerMove, { passive: true })
    window.addEventListener('mousemove', handleMouseMove, { passive: true })
    document.addEventListener('pointerleave', handlePointerLeave)
    window.addEventListener('blur', handlePointerLeave)
    return () => {
      if (idleTimer) clearTimeout(idleTimer)
      window.removeEventListener('pointermove', handlePointerMove)
      window.removeEventListener('mousemove', handleMouseMove)
      document.removeEventListener('pointerleave', handlePointerLeave)
      window.removeEventListener('blur', handlePointerLeave)
    }
  }, [eyeTrackMouse, animated])

  // Persistent spring rig so state transitions morph smoothly without resetting physics.
  const rigRef = useRef<{
    state: CherryIpState
    body: ArrSpring
    eyeLS: ArrSpring
    eyeRS: ArrSpring
    eyeLP: ArrSpring
    eyeRP: ArrSpring
    tilt: NumSpring
    offsetY: NumSpring
    stemLag: NumSpring
    blushOp: NumSpring
    xMarksOp: NumSpring
    propOps: Record<PropKey, NumSpring>
  } | null>(null)

  if (!rigRef.current) {
    const init = MORPH_STATES[state]
    rigRef.current = {
      state,
      body: makeArrSpring(deformBody(init.sx, init.sy, init.skewX, init.lift)),
      eyeLS: makeArrSpring(init.eyeL),
      eyeRS: makeArrSpring(init.eyeR),
      eyeLP: makeArrSpring(init.eyeLPos),
      eyeRP: makeArrSpring(init.eyeRPos),
      tilt: makeNumSpring(init.tilt),
      offsetY: makeNumSpring(init.offsetY),
      stemLag: makeNumSpring(0),
      blushOp: makeNumSpring(init.blush),
      xMarksOp: makeNumSpring(init.xMarks),
      propOps: {
        thinking: makeNumSpring(state === 'thinking' ? 1 : 0),
        searching: makeNumSpring(state === 'searching' ? 1 : 0),
        running: makeNumSpring(state === 'running' ? 1 : 0),
        success: makeNumSpring(state === 'success' ? 1 : 0),
        error: makeNumSpring(state === 'error' ? 1 : 0),
        sleeping: makeNumSpring(state === 'sleeping' ? 1 : 0)
      }
    }
  }

  // Update spring targets with physical impulse whenever `state` changes.
  useEffect(() => {
    const rig = rigRef.current
    if (!rig) return
    const prev = rig.state
    rig.state = state
    const st = MORPH_STATES[state]
    rig.body.target = deformBody(st.sx, st.sy, st.skewX, st.lift)
    rig.eyeLS.target = st.eyeL.slice()
    rig.eyeRS.target = st.eyeR.slice()
    rig.eyeLP.target = st.eyeLPos.slice()
    rig.eyeRP.target = st.eyeRPos.slice()
    rig.tilt.target = st.tilt
    rig.offsetY.target = st.offsetY
    rig.blushOp.target = st.blush
    rig.xMarksOp.target = st.xMarks

    if (prev !== state) {
      if (state === 'success') {
        rig.offsetY.vel -= 125
        rig.stemLag.vel -= 85
      } else if (state === 'running') {
        rig.tilt.vel += 65
      } else if (state === 'error') {
        rig.tilt.vel += 75
      }
    }

    for (const k of PROP_KEYS) {
      rig.propOps[k].target = k === state ? 1 : 0
    }
  }, [state])

  // Playful spring hop whenever the outfit changes.
  const prevOutfitRef = useRef(outfit)
  useEffect(() => {
    if (prevOutfitRef.current === outfit) return
    prevOutfitRef.current = outfit
    const rig = rigRef.current
    if (!rig || !animated) return
    rig.offsetY.vel -= 95
    rig.stemLag.vel -= 60
  }, [outfit, animated])

  useEffect(() => {
    if (!animated) return
    let rafId = 0
    let last = performance.now()
    let elapsed = Math.random() * 5
    let nextBlink = elapsed + 2.2 + Math.random() * 2.5
    let blinkAmount = 0

    const tick = (now: number) => {
      const rig = rigRef.current
      if (!rig) return
      const dt = Math.min((now - last) / 1000, 0.05)
      last = now
      elapsed += dt

      stepArr(rig.body, dt, STIFFNESS, DAMPING)
      stepArr(rig.eyeLS, dt, STIFFNESS * 1.25, DAMPING * 1.15)
      stepArr(rig.eyeRS, dt, STIFFNESS * 1.25, DAMPING * 1.15)
      stepArr(rig.eyeLP, dt, STIFFNESS * 1.15, DAMPING * 1.1)
      stepArr(rig.eyeRP, dt, STIFFNESS * 1.15, DAMPING * 1.1)
      stepNum(rig.tilt, dt, STIFFNESS * 0.9, DAMPING * 0.95)
      stepNum(rig.offsetY, dt, STIFFNESS * 0.95, DAMPING * 0.95)
      stepNum(rig.blushOp, dt, 170, 16)
      stepNum(rig.xMarksOp, dt, 220, 18)

      // Smooth mouse-tracking eye & subtle head-tilt springs
      const look = lookSpringRef.current
      const trackingEnabled = eyeTrackMouseRef.current
      const isTracking = trackingEnabled && lookTargetRef.current.active && rig.state === 'idle'
      look.x.target = isTracking ? lookTargetRef.current.x : 0
      look.y.target = isTracking ? lookTargetRef.current.y : 0
      look.focus.target = isTracking ? 1 : 0
      stepNum(look.x, dt, 220, 16)
      stepNum(look.y, dt, 220, 16)
      stepNum(look.focus, dt, 150, 14)

      const trackLx = look.x.val * 13
      const trackLy = look.y.val * 9.5
      const trackTilt = look.x.val * 6.0

      rig.stemLag.target = (rig.tilt.val + trackTilt) * 0.45 - rig.tilt.vel * 0.05
      stepNum(rig.stemLag, dt, 115, 10)

      for (const k of PROP_KEYS) {
        stepNum(rig.propOps[k], dt, 190, 18)
      }

      const e = elapsed
      const cur = rig.state
      let bSx = 1 + Math.sin(e * 2.4) * 0.015
      let bSy = 1 - Math.sin(e * 2.4) * 0.015
      let mx = 0
      let my = Math.sin(e * 2.4) * 1.5
      let lx = 0
      let ly = 0

      if (cur === 'thinking') {
        lx = Math.sin(e * 1.7) * 2.3
        ly = Math.cos(e * 1.1) * 1.2
        my = Math.sin(e * 2.2) * 2.2
      } else if (cur === 'searching') {
        lx = Math.sin(e * 3.8) * 6.5
        ly = Math.sin(e * 7.6) * 0.8
        my = Math.sin(e * 3.8) * 1.5
      } else if (cur === 'running') {
        mx = Math.sin(e * 18) * 1.1
        my = Math.abs(Math.sin(e * 9)) * -4.2
        bSx = 1 + Math.sin(e * 9) * 0.025
        bSy = 1 - Math.sin(e * 9) * 0.025
      } else if (cur === 'paused') {
        bSx = 1 + Math.sin(e * 1.2) * 0.008
        bSy = 1 - Math.sin(e * 1.2) * 0.008
        my = Math.sin(e * 1.2) * 0.7
      } else if (cur === 'success') {
        my = Math.sin(e * 4.5) * 3.0
      } else if (cur === 'error') {
        mx = Math.sin(e * 22) * 0.65
        my = Math.sin(e * 2.0) * 1.0
      } else if (cur === 'sleeping') {
        bSx = 1 + Math.sin(e * 1.1) * 0.028
        bSy = 1 - Math.sin(e * 1.1) * 0.028
        my = Math.sin(e * 1.1) * 1.8
      }

      if (MORPH_STATES[cur].blink && e >= nextBlink) {
        const ph = e - nextBlink
        if (ph < 0.14) blinkAmount = Math.sin((ph / 0.14) * Math.PI)
        else {
          blinkAmount = 0
          nextBlink = e + 2.6 + Math.random() * 2.8
        }
      } else if (!MORPH_STATES[cur].blink) {
        blinkAmount = 0
      }
      const eyeSy = 1 - blinkAmount * 0.82

      bodyPathRef.current?.setAttribute('d', pathFrom24(rig.body.val))
      const xOp = Math.max(0, Math.min(1, rig.xMarksOp.val))
      xEyesRef.current?.setAttribute('opacity', xOp.toFixed(3))
      const baseEyeOp = Math.max(0, 1 - xOp * 1.4)
      eyeLRef.current?.setAttribute('opacity', baseEyeOp.toFixed(3))
      eyeRRef.current?.setAttribute('opacity', baseEyeOp.toFixed(3))
      eyeLRef.current?.setAttribute(
        'd',
        pathFrom24(rig.eyeLS.val, rig.eyeLP.val[0] + lx + trackLx, rig.eyeLP.val[1] + ly + trackLy, 1, eyeSy)
      )
      eyeRRef.current?.setAttribute(
        'd',
        pathFrom24(rig.eyeRS.val, rig.eyeRP.val[0] + lx + trackLx, rig.eyeRP.val[1] + ly + trackLy, 1, eyeSy)
      )

      const bOp = Math.max(0, Math.min(1, rig.blushOp.val))
      blushLRef.current?.setAttribute('opacity', bOp.toFixed(3))
      blushRRef.current?.setAttribute('opacity', bOp.toFixed(3))

      const totalY = rig.offsetY.val + my
      const totalTilt = rig.tilt.val + trackTilt
      charGroupRef.current?.setAttribute(
        'transform',
        `translate(${(100 + mx + look.x.val * 3.5).toFixed(2)}, ${(114 + totalY + look.y.val * 2.2).toFixed(2)}) rotate(${totalTilt.toFixed(2)}) scale(${bSx.toFixed(4)}, ${bSy.toFixed(4)}) translate(-100, -114)`
      )
      stemGroupRef.current?.setAttribute('transform', `rotate(${rig.stemLag.val.toFixed(2)}, 100, 76)`)
      hatGroupRef.current?.setAttribute('transform', `rotate(${(rig.stemLag.val * 0.85).toFixed(2)}, 100, 76)`)

      // Micro-props
      const opT = Math.max(0, Math.min(1, rig.propOps.thinking.val))
      if (propThinkingRef.current) {
        propThinkingRef.current.setAttribute('opacity', opT.toFixed(3))
        const ds = (0.75 + opT * 0.25) * (1 + Math.sin(e * 4.5) * 0.12)
        propThinkingRef.current.setAttribute(
          'transform',
          `translate(160, ${(56 + Math.sin(e * 3) * 2.5).toFixed(2)}) scale(${ds.toFixed(3)}) translate(-160, -56)`
        )
      }

      const opSe = Math.max(0, Math.min(1, rig.propOps.searching.val))
      if (propSearchingRef.current) {
        propSearchingRef.current.setAttribute('opacity', opSe.toFixed(3))
        propSearchingRef.current.setAttribute(
          'transform',
          `translate(${(Math.sin(e * 3.8) * 3.5).toFixed(2)}, ${(Math.cos(e * 3.8) * 2).toFixed(2)})`
        )
      }

      const opR = Math.max(0, Math.min(1, rig.propOps.running.val))
      if (propRunningRef.current) {
        propRunningRef.current.setAttribute('opacity', opR.toFixed(3))
        speed1Ref.current?.setAttribute('x', (14 + Math.sin(e * 16) * 4).toFixed(2))
        speed2Ref.current?.setAttribute('x', (8 + Math.cos(e * 16) * 4).toFixed(2))
      }

      const opSu = Math.max(0, Math.min(1, rig.propOps.success.val))
      if (propSuccessRef.current) {
        propSuccessRef.current.setAttribute('opacity', opSu.toFixed(3))
        const ss = opSu * (1 + Math.sin(e * 6) * 0.14)
        propSuccessRef.current.setAttribute(
          'transform',
          `translate(162, 58) rotate(${(Math.sin(e * 3) * 14).toFixed(2)}) scale(${ss.toFixed(3)}) translate(-162, -58)`
        )
      }

      const opE = Math.max(0, Math.min(1, rig.propOps.error.val))
      if (propErrorRef.current) {
        propErrorRef.current.setAttribute('opacity', opE.toFixed(3))
        propErrorRef.current.setAttribute('transform', `translate(0, ${(((e * 14) % 10) * opE).toFixed(2)})`)
      }

      const opSl = Math.max(0, Math.min(1, rig.propOps.sleeping.val))
      if (propSleepingRef.current) {
        propSleepingRef.current.setAttribute('opacity', (opSl * (0.45 + 0.55 * Math.sin(e * 1.6))).toFixed(3))
        propSleepingRef.current.setAttribute(
          'transform',
          `translate(${(Math.sin(e * 1.2) * 3).toFixed(2)}, ${(-((e * 8) % 12)).toFixed(2)})`
        )
      }

      rafId = requestAnimationFrame(tick)
    }

    rafId = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(rafId)
  }, [animated])

  const st = MORPH_STATES[state]
  const initialBodyPath = pathFrom24(deformBody(st.sx, st.sy, st.skewX, st.lift))
  const initialEyeLPath = pathFrom24(st.eyeL, st.eyeLPos[0], st.eyeLPos[1])
  const initialEyeRPath = pathFrom24(st.eyeR, st.eyeRPos[0], st.eyeRPos[1])
  const layers = renderOutfitLayers(outfit)

  return (
    <span
      ref={rootRef}
      data-cherry-ip-outfit={outfit}
      data-cherry-ip-state={state}
      style={{ width: size, height: size }}
      className={cn(
        'inline-flex shrink-0 items-center justify-center overflow-visible select-none',
        shape === 'circle' ? 'rounded-full' : 'rounded-[24%]',
        className
      )}>
      <svg
        viewBox="14 14 172 172"
        style={{ width: '100%', height: '100%' }}
        className="block overflow-visible"
        aria-hidden="true">
        <g ref={charGroupRef}>
          <g>{layers.back}</g>
          <g ref={stemGroupRef}>
            <path
              d="M 100 76 C 99 54 108 38 126 35"
              fill="none"
              stroke="#7D2442"
              strokeWidth={9}
              strokeLinecap="round"
            />
            <path d="M 116 40 C 127 33 142 38 144 48 C 134 55 120 51 116 40 Z" fill="#56C271" />
          </g>
          <path ref={bodyPathRef} d={initialBodyPath} fill="#F43F5E" />
          <ellipse ref={blushLRef} cx={63} cy={130} rx={9.5} ry={5.5} fill="#FF9EB5" opacity={st.blush} />
          <ellipse ref={blushRRef} cx={137} cy={130} rx={9.5} ry={5.5} fill="#FF9EB5" opacity={st.blush} />
          <path ref={eyeLRef} d={initialEyeLPath} fill="#FFFDF7" opacity={st.xMarks ? 0 : 1} />
          <path ref={eyeRRef} d={initialEyeRPath} fill="#FFFDF7" opacity={st.xMarks ? 0 : 1} />
          <g ref={xEyesRef} opacity={st.xMarks}>
            <path
              d="M 75 108 L 91 124 M 91 108 L 75 124"
              fill="none"
              stroke="#FFFDF7"
              strokeWidth={5.5}
              strokeLinecap="round"
            />
            <path
              d="M 109 108 L 125 124 M 125 108 L 109 124"
              fill="none"
              stroke="#FFFDF7"
              strokeWidth={5.5}
              strokeLinecap="round"
            />
          </g>
          <g>{layers.front}</g>
          <g ref={hatGroupRef}>{layers.hat}</g>
        </g>

        {/* Task-state micro-indicators */}
        <g ref={propThinkingRef} opacity={state === 'thinking' ? 1 : 0}>
          <circle cx={160} cy={56} r={7} fill="#FB7185" />
        </g>
        <g ref={propSearchingRef} opacity={state === 'searching' ? 1 : 0}>
          <circle cx={162} cy={56} r={8} fill="none" stroke="#FB7185" strokeWidth={4} />
          <line x1={168} y1={62} x2={174} y2={68} stroke="#FB7185" strokeWidth={4.5} strokeLinecap="round" />
        </g>
        <g ref={propRunningRef} opacity={state === 'running' ? 1 : 0}>
          <rect
            ref={speed1Ref}
            x={14}
            y={104}
            width={22}
            height={6.5}
            rx={3.25}
            fill="#FB7185"
            transform="rotate(-12 25 107)"
          />
          <rect
            ref={speed2Ref}
            x={8}
            y={120}
            width={26}
            height={6.5}
            rx={3.25}
            fill="#FB7185"
            transform="rotate(-12 21 123)"
          />
        </g>
        <g ref={propSuccessRef} opacity={state === 'success' ? 1 : 0}>
          <path d="M 162 44 Q 162 58 176 58 Q 162 58 162 72 Q 162 58 148 58 Q 162 58 162 44 Z" fill="#FBBF24" />
        </g>
        <g ref={propErrorRef} opacity={state === 'error' ? 1 : 0}>
          <path
            d="M 164 56 C 164 56 174 70 174 76 C 174 81.5 169.5 86 164 86 C 158.5 86 154 81.5 154 76 C 154 70 164 56 164 56 Z"
            fill="#60A5FA"
          />
        </g>
        <g ref={propSleepingRef} opacity={state === 'sleeping' ? 1 : 0}>
          <path
            d="M 152 60 L 164 60 L 152 72 L 164 72"
            fill="none"
            stroke="#9CA3AF"
            strokeWidth={3.5}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </g>
      </svg>
    </span>
  )
})
