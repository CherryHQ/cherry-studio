import { useReducedMotion } from 'motion/react'
import { useEffect, useRef } from 'react'

import { cn } from '@cherrystudio/ui/lib/utils'
import type { VoiceRealtimePhase } from '@shared/ai/voice'

import { advanceVoiceEnvelope, sampleAnalyserLevel, voiceBarScale, voiceVisualMode } from './voiceAudioEnvelope'

const BARS = [0, 1, 2] as const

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
      for (const index of BARS) {
        const bar = elements[index] as HTMLElement
        if (isConnecting) {
          const wave = reducedMotion ? 0.45 : 0.28 + 0.62 * (0.5 + 0.5 * Math.sin(state.time * 5.2 - index * 0.9))
          bar.style.transform = `scaleY(${wave})`
          continue
        }
        bar.style.transform = `scaleY(${voiceBarScale(mode, state, index, BARS.length)})`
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
      {BARS.map((index) => (
        <span key={index} className="h-full w-[2.5px] rounded-full bg-current" />
      ))}
    </div>
  )
}
