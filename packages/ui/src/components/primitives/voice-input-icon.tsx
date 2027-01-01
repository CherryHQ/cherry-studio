import { animate, motion, type MotionValue, type Transition, useMotionValue, useTransform } from 'motion/react'
import { type ComponentProps, useEffect, useSyncExternalStore } from 'react'

import { cn } from '../../lib/utils'

const MORPH_TRANSITION: Transition = { duration: 0.68, ease: [0.65, 0, 0.35, 1] }
const MAX_FRAME_DELTA_MS = 100
// Morph position where the microphone is gone and only the middle line is left.
const MIDDLE_LINE_PROGRESS = 0.45
// Levels at or below the first value count as background noise, at or above the second as full volume.
const QUIET_DB = -55
const LOUD_DB = -25
const LEVEL_ATTACK_MS = 60
const LEVEL_RELEASE_MS = 220
const QUIET_BAR_SCALE = 0.35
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

/** Loudness of the current audio frame, from 0 (background noise) to 1 (full volume). */
function readLevel(analyser: AnalyserNode, samples: Float32Array<ArrayBuffer>): number {
  analyser.getFloatTimeDomainData(samples)
  let power = 0
  for (const sample of samples) power += sample * sample
  return clamp01((10 * Math.log10(power / samples.length) - QUIET_DB) / (LOUD_DB - QUIET_DB))
}

function waveScale(
  progress: number,
  clockMs: number,
  level: number,
  freqHz: number,
  phaseRad: number,
  amplitude: number,
  reducedMotion: boolean
): number {
  if (reducedMotion) return QUIET_BAR_SCALE
  const sway = amplitude * lerp(0.2, 1, level) * Math.sin((clockMs / 1000) * Math.PI * 2 * freqHz + phaseRad)
  return lerp(QUIET_BAR_SCALE, 1, level) + sway * windowProgress(progress, 0.85, 1)
}

function WaveBar({
  progress,
  clockMs,
  level,
  reducedMotion,
  spec
}: {
  progress: MotionValue<number>
  clockMs: MotionValue<number>
  level: MotionValue<number>
  reducedMotion: boolean
  spec: WaveBarSpec
}) {
  const pathData = useTransform([progress, clockMs, level], ([v, ms, volume]: number[]) => {
    const enter = windowProgress(v, spec.start, spec.end)
    const half = spec.halfHeight * enter * waveScale(v, ms, volume, spec.freqHz, spec.phaseRad, 0.32, reducedMotion)
    return `M${spec.x} ${roundCoord(12 - half)}L${spec.x} ${roundCoord(12 + half)}`
  })
  const opacity = useTransform(progress, (v) => strokeOpacity(windowProgress(v, spec.start, spec.end)))

  return <motion.path d={pathData} opacity={opacity} />
}

export interface VoiceInputIconProps extends Omit<ComponentProps<'svg'>, 'children'> {
  /** Morphs the microphone into a 5-bar waveform while listening. */
  listening?: boolean
  /** Shows a spinner instead. When listening follows, the waveform unfolds from the middle line. */
  busy?: boolean
  /** Live microphone signal whose volume sets the bar height. Without it the bars stay low. */
  analyser?: AnalyserNode
  size?: number
  strokeWidth?: number
}

export function VoiceInputIcon({
  listening = false,
  busy = false,
  analyser,
  size = 24,
  strokeWidth = 2,
  className,
  ...props
}: VoiceInputIconProps) {
  const reducedMotion = useSyncExternalStore(subscribeReducedMotion, getReducedMotion, () => false)
  const progress = useMotionValue(listening ? 1 : 0)
  const clockMs = useMotionValue(0)
  const level = useMotionValue(0)

  useEffect(() => {
    if (busy) {
      progress.set(MIDDLE_LINE_PROGRESS)
      return
    }
    const target = listening ? 1 : 0
    // Without a recording to show, the microphone returns at once.
    if (!listening && progress.get() === MIDDLE_LINE_PROGRESS) progress.set(target)
    if (progress.get() === target && !progress.isAnimating()) return
    const controls = animate(progress, target, reducedMotion ? { duration: 0 } : MORPH_TRANSITION)
    return () => controls.stop()
  }, [busy, listening, progress, reducedMotion])

  // Read the volume and drive the clock only while listening and visible to avoid idle RAF overhead.
  useEffect(() => {
    if (!listening || reducedMotion) return

    let frameId = 0
    let lastTimestamp: number | null = null
    const samples = analyser && new Float32Array(analyser.fftSize)
    level.set(0)

    const tick = (timestamp: number) => {
      if (lastTimestamp !== null) {
        const delta = Math.min(MAX_FRAME_DELTA_MS, Math.max(0, timestamp - lastTimestamp))
        clockMs.set(clockMs.get() + delta)
        if (analyser && samples) {
          const volume = readLevel(analyser, samples)
          const settleMs = volume > level.get() ? LEVEL_ATTACK_MS : LEVEL_RELEASE_MS
          level.set(lerp(level.get(), volume, 1 - Math.exp(-delta / settleMs)))
        }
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
  }, [analyser, clockMs, level, listening, reducedMotion])

  const capsule = useTransform([progress, clockMs, level], ([v, ms, volume]: number[]) => {
    const t = windowProgress(v, 0.1, 0.7)
    const width = lerp(6, 0.01, t)
    const height = lerp(13, 15 * waveScale(v, ms, volume, 1.1, 0, 0.28, reducedMotion), t)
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
      data-state={busy ? 'busy' : listening ? 'listening' : 'idle'}
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cn('shrink-0', busy && 'motion-safe:animate-spin', className)}
      {...props}>
      {busy && <path d="M21 12a9 9 0 1 1-6.219-8.56" />}
      <g visibility={busy ? 'hidden' : undefined}>
        <motion.path
          d="M5 10v2a7 7 0 0 0 14 0v-2"
          style={{ pathLength: cradleLength, pathOffset: cradleOffset, opacity: cradleOpacity }}
        />
        <motion.path d={stemPath} opacity={stemOpacity} />
        <motion.rect x={capsuleX} y={capsuleY} width={capsuleWidth} height={capsuleHeight} rx={capsuleRx} />
        {SIDE_BARS.map((spec) => (
          <WaveBar
            key={spec.x}
            progress={progress}
            clockMs={clockMs}
            level={level}
            reducedMotion={reducedMotion}
            spec={spec}
          />
        ))}
      </g>
    </svg>
  )
}
