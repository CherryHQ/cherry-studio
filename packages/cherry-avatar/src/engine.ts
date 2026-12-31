import type { CherryIpOutfitId, CherryIpState, ResolvedCherryIpPalette } from './presets'
import {
  BOT_EYES,
  CHERRY_IP_SHAPES,
  type CherryIpTransform,
  type ExtraElementSpec,
  FLAT_STATES,
  pathFrom24
} from './shapes'

const GLOBAL_STIFFNESS = 200
const GLOBAL_DAMPING = 16
const GLOBAL_ENERGY = 1.0

export const STILL_TIME: Record<CherryIpState, number> = {
  idle: 0.2,
  thinking: 0.69,
  searching: 0.92,
  running: 0.43,
  paused: 1,
  success: 0.55,
  error: 1,
  sleeping: 1.7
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

export interface Pose {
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

export interface CherryIpRig {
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
  cursorAge: number
  dirty: boolean
  from: Pose | null
  lastPose: Pose | null
}

export interface CreateCherryIpRigOptions {
  outfit: CherryIpOutfitId
  state?: CherryIpState
  numericSize?: number
  trackMouse?: boolean
  animated?: boolean
  random?: () => number
}

export function createCherryIpRig({
  outfit,
  state = 'idle',
  numericSize = 64,
  trackMouse = false,
  animated = true,
  random = Math.random
}: CreateCherryIpRigOptions): CherryIpRig {
  const safeOutfit: CherryIpOutfitId = CHERRY_IP_SHAPES[outfit] ? outfit : 'sprout'
  const startElapsed = trackMouse || !animated ? 0 : random() * 5
  return {
    shape: safeOutfit,
    state,
    numericSize,
    trackMouse,
    age: animated ? 0 : STILL_TIME[state],
    elapsed: startElapsed,
    idleTime: trackMouse || !animated ? 0 : startElapsed,
    nextBlink: trackMouse ? 1.02 : 1.2 + random() * 3,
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
    cursorAge: 10,
    dirty: true,
    from: null,
    lastPose: null
  }
}

export function setCherryIpRigOutfit(rig: CherryIpRig, outfit: CherryIpOutfitId): void {
  const safeOutfit: CherryIpOutfitId = CHERRY_IP_SHAPES[outfit] ? outfit : 'sprout'
  if (rig.shape === safeOutfit) return
  rig.shape = safeOutfit
  rig.pop = 0
  rig.touch = 90
  rig.dirty = true
}

export function setCherryIpRigState(
  rig: CherryIpRig,
  state: CherryIpState,
  animated = true,
  random = Math.random
): void {
  if (rig.state === state) return
  const old = rig.state
  rig.state = state
  rig.from = animated ? rig.lastPose : null
  rig.age = 0
  rig.touch = 90
  rig.blinkStart = -100
  rig.dirty = true
  if (state === 'idle') {
    rig.idleTime = rig.trackMouse ? 0 : random() * 8.6
    rig.nextBlink = rig.elapsed + (old === 'sleeping' ? 0.32 : 0.94) + random() * (rig.trackMouse ? 0.42 : 2.95)
  } else {
    rig.nextBlink = rig.elapsed + 1.75 + random() * 1.6
  }
}

/**
 * Set normalized gaze direction (`dx`, `dy` in `[-1, 1]`) from pointer/touch/gyroscope input.
 */
export function setCherryIpRigGaze(rig: CherryIpRig, nx: number, ny: number): void {
  rig.cursorX = clamp(nx, -1, 1)
  rig.cursorY = clamp(ny, -1, 1)
  rig.cursorAge = 0
}

export function clearCherryIpRigGaze(rig: CherryIpRig): void {
  rig.cursorAge = 10
}

/**
 * Advance the rig's internal timers and gaze smoothing by `dtSeconds` (clamped to <= 0.05s).
 */
export function advanceCherryIpRig(rig: CherryIpRig, dtSeconds: number): void {
  const dt = Math.min(Math.max(0, dtSeconds), 0.05)
  rig.age += dt
  rig.elapsed += dt
  rig.touch += dt
  rig.pop += dt
  rig.cursorAge += dt
  if (rig.state === 'idle') rig.idleTime += dt

  if (rig.trackMouse) {
    const first = 1 - Math.exp(-24 * dt)
    const follow = 1 - Math.exp(-9.4 * dt)
    rig.focusX += first * (rig.cursorX - rig.focusX)
    rig.focusY += first * (rig.cursorY - rig.focusY)
    rig.headX += follow * (rig.focusX - rig.headX)
    rig.headY += follow * (rig.focusY - rig.headY)
  }
}

/**
 * Returns true when the rig is in a stationary terminal state (paused / error)
 * and all spring transitions have settled, so renderers can skip redundant paints.
 */
export function isCherryIpRigSettled(rig: CherryIpRig): boolean {
  return !rig.dirty && rig.age > 1.42 && rig.pop > 0.65 && (rig.state === 'paused' || rig.state === 'error')
}

export function computePose(rig: CherryIpRig, staticFrame: boolean): Pose {
  const state = rig.state
  const st = FLAT_STATES[state]
  const eyes = BOT_EYES[state]
  const [pace, flex] = CHERRY_IP_SHAPES[rig.shape].personality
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

export interface CherryIpAccentItem {
  opacity: number
  transform?: CherryIpTransform
  d?: string
}

export interface CherryIpAccentsFrame {
  visible: boolean
  dots: [CherryIpAccentItem, CherryIpAccentItem]
  stars: [CherryIpAccentItem, CherryIpAccentItem]
  lines: [CherryIpAccentItem, CherryIpAccentItem]
}

/**
 * Pure platform-independent render frame.
 *
 * Explicit layer z-order (bottom to top):
 * 1. Inside the spirit transform group (`spiritTransform`):
 *    a. `extra` (accessories/tails/rings drawn underneath the body silhouette)
 *    b. `bodyPath`
 *    c. `blushL`, `blushR`
 *    d. `eyeLPath`, `eyeRPath`
 *    e. `xEyes` (transformed by `xEyesTransform`)
 * 2. Outside the spirit transform group (untransformed viewBox coordinates):
 *    f. `accents` (`dots`, `stars`, `lines`)
 */
export interface CherryIpFrame {
  bodyPath: string
  extra: ExtraElementSpec[] | undefined
  spiritTransform: CherryIpTransform
  eyeLPath: string
  eyeRPath: string
  eyeOpacity: number
  blushL: { cx: number; cy: number }
  blushR: { cx: number; cy: number }
  blushOpacity: number
  xEyesOpacity: number
  xEyesTransform: CherryIpTransform
  accents: CherryIpAccentsFrame
}

/**
 * Pure platform-independent frame evaluation.
 * Computes all vector paths, transforms, opacities, and micro-accents for the current rig tick.
 * Renderers on Web (SVG DOM), React Native (`react-native-svg`), or Canvas/Skia simply draw the returned frame.
 */
export function computeCherryIpFrame(
  rig: CherryIpRig,
  palette: ResolvedCherryIpPalette,
  fixed: boolean,
  random = Math.random
): CherryIpFrame {
  const key = rig.state
  const st = FLAT_STATES[key]
  const t = fixed ? STILL_TIME[key] : rig.age
  let pose = computePose(rig, fixed)
  if (rig.from && !fixed && rig.age < 1.4) {
    pose = blendPose(rig.from, pose, rig.age, key)
  } else if (!fixed) {
    rig.from = null
  }
  if (!fixed) {
    rig.lastPose = pose
  }

  const canBlink = !fixed && st.canBlink && rig.touch > 0.66
  if (canBlink && rig.elapsed >= rig.nextBlink) {
    rig.blinkStart = rig.elapsed
    rig.doubleBlink = key === 'idle' && random() < 0.18
    rig.nextBlink = rig.elapsed + 2.72 + random() * 2.38
  }
  const bt = rig.elapsed - rig.blinkStart
  const close = canBlink ? Math.max(eyelid(bt), rig.doubleBlink ? eyelid(bt - 0.268) : 0) : 0

  const def = CHERRY_IP_SHAPES[rig.shape]
  const [offsetX, offsetY] = def.eyeOffset
  const { x, y, tilt, sx, sy, stretch, wave, lag, tuck, gx, gy } = pose

  const bodyPath = def.path(wave, stretch, lag, tuck)
  const extra = def.extra?.(palette, wave, stretch, lag, tuck)

  const cross = clamp(pose.cross)
  const eyeOpacity = round(1 - smooth(0.04, 0.79, cross))
  const xEyesOpacity = round(smooth(0.18, 0.97, cross))
  const xSize = round(0.54 + 0.46 * cross)
  const xEyesTransform: CherryIpTransform = {
    tx: offsetX,
    ty: offsetY,
    sx: xSize,
    sy: xSize,
    pivotX: 111,
    pivotY: 98
  }

  const lid = Math.max(0.11, 1 - close * 0.89)
  const shiftX = offsetX + gx
  const shiftY = offsetY + gy + 1.05 * close
  const eyeLPath = pathFrom24(
    pose.left,
    pose.lx + shiftX,
    pose.ly + shiftY,
    pose.lw * (1 + close * 0.1),
    Math.max(0.1, pose.lh * lid)
  )
  const eyeRPath = pathFrom24(
    pose.right,
    pose.rx + shiftX,
    pose.ry + shiftY,
    pose.rw * (1 + close * 0.1),
    Math.max(0.1, pose.rh * lid)
  )

  const blushL = { cx: round(79 + offsetX + gx * 0.47), cy: round(114 + offsetY + gy * 0.35) }
  const blushR = { cx: round(143 + offsetX + gx * 0.47), cy: round(112 + offsetY + gy * 0.35) }
  const blushOpacity = round(clamp(pose.blush + 0.12 * bell(rig.touch, 0.07, 0.26, 0.53)))

  const spiritTransform: CherryIpTransform = {
    tx: round(x),
    ty: round(y),
    rotate: round(tilt),
    sx: Number(sx.toFixed(4)),
    sy: Number(sy.toFixed(4)),
    pivotX: 100,
    pivotY: 106
  }

  const tiny = rig.numericSize < 48
  const visible = !tiny && (key === 'thinking' || key === 'running' || (key === 'success' && t < 0.84))
  const dots: [CherryIpAccentItem, CherryIpAccentItem] = [{ opacity: 0 }, { opacity: 0 }]
  const stars: [CherryIpAccentItem, CherryIpAccentItem] = [{ opacity: 0 }, { opacity: 0 }]
  const lines: [CherryIpAccentItem, CherryIpAccentItem] = [{ opacity: 0 }, { opacity: 0 }]

  if (visible) {
    const thinking = key === 'thinking'
    const running = key === 'running'
    const win = key === 'success'
    const cycle = phase(t, 3.72)
    const narrow = Boolean(def.narrow)

    for (let i = 0; i < 2; i += 1) {
      const a = thinking ? pulse(cycle, 0.18 + 0.19 * i, 0.36 + 0.19 * i, 1.04 + 0.08 * i, 1.37 + 0.09 * i) : 0
      const dotScale = round(0.64 + 0.36 * a)
      dots[i] = {
        opacity: round(a),
        transform: a
          ? {
              tx: 159 + i * 12,
              ty: round(51 - i * 13 + (1 - a) * 5),
              sx: dotScale,
              sy: dotScale
            }
          : undefined
      }

      const sdt = t - (i ? 0.31 : 0.19)
      const k = win ? pulse(sdt, 0, 0.14, 0.19, 0.52) : 0
      let starTransform: CherryIpTransform | undefined
      if (k) {
        const advance = smooth(0, 0.55, sdt)
        const sxPos = i ? 34 - advance * 9 : 164 + advance * 11
        const syPos = (i ? 57 : 50) - advance * 18
        const starScale = round(k * (i ? 0.69 : 1.04))
        starTransform = {
          tx: round(sxPos),
          ty: round(syPos),
          rotate: round(-16 + advance * 41),
          sx: starScale,
          sy: starScale
        }
      }
      stars[i] = { opacity: round(k), transform: starTransform }

      const dPhase = phase(t, 1.36) - 0.17 - 0.105 * i
      const on = running ? pulse(dPhase, 0, 0.085, 0.188, 0.365) : 0
      let lineD: string | undefined
      if (on) {
        const tip = (narrow ? 21 : 33) - 11 * smooth(0, 0.38, dPhase)
        const span = (i ? 10 : 15) * on
        lineD = `M${round(Math.max(3, tip - span))} ${105 + i * 14} L${round(tip)} ${103 + i * 14}`
      }
      lines[i] = { opacity: round(on * 0.88), d: lineD }
    }
  }

  return {
    bodyPath,
    extra,
    spiritTransform,
    eyeLPath,
    eyeRPath,
    eyeOpacity,
    blushL,
    blushR,
    blushOpacity,
    xEyesOpacity,
    xEyesTransform,
    accents: { visible, dots, stars, lines }
  }
}
