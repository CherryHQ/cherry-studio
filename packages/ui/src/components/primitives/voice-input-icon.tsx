import { animate, motion, type MotionValue, type Transition, useMotionValue, useTransform } from 'motion/react'
import { type ComponentProps, useEffect, useSyncExternalStore } from 'react'

import { cn } from '../../lib/utils'

const MORPH_TRANSITION: Transition = { duration: 0.68, ease: [0.65, 0, 0.35, 1] }
const MAX_FRAME_DELTA_MS = 100
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)'

interface WaveBarSpec {
  readonly x: number
  readonly halfHeight: number
  readonly start: number
  readonly end: number
  readonly freqHz: number
  readonly phaseRad: number
}

const SIDE_BARS: readonly WaveBarSpec[] = [
  { x: 4, halfHeight: 2.2, start: 0.54, end: 0.94, freqHz: 1.7, phaseRad: 0.2 },
  { x: 8, halfHeight: 5.0, start: 0.42, end: 0.82, freqHz: 1.3, phaseRad: 1.9 },
  { x: 16, halfHeight: 5.0, start: 0.42, end: 0.82, freqHz: 1.5, phaseRad: 3.4 },
  { x: 20, halfHeight: 2.2, start: 0.54, end: 0.94, freqHz: 1.9, phaseRad: 4.6 }
]

const clamp01 = (value: number) => Math.min(1, Math.max(0, value))
const lerp = (from: number, to: number, t: number) => from + (to - from) * t
const smoothstep = (t: number) => t * t * (3 - 2 * t)
const windowProgress = (value: number, from: number, to: number) => smoothstep(clamp01((value - from) / (to - from)))
const roundCoord = (value: number) => Math.round(value * 1000) / 1000
const strokeOpacity = (length: number) => clamp01(length * 6)

// Motion's `useReducedMotion` reads the preference only on mount, so a mounted icon would miss later changes.
function subscribeReducedMotion(onChange: () => void) {
  const query = window.matchMedia?.(REDUCED_MOTION_QUERY)
  query?.addEventListener('change', onChange)
  return () => query?.removeEventListener('change', onChange)
}
const getReducedMotion = () => window.matchMedia?.(REDUCED_MOTION_QUERY).matches ?? false

function waveScale(
  progress: number,
  clockMs: number,
  freqHz: number,
  phaseRad: number,
  amplitude: number,
  reducedMotion: boolean
): number {
  if (reducedMotion) return 1
  return (
    1 + amplitude * windowProgress(progress, 0.85, 1) * Math.sin((clockMs / 1000) * Math.PI * 2 * freqHz + phaseRad)
  )
}

function WaveBar({
  progress,
  clockMs,
  reducedMotion,
  spec
}: {
  progress: MotionValue<number>
  clockMs: MotionValue<number>
  reducedMotion: boolean
  spec: WaveBarSpec
}) {
  const pathData = useTransform([progress, clockMs], ([v, ms]: number[]) => {
    const enter = windowProgress(v, spec.start, spec.end)
    const half = spec.halfHeight * enter * waveScale(v, ms, spec.freqHz, spec.phaseRad, 0.32, reducedMotion)
    return `M${spec.x} ${roundCoord(12 - half)}L${spec.x} ${roundCoord(12 + half)}`
  })
  const opacity = useTransform(progress, (v) => strokeOpacity(windowProgress(v, spec.start, spec.end)))

  return <motion.path d={pathData} opacity={opacity} />
}

export interface VoiceInputIconProps extends Omit<ComponentProps<'svg'>, 'children'> {
  /** Morphs the microphone into an animated 5-bar waveform while listening. */
  listening?: boolean
  size?: number
  strokeWidth?: number
}

export function VoiceInputIcon({
  listening = false,
  size = 24,
  strokeWidth = 2,
  className,
  ...props
}: VoiceInputIconProps) {
  const reducedMotion = useSyncExternalStore(subscribeReducedMotion, getReducedMotion, () => false)
  const progress = useMotionValue(listening ? 1 : 0)
  const clockMs = useMotionValue(0)

  useEffect(() => {
    const target = listening ? 1 : 0
    if (progress.get() === target && !progress.isAnimating()) return
    const controls = animate(progress, target, reducedMotion ? { duration: 0 } : MORPH_TRANSITION)
    return () => controls.stop()
  }, [listening, progress, reducedMotion])

  // Drive the breathing clock only while actively listening and visible to avoid idle RAF overhead.
  useEffect(() => {
    if (!listening || reducedMotion) return

    let frameId = 0
    let lastTimestamp: number | null = null

    const tick = (timestamp: number) => {
      if (lastTimestamp !== null) {
        clockMs.set(clockMs.get() + Math.min(MAX_FRAME_DELTA_MS, Math.max(0, timestamp - lastTimestamp)))
      }
      lastTimestamp = timestamp
      frameId = requestAnimationFrame(tick)
    }

    const syncVisibility = () => {
      cancelAnimationFrame(frameId)
      frameId = 0
      lastTimestamp = null
      if (!document.hidden) {
        frameId = requestAnimationFrame(tick)
      }
    }

    syncVisibility()
    document.addEventListener('visibilitychange', syncVisibility)
    return () => {
      cancelAnimationFrame(frameId)
      document.removeEventListener('visibilitychange', syncVisibility)
    }
  }, [clockMs, listening, reducedMotion])

  const capsule = useTransform([progress, clockMs], ([v, ms]: number[]) => {
    const t = windowProgress(v, 0.1, 0.7)
    const width = lerp(6, 0.01, t)
    const height = lerp(13, 15 * waveScale(v, ms, 1.1, 0, 0.28, reducedMotion), t)
    const cy = lerp(8.5, 12, t)
    return {
      x: roundCoord(12 - width / 2),
      y: roundCoord(cy - height / 2),
      width: roundCoord(width),
      height: roundCoord(height),
      rx: roundCoord(width / 2)
    }
  })

  const capsuleX = useTransform(capsule, (box) => box.x)
  const capsuleY = useTransform(capsule, (box) => box.y)
  const capsuleWidth = useTransform(capsule, (box) => box.width)
  const capsuleHeight = useTransform(capsule, (box) => box.height)
  const capsuleRx = useTransform(capsule, (box) => box.rx)

  const cradleLength = useTransform(progress, (v) => 1 - windowProgress(v, 0, 0.45))
  const cradleOffset = useTransform(cradleLength, (length) => (1 - length) / 2)
  const cradleOpacity = useTransform(cradleLength, strokeOpacity)

  const stemPath = useTransform(progress, (v) => {
    const k = 1 - windowProgress(v, 0, 0.35)
    return `M12 19V${roundCoord(19 + 3 * k)}`
  })
  const stemOpacity = useTransform(progress, (v) => 1 - windowProgress(v, 0.15, 0.35))

  return (
    <svg
      data-slot="voice-input-icon"
      data-state={listening ? 'listening' : 'idle'}
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cn('shrink-0', className)}
      {...props}>
      <motion.path
        d="M5 10v2a7 7 0 0 0 14 0v-2"
        style={{ pathLength: cradleLength, pathOffset: cradleOffset, opacity: cradleOpacity }}
      />
      <motion.path d={stemPath} opacity={stemOpacity} />
      <motion.rect x={capsuleX} y={capsuleY} width={capsuleWidth} height={capsuleHeight} rx={capsuleRx} />
      {SIDE_BARS.map((spec) => (
        <WaveBar key={spec.x} progress={progress} clockMs={clockMs} reducedMotion={reducedMotion} spec={spec} />
      ))}
    </svg>
  )
}
