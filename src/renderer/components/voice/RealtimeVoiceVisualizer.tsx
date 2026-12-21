import { useReducedMotion } from 'motion/react'
import { useEffect, useRef } from 'react'

import { cn } from '@cherrystudio/ui/lib/utils'
import type { VoiceRealtimePhase } from '@shared/ai/voice'

import { advanceVoiceEnvelope, gateVoiceEnergy, sampleAnalyserLevel, voiceVisualMode } from './voiceAudioEnvelope'

export interface RealtimeVoiceOrbProps {
  phase: VoiceRealtimePhase
  muted: boolean
  inputAnalyser?: AnalyserNode
  outputAnalyser?: AnalyserNode
  getInputLevel?: () => number
  getOutputLevel?: () => number
  size?: 'md' | 'sm'
  className?: string
}

const VERTEX_SHADER_SOURCE = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`

// Flat circular blue-sky & silky drifting white-cloud fragment shader (zero 3D specular highlight or drop halo).
const FRAGMENT_SHADER_SOURCE = `
precision mediump float;
varying vec2 v_uv;

uniform float u_time;
uniform float u_energy;
uniform float u_mode; // 0: active sky, 1: connecting/thinking mist, 2: muted silver-blue, 3: error coral
uniform float u_size;

float hash2(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}

float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float a = hash2(i);
  float b = hash2(i + vec2(1.0, 0.0));
  float c = hash2(i + vec2(0.0, 1.0));
  float d = hash2(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float fbm(vec2 p, float gain) {
  float value = 0.0;
  float amp = 0.54;
  mat2 rot = mat2(0.80, -0.60, 0.60, 0.80);
  for (int i = 0; i < 3; i++) {
    value += amp * vnoise(p);
    p = rot * p * 1.92 + vec2(9.4, 5.7);
    amp *= gain;
  }
  return value;
}

void main() {
  // Flip Y so upper-left is rich cobalt sky and lower-right is sunlit cloud veil.
  vec2 xy = vec2(v_uv.x, -v_uv.y);
  float r = length(xy);
  float aa = 2.0 / max(u_size, 32.0);
  float alpha = 1.0 - smoothstep(1.0 - aa * 1.4, 1.0 + aa * 0.4, r);
  if (alpha <= 0.001) {
    gl_FragColor = vec4(0.0);
    return;
  }

  // Rotate ~35deg and stretch gently along the diagonal wind axis for silky feathered cloud wisps.
  vec2 wind = vec2(0.82 * xy.x + 0.57 * xy.y, -0.57 * xy.x + 0.82 * xy.y);
  vec2 p = vec2(wind.x * 0.85 + 0.6, wind.y * 1.55 + 0.3);

  float t = u_time;
  float e = u_energy;

  vec2 q = vec2(
    fbm(p + vec2(t * 0.16, -t * 0.11), 0.44),
    fbm(p + vec2(4.1 - t * 0.12, 1.9 + t * 0.14), 0.44)
  );
  float warp = 1.35 + e * 0.50;
  vec2 m = vec2(
    fbm(p + warp * q + vec2(1.4 + t * 0.09, 6.2 - t * 0.08), 0.45),
    fbm(p + warp * q + vec2(5.8 - t * 0.07, 2.5 + t * 0.09), 0.45)
  );

  float f = fbm(p + (1.20 + e * 0.42) * m, 0.42);
  float breeze = xy.x * 0.28 + xy.y * 0.34;
  float veil = smoothstep(0.24, 0.94, f * 0.85 + breeze * 0.46 + e * 0.09);
  float wisp = smoothstep(0.54, 1.02, f * 0.65 + m.y * 0.42 + breeze * 0.38 + e * 0.13);

  vec3 cDeep = vec3(0.14, 0.38, 0.92);
  vec3 cMid  = vec3(0.36, 0.59, 0.98);
  vec3 cSoft = vec3(0.78, 0.87, 0.99);
  vec3 cHigh = vec3(0.97, 0.99, 1.00);

  if (u_mode > 2.5) {
    cDeep = vec3(0.80, 0.27, 0.30);
    cMid  = vec3(0.91, 0.48, 0.50);
    cSoft = vec3(0.97, 0.78, 0.79);
    cHigh = vec3(0.99, 0.94, 0.94);
  } else if (u_mode > 1.5) {
    cDeep = vec3(0.50, 0.56, 0.65);
    cMid  = vec3(0.68, 0.73, 0.81);
    cSoft = vec3(0.86, 0.89, 0.94);
    cHigh = vec3(0.95, 0.97, 0.99);
  } else if (u_mode > 0.5) {
    cDeep = vec3(0.24, 0.48, 0.91);
    cMid  = vec3(0.46, 0.68, 0.98);
    cSoft = vec3(0.83, 0.90, 0.99);
    cHigh = vec3(0.96, 0.98, 1.00);
  }

  float skyT = smoothstep(-0.6, 0.9, m.x * 0.75 + xy.y * 0.35 + xy.x * 0.25);
  vec3 col = mix(cDeep, cMid, skyT);
  col = mix(col, cSoft, veil * 0.86);
  col = mix(col, cHigh, wisp * 0.82);
  col = clamp(col + e * 0.05 * wisp, 0.0, 1.0);

  // Premultiplied alpha avoids dark border fringes on light and dark backgrounds.
  gl_FragColor = vec4(col * alpha, alpha);
}
`

interface SkyGlRenderer {
  draw(time: number, energy: number, modeCode: number, backingSize: number): void
  dispose(): void
}

function createSkyGlRenderer(canvas: HTMLCanvasElement): SkyGlRenderer | undefined {
  let gl: WebGLRenderingContext | null = null
  try {
    gl = canvas.getContext('webgl', {
      alpha: true,
      antialias: true,
      premultipliedAlpha: true,
      preserveDrawingBuffer: false,
      powerPreference: 'low-power'
    })
  } catch {
    return undefined
  }
  if (!gl) return undefined

  const compile = (type: number, source: string) => {
    const shader = gl.createShader(type)
    if (!shader) return null
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      gl.deleteShader(shader)
      return null
    }
    return shader
  }

  const vs = compile(gl.VERTEX_SHADER, VERTEX_SHADER_SOURCE)
  const fs = compile(gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SOURCE)
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs)
    if (fs) gl.deleteShader(fs)
    return undefined
  }

  const program = gl.createProgram()
  if (!program) {
    gl.deleteShader(vs)
    gl.deleteShader(fs)
    return undefined
  }
  gl.attachShader(program, vs)
  gl.attachShader(program, fs)
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program)
    gl.deleteShader(vs)
    gl.deleteShader(fs)
    return undefined
  }

  const buffer = gl.createBuffer()
  if (!buffer) {
    gl.deleteProgram(program)
    gl.deleteShader(vs)
    gl.deleteShader(fs)
    return undefined
  }

  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)

  const posLoc = gl.getAttribLocation(program, 'a_pos')
  const timeLoc = gl.getUniformLocation(program, 'u_time')
  const energyLoc = gl.getUniformLocation(program, 'u_energy')
  const modeLoc = gl.getUniformLocation(program, 'u_mode')
  const sizeLoc = gl.getUniformLocation(program, 'u_size')

  gl.useProgram(program)
  gl.enableVertexAttribArray(posLoc)
  gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0)
  gl.disable(gl.DEPTH_TEST)
  gl.clearColor(0, 0, 0, 0)

  return {
    draw(time, energy, modeCode, backingSize) {
      if (gl.isContextLost()) return
      gl.viewport(0, 0, backingSize, backingSize)
      gl.clear(gl.COLOR_BUFFER_BIT)
      gl.useProgram(program)
      gl.uniform1f(timeLoc, time)
      gl.uniform1f(energyLoc, energy)
      gl.uniform1f(modeLoc, modeCode)
      gl.uniform1f(sizeLoc, backingSize)
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    },
    dispose() {
      gl.deleteBuffer(buffer)
      gl.deleteProgram(program)
      gl.deleteShader(vs)
      gl.deleteShader(fs)
    }
  }
}

/**
 * Flat circular blue-sky & silky white-cloud voice presence visualizer (Codex / ChatGPT style).
 * Rendered via a lightweight GPU WebGL fragment shader with zero 3D plastic highlight or drop halo,
 * and driven smoothly by real microphone / AI audio energy.
 */
export function RealtimeVoiceOrb({
  phase,
  muted,
  inputAnalyser,
  outputAnalyser,
  getInputLevel,
  getOutputLevel,
  size = 'md',
  className
}: RealtimeVoiceOrbProps) {
  const reducedMotion = Boolean(useReducedMotion())
  const containerRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const rendererRef = useRef<SkyGlRenderer | undefined>(undefined)
  const clockRef = useRef(1.2)

  const isConnecting = phase === 'connecting' || phase === 'reconnecting'
  const isError = phase === 'error'
  const mode = voiceVisualMode(phase, muted)
  const analyser = mode === 'speaking' ? outputAnalyser : mode === 'listening' ? inputAnalyser : undefined
  const levelGetter = mode === 'speaking' ? getOutputLevel : mode === 'listening' ? getInputLevel : undefined

  const px = size === 'sm' ? 32 : 56

  // Initialize and dispose WebGL program once per mount.
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const renderer = createSkyGlRenderer(canvas)
    rendererRef.current = renderer
    return () => {
      rendererRef.current = undefined
      renderer?.dispose()
    }
  }, [])

  useEffect(() => {
    const canvas = canvasRef.current
    const container = containerRef.current
    if (!canvas || !container) return

    const dpr = Math.min(2, window.devicePixelRatio || 1)
    const backing = Math.round(px * dpr)
    if (canvas.width !== backing || canvas.height !== backing) {
      canvas.width = backing
      canvas.height = backing
    }

    const buffer = analyser ? new Uint8Array(analyser.fftSize) : undefined
    const modeCode = isError ? 3 : mode === 'muted' || mode === 'idle' ? 2 : mode === 'pulse' ? 1 : 0
    let state = { level: 0, peak: 0, time: 0 }
    let sawOutputSignal = false

    const paint = (dt: number) => {
      const effectiveLevel =
        mode === 'speaking' && !analyser && !sawOutputSignal
          ? Math.max(state.level, 0.34 + 0.18 * (0.5 + 0.5 * Math.sin(state.time * 4.4)))
          : state.level

      const activeEnergy = gateVoiceEnergy(effectiveLevel)
      const shaderEnergy = mode === 'pulse' ? 0.22 + 0.14 * (0.5 + 0.5 * Math.sin(state.time * 3.0)) : activeEnergy

      if (!reducedMotion && !isError && mode !== 'muted' && mode !== 'idle') {
        const flowSpeed =
          mode === 'speaking' ? 0.55 + activeEnergy * 1.45 : mode === 'pulse' ? 0.7 : 0.24 + activeEnergy * 1.15
        clockRef.current = (clockRef.current + dt * flowSpeed) % 600
      }

      rendererRef.current?.draw(clockRef.current, shaderEnergy, modeCode, backing)

      if (!reducedMotion && (mode === 'listening' || mode === 'speaking' || mode === 'pulse')) {
        const scale =
          mode === 'speaking'
            ? 1 + activeEnergy * 0.065
            : mode === 'pulse'
              ? 1 + 0.02 * (0.5 + 0.5 * Math.sin(state.time * 3.0))
              : 1 + activeEnergy * 0.045
        container.style.transform = `scale(${scale.toFixed(4)})`
      } else {
        container.style.transform = 'scale(1)'
      }
    }

    if (reducedMotion || isError || (!isConnecting && (mode === 'idle' || mode === 'muted'))) {
      paint(0)
      return
    }

    let lastTime = performance.now()
    let frame = 0
    const tick = (now: number) => {
      const dt = Math.min(0.064, Math.max(0, (now - lastTime) / 1000))
      let rawLevel = 0
      if (analyser && buffer) {
        rawLevel = sampleAnalyserLevel(analyser, buffer)
      } else if (levelGetter) {
        rawLevel = levelGetter()
        if (mode === 'speaking' && rawLevel > 0.03) sawOutputSignal = true
      }

      state =
        mode === 'pulse'
          ? { level: 0, peak: 0, time: (state.time + dt) % 1200 }
          : advanceVoiceEnvelope(state, dt, rawLevel)
      lastTime = now
      paint(dt)
      frame = window.requestAnimationFrame(tick)
    }
    tick(lastTime)
    return () => window.cancelAnimationFrame(frame)
  }, [analyser, isConnecting, isError, levelGetter, mode, px, reducedMotion])

  const fallbackBackground = isError
    ? 'linear-gradient(135deg, #cc454d 0%, #e87a7f 52%, #f9cfd0 100%)'
    : mode === 'muted' || mode === 'idle'
      ? 'linear-gradient(135deg, #808fa6 0%, #adb9cc 52%, #eef2f7 100%)'
      : 'linear-gradient(135deg, #2461eb 0%, #5c97fa 52%, #eef5ff 100%)'

  return (
    <div
      ref={containerRef}
      aria-hidden="true"
      className={cn(
        'relative flex shrink-0 items-center justify-center overflow-hidden rounded-full select-none',
        size === 'sm' ? 'size-8' : 'size-14',
        className
      )}
      style={{ background: fallbackBackground }}>
      <canvas ref={canvasRef} style={{ width: px, height: px }} className="block shrink-0" />
    </div>
  )
}
