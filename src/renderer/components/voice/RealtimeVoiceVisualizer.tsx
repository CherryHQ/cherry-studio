import { useReducedMotion } from 'motion/react'
import { useEffect, useRef } from 'react'

import { Button, Tooltip } from '@cherrystudio/ui'
import type { VoiceRealtimePhase } from '@shared/ai/voice'

import {
  advanceVoiceEnvelope,
  computeMonochromeBarScale,
  sampleAnalyserLevel,
  type VoiceEnvelopeState,
  voiceRealtimePhaseToCode
} from './voiceAudioEnvelope'

const BAR_COUNT = 24
const BAR_INDICES = Array.from({ length: BAR_COUNT }, (_, index) => index)

export interface RealtimeVoiceVisualizerProps {
  phase: VoiceRealtimePhase
  inputAnalyser?: AnalyserNode
  outputAnalyser?: AnalyserNode
  height?: number
  interruptLabel?: string
  onInterrupt?: () => void
}

export function RealtimeVoiceVisualizer({
  phase,
  inputAnalyser,
  outputAnalyser,
  height = 56,
  interruptLabel,
  onInterrupt
}: RealtimeVoiceVisualizerProps) {
  const reducedMotion = Boolean(useReducedMotion())
  const barRefs = useRef<Array<HTMLSpanElement | null>>([])
  const envelopeRef = useRef<VoiceEnvelopeState>({ level: 0, peak: 0, presence: 0, time: 0 })

  const phaseCode = voiceRealtimePhaseToCode(phase)
  const canInterrupt = Boolean(onInterrupt && interruptLabel && (phase === 'speaking' || phase === 'thinking'))
  const barHeight = Math.min(84, Math.max(20, height - 12))
  const analyser = phase === 'speaking' ? (outputAnalyser ?? inputAnalyser) : (inputAnalyser ?? outputAnalyser)

  useEffect(() => {
    const paint = (state: VoiceEnvelopeState) => {
      for (let index = 0; index < BAR_COUNT; index++) {
        const element = barRefs.current[index]
        if (!element) continue
        const scale = computeMonochromeBarScale({
          audioLevel: state.level,
          audioPeak: state.peak,
          count: BAR_COUNT,
          index,
          phaseCode,
          reducedMotion,
          time: state.time
        })
        element.style.transform = `scaleY(${scale})`
        element.style.opacity = String(state.presence * (0.28 + 0.72 * scale))
      }
    }

    if (reducedMotion || phaseCode === 0) {
      envelopeRef.current = advanceVoiceEnvelope(envelopeRef.current, {
        dtSeconds: 0.016,
        phaseCode,
        rawLevel: 0,
        reducedMotion: true
      })
      paint(envelopeRef.current)
      return
    }

    let rafId = 0
    let lastTimeMs = performance.now()
    const tick = (nowMs: number) => {
      const dtSeconds = Math.max(0, (nowMs - lastTimeMs) / 1000)
      lastTimeMs = nowMs
      const rawLevel = phaseCode === 2 ? sampleAnalyserLevel(analyser) : 0
      envelopeRef.current = advanceVoiceEnvelope(envelopeRef.current, {
        dtSeconds,
        phaseCode,
        rawLevel,
        reducedMotion: false
      })
      paint(envelopeRef.current)
      rafId = window.requestAnimationFrame(tick)
    }

    rafId = window.requestAnimationFrame(tick)
    return () => window.cancelAnimationFrame(rafId)
  }, [analyser, phaseCode, reducedMotion])

  const waveform = (
    <div aria-hidden="true" className="relative flex w-full items-center justify-center select-none" style={{ height }}>
      <div className="pointer-events-none absolute h-px w-48 bg-border/60" />
      <div className="flex items-center justify-center gap-1.5">
        {BAR_INDICES.map((index) => (
          <span
            key={index}
            ref={(node) => {
              barRefs.current[index] = node
            }}
            className="w-[3px] rounded-full bg-foreground transition-none"
            style={{
              height: barHeight,
              transform: 'scaleY(0.12)',
              opacity: phaseCode === 0 ? 0 : 0.36
            }}
          />
        ))}
      </div>
    </div>
  )

  if (canInterrupt && interruptLabel && onInterrupt) {
    return (
      <Tooltip content={interruptLabel}>
        <Button
          type="button"
          variant="ghost"
          aria-label={interruptLabel}
          onClick={onInterrupt}
          className="h-auto w-full rounded-2xl px-4 py-1 hover:bg-muted/40">
          {waveform}
        </Button>
      </Tooltip>
    )
  }

  return waveform
}
