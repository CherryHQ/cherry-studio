import { useReducedMotion } from 'motion/react'
import { useEffect, useRef } from 'react'

import { cn } from '@cherrystudio/ui/lib/utils'
import type { VoiceRealtimePhase } from '@shared/ai/voice'

import { advanceVoiceEnvelope, sampleAnalyserLevel, voiceBarScale, voiceVisualMode } from './voiceAudioEnvelope'

const COMPACT_BARS = [0, 1, 2] as const
const ORB_WAVE_BARS = [0, 1, 2, 3, 4] as const

interface RealtimeVoiceVisualizerProps {
  phase: VoiceRealtimePhase
  muted: boolean
  inputAnalyser?: AnalyserNode
  outputAnalyser?: AnalyserNode
}

export function RealtimeVoiceVisualizer({ phase, muted, inputAnalyser, outputAnalyser }: RealtimeVoiceVisualizerProps) {
  const reducedMotion = useReducedMotion()
  const bars = useRef<HTMLDivElement>(null)
  const isConnecting = phase === 'connecting' || phase === 'reconnecting'
  const mode = voiceVisualMode(phase, muted)
  const analyser = mode === 'speaking' ? outputAnalyser : mode === 'listening' ? inputAnalyser : undefined

  useEffect(() => {
    const elements = bars.current?.children
    if (!elements) return
    let state = { level: 0, peak: 0, time: 0 }
    const paint = () => {
      for (const index of COMPACT_BARS) {
        const bar = elements[index] as HTMLElement
        if (isConnecting) {
          const wave = reducedMotion ? 0.45 : 0.28 + 0.62 * (0.5 + 0.5 * Math.sin(state.time * 5.2 - index * 0.9))
          bar.style.transform = `scaleY(${wave})`
          continue
        }
        bar.style.transform = `scaleY(${voiceBarScale(mode, state, index, COMPACT_BARS.length)})`
      }
    }
    if (reducedMotion || (!isConnecting && (mode === 'idle' || mode === 'muted'))) {
      state.level = 0.4
      paint()
      return
    }

    const buffer = analyser && new Uint8Array(analyser.fftSize)
    let lastTime = performance.now()
    let frame: number
    const tick = (now: number) => {
      const dt = Math.max(0, (now - lastTime) / 1000)
      const level = analyser && buffer ? sampleAnalyserLevel(analyser, buffer) : 0
      state = isConnecting ? { level: 0.4, peak: 0.4, time: state.time + dt } : advanceVoiceEnvelope(state, dt, level)
      lastTime = now
      paint()
      frame = window.requestAnimationFrame(tick)
    }
    tick(lastTime)
    return () => window.cancelAnimationFrame(frame)
  }, [analyser, isConnecting, mode, reducedMotion])

  return (
    <div
      ref={bars}
      aria-hidden="true"
      className={cn(
        'flex h-3.5 shrink-0 items-center gap-[2.5px] text-info',
        (mode === 'muted' || (!isConnecting && mode === 'idle')) && 'text-muted-foreground'
      )}>
      {COMPACT_BARS.map((index) => (
        <span key={index} className="h-full w-[2.5px] rounded-full bg-current" />
      ))}
    </div>
  )
}

interface RealtimeVoiceOrbProps extends RealtimeVoiceVisualizerProps {
  size?: 'md' | 'sm'
  className?: string
}

/**
 * Codex-inspired luminous sky-blue fluid orb with an integrated live audio waveform.
 * Animates smoothly at 60fps from real mic/output AnalyserNode levels (or phase rhythm in WebRTC/connecting states).
 */
export function RealtimeVoiceOrb({
  phase,
  muted,
  inputAnalyser,
  outputAnalyser,
  size = 'md',
  className
}: RealtimeVoiceOrbProps) {
  const reducedMotion = Boolean(useReducedMotion())
  const orbRef = useRef<HTMLDivElement>(null)
  const cloudRef = useRef<HTMLDivElement>(null)
  const barsRef = useRef<HTMLDivElement>(null)
  const isConnecting = phase === 'connecting' || phase === 'reconnecting'
  const isError = phase === 'error'
  const mode = voiceVisualMode(phase, muted)
  const analyser = mode === 'speaking' ? outputAnalyser : mode === 'listening' ? inputAnalyser : undefined

  useEffect(() => {
    const orb = orbRef.current
    const cloud = cloudRef.current
    const barElements = barsRef.current?.children
    if (!orb || !barElements) return

    let state = { level: 0, peak: 0, time: 0 }
    const paint = () => {
      const energy = isConnecting
        ? 0.25 + 0.2 * (0.5 + 0.5 * Math.sin(state.time * 3.4))
        : mode === 'speaking'
          ? Math.max(state.level, 0.35 + 0.25 * (0.5 + 0.5 * Math.sin(state.time * 5.2)))
          : mode === 'pulse'
            ? 0.22 + 0.16 * (0.5 + 0.5 * Math.sin(state.time * 3.8))
            : mode === 'listening'
              ? Math.max(state.level, 0.08 + 0.06 * (0.5 + 0.5 * Math.sin(state.time * 2.1)))
              : 0

      if (!reducedMotion) {
        const scale = 1 + energy * 0.08
        orb.style.transform = `scale(${scale.toFixed(4)})`
        if (cloud) {
          const angle = (state.time * (mode === 'speaking' ? 26 : 12)) % 360
          const driftX = Math.sin(state.time * 1.1) * 5
          const driftY = Math.cos(state.time * 0.9) * 4
          cloud.style.transform = `translate(${driftX.toFixed(1)}%, ${driftY.toFixed(1)}%) rotate(${angle.toFixed(1)}deg) scale(${(1.16 + energy * 0.12).toFixed(3)})`
        }
      } else {
        orb.style.transform = 'scale(1)'
      }

      for (const index of ORB_WAVE_BARS) {
        const bar = barElements[index] as HTMLElement | undefined
        if (!bar) continue
        if (reducedMotion || isError || mode === 'muted' || (!isConnecting && mode === 'idle')) {
          const resting = index === 2 ? 0.34 : index === 1 || index === 3 ? 0.24 : 0.18
          bar.style.transform = `scaleY(${resting})`
          continue
        }
        if (isConnecting) {
          const wave = 0.24 + 0.56 * (0.5 + 0.5 * Math.sin(state.time * 5.0 - index * 0.7))
          bar.style.transform = `scaleY(${wave.toFixed(3)})`
          continue
        }
        const wave = voiceBarScale(
          mode,
          { ...state, level: Math.max(state.level, energy * 0.72) },
          index,
          ORB_WAVE_BARS.length
        )
        bar.style.transform = `scaleY(${wave.toFixed(3)})`
      }
    }

    if (reducedMotion || isError || (!isConnecting && (mode === 'idle' || mode === 'muted'))) {
      paint()
      return
    }

    const buffer = analyser && new Uint8Array(analyser.fftSize)
    let lastTime = performance.now()
    let frame = 0
    const tick = (now: number) => {
      const dt = Math.max(0, (now - lastTime) / 1000)
      const level = analyser && buffer ? sampleAnalyserLevel(analyser, buffer) : 0
      state = isConnecting ? { level: 0.3, peak: 0.3, time: state.time + dt } : advanceVoiceEnvelope(state, dt, level)
      lastTime = now
      paint()
      frame = window.requestAnimationFrame(tick)
    }
    tick(lastTime)
    return () => window.cancelAnimationFrame(frame)
  }, [analyser, isConnecting, isError, mode, reducedMotion])

  const dimensions = size === 'sm' ? 'size-8' : 'size-[68px]'
  const barHeight = size === 'sm' ? 'h-3.5 gap-[2px]' : 'h-6 gap-[3px]'
  const barWidth = size === 'sm' ? 'w-[2px]' : 'w-[3px]'

  return (
    <div
      ref={orbRef}
      aria-hidden="true"
      className={cn(
        'relative flex shrink-0 items-center justify-center overflow-hidden rounded-full transition-shadow duration-300 select-none',
        dimensions,
        isError
          ? 'shadow-[0_6px_22px_rgba(239,68,68,0.28)]'
          : muted
            ? 'shadow-[0_4px_16px_rgba(100,116,139,0.22)]'
            : 'shadow-[0_8px_28px_rgba(37,99,235,0.24)]',
        className
      )}
      style={{
        background: isError
          ? 'radial-gradient(circle at 32% 28%, #fca5a5 0%, #ef4444 55%, #b91c1c 100%)'
          : muted
            ? 'radial-gradient(circle at 32% 28%, #e2e8f0 0%, #94a3b8 55%, #64748b 100%)'
            : 'radial-gradient(circle at 30% 24%, #93c5fd 0%, #3b82f6 44%, #1d4ed8 100%)'
      }}>
      <div
        ref={cloudRef}
        className="pointer-events-none absolute -inset-2 opacity-90"
        style={{
          background: isError
            ? 'radial-gradient(ellipse 68% 48% at 72% 76%, rgba(254,226,226,0.75) 0%, rgba(254,226,226,0) 68%), radial-gradient(ellipse 55% 40% at 24% 26%, rgba(255,255,255,0.5) 0%, rgba(255,255,255,0) 62%)'
            : muted
              ? 'radial-gradient(ellipse 68% 48% at 72% 76%, rgba(248,250,252,0.72) 0%, rgba(248,250,252,0) 68%), radial-gradient(ellipse 55% 40% at 24% 26%, rgba(255,255,255,0.45) 0%, rgba(255,255,255,0) 62%)'
              : 'radial-gradient(ellipse 74% 52% at 70% 78%, rgba(255,255,255,0.92) 0%, rgba(224,242,254,0.58) 38%, rgba(59,130,246,0) 72%), radial-gradient(ellipse 52% 38% at 24% 22%, rgba(219,234,254,0.68) 0%, rgba(59,130,246,0) 65%), radial-gradient(ellipse 46% 42% at 68% 28%, rgba(96,165,250,0.65) 0%, rgba(37,99,235,0) 68%)'
        }}
      />
      <div
        className="pointer-events-none absolute inset-0 rounded-full"
        style={{
          boxShadow: 'inset 0 1px 2px rgba(255,255,255,0.55), inset 0 -4px 10px rgba(30,64,175,0.18)'
        }}
      />
      <div ref={barsRef} className={cn('relative z-1 flex items-center', barHeight)}>
        {ORB_WAVE_BARS.map((index) => (
          <span
            key={index}
            className={cn(
              'h-full origin-center rounded-full bg-white/92 shadow-[0_1px_3px_rgba(30,58,138,0.28)]',
              barWidth
            )}
          />
        ))}
      </div>
    </div>
  )
}
