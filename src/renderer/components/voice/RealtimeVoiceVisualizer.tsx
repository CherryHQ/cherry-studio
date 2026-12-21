import { useReducedMotion } from 'motion/react'
import { useEffect, useRef, useState } from 'react'

import { cn } from '@cherrystudio/ui/lib/utils'
import type { VoiceRealtimePhase } from '@shared/ai/voice'

import { advanceVoiceEnvelope, gateVoiceEnergy, voiceVisualMode } from './voiceAudioEnvelope'

export interface RealtimeVoiceOrbProps {
  phase: VoiceRealtimePhase
  muted: boolean
  userSpeaking?: boolean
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

// Flat circular blue-sky & silky drifting white-cloud fragment shader with distinct connecting loader,
// responsive user speech breathing + inner mist ring, thinking swirl, and expressive AI speaking motion.
const FRAGMENT_SHADER_SOURCE = `
precision highp float;
varying vec2 v_uv;

uniform float u_time;
uniform float u_wall;
uniform float u_energy;
uniform float u_connect;
uniform float u_think;
uniform float u_speak;
uniform float u_muted;
uniform float u_error;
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
  float ang = r > 0.0001 ? atan(xy.y, xy.x) : 0.0;
  float aa = 2.0 / max(u_size, 32.0);
  float e = u_energy;
  float listenWeight = clamp(1.0 - u_connect - u_think - u_speak - u_muted - u_error, 0.0, 1.0);

  // Leave ~20% canvas breathing room so speech expansion and connecting loader arc never clip.
  float connectR = 0.70 + 0.024 * sin(u_wall * 2.8);
  float thinkR = 0.78 + 0.024 * sin(u_wall * 3.4);
  float listenR = 0.80 + e * 0.12;
  float speakR = 0.80 + e * 0.135;
  float restR = 0.78;

  float discR =
    connectR * u_connect +
    thinkR * u_think +
    speakR * u_speak +
    listenR * listenWeight +
    restR * clamp(u_muted + u_error, 0.0, 1.0);

  float speakWobble =
    u_speak * e * (0.026 * sin(3.0 * ang + u_wall * 4.6) + 0.018 * sin(2.0 * ang - u_wall * 3.2));
  float listenWobble = listenWeight * e * (0.014 * sin(3.0 * ang - u_wall * 3.8));
  float effectiveR = discR + speakWobble + listenWobble;

  float discAlpha = 1.0 - smoothstep(effectiveR - aa * 1.3, effectiveR + aa * 0.5, r);

  // 1. Connecting rotating comet-tail loading arc sitting cleanly outside the misty orb.
  float loaderAlpha = 0.0;
  vec3 loaderCol = vec3(0.24, 0.50, 0.96);
  if (u_connect > 0.001) {
    float arcR = discR + 0.095;
    float arcBand = 1.0 - smoothstep(0.015, 0.015 + aa * 1.15, abs(r - arcR));
    if (arcBand > 0.001) {
      float a01 = mod(ang + 6.2831853, 6.2831853);
      float head = mod(u_wall * 5.2, 6.2831853);
      float arcDelta = mod(head - a01 + 6.2831853, 6.2831853);
      float arcTrail = smoothstep(0.0, 0.14, arcDelta) * (1.0 - smoothstep(0.14, 2.75, arcDelta));
      loaderAlpha = u_connect * arcBand * arcTrail * 0.92;
      loaderCol = mix(vec3(0.54, 0.74, 0.99), vec3(0.15, 0.40, 0.93), 1.0 - clamp(arcDelta / 2.75, 0.0, 1.0));
    }
  }

  // 2. Restrained sky-blue outer breath ripple strictly while user speech input is active (0 at silence).
  float rippleAlpha = 0.0;
  if (listenWeight > 0.01 && e > 0.01) {
    float rippleSpread = 0.055 + e * 0.06;
    float rippleDist = r - effectiveR;
    if (rippleDist > -aa && rippleDist < rippleSpread) {
      float band = smoothstep(-aa, 0.012, rippleDist) * (1.0 - smoothstep(0.012, rippleSpread, rippleDist));
      rippleAlpha = listenWeight * e * 0.30 * band;
    }
  }

  if (discAlpha <= 0.001 && loaderAlpha <= 0.001 && rippleAlpha <= 0.001) {
    gl_FragColor = vec4(0.0);
    return;
  }

  // Normalize coordinates inside the live orb radius so clouds expand seamlessly with the silhouette.
  vec2 nxy = xy / max(effectiveR, 0.1);
  float nr = length(nxy);

  // Rotate ~35deg (and gently swirl while thinking) along the diagonal wind axis for silky feathered wisps.
  float swirl = u_think * u_wall * 0.55;
  float ca = cos(0.61 + swirl);
  float sa = sin(0.61 + swirl);
  vec2 wind = vec2(ca * nxy.x + sa * nxy.y, -sa * nxy.x + ca * nxy.y);
  vec2 p = vec2(wind.x * 0.85 + 0.6, wind.y * 1.55 + 0.3);

  float t = u_time;
  vec2 q = vec2(
    fbm(p + vec2(t * 0.16, -t * 0.11), 0.44),
    fbm(p + vec2(4.1 - t * 0.12, 1.9 + t * 0.14), 0.44)
  );
  float warp = 1.35 + e * (0.75 + u_speak * 0.35) + u_think * 0.25;
  vec2 m = vec2(
    fbm(p + warp * q + vec2(1.4 + t * 0.09, 6.2 - t * 0.08), 0.45),
    fbm(p + warp * q + vec2(5.8 - t * 0.07, 2.5 + t * 0.09), 0.45)
  );

  float f = fbm(p + (1.20 + e * 0.55) * m, 0.42);
  float breeze = nxy.x * 0.28 + nxy.y * 0.34;
  float veil = smoothstep(0.24, 0.94, f * 0.85 + breeze * 0.46 + e * 0.16);
  float wisp = smoothstep(0.52, 1.00, f * 0.65 + m.y * 0.42 + breeze * 0.38 + e * 0.22);

  vec3 activeDeep = vec3(0.14, 0.38, 0.92);
  vec3 activeMid  = vec3(0.36, 0.59, 0.98);
  vec3 activeSoft = vec3(0.78, 0.87, 0.99);
  vec3 activeHigh = vec3(0.97, 0.99, 1.00);

  vec3 connDeep = vec3(0.56, 0.68, 0.87);
  vec3 connMid  = vec3(0.72, 0.81, 0.94);
  vec3 connSoft = vec3(0.88, 0.92, 0.98);
  vec3 connHigh = vec3(0.96, 0.98, 1.00);

  vec3 mutedDeep = vec3(0.50, 0.56, 0.65);
  vec3 mutedMid  = vec3(0.68, 0.73, 0.81);
  vec3 mutedSoft = vec3(0.86, 0.89, 0.94);
  vec3 mutedHigh = vec3(0.95, 0.97, 0.99);

  vec3 errDeep = vec3(0.80, 0.27, 0.30);
  vec3 errMid  = vec3(0.91, 0.48, 0.50);
  vec3 errSoft = vec3(0.97, 0.78, 0.79);
  vec3 errHigh = vec3(0.99, 0.94, 0.94);

  vec3 cDeep = mix(mix(mix(activeDeep, connDeep, u_connect), mutedDeep, u_muted), errDeep, u_error);
  vec3 cMid  = mix(mix(mix(activeMid,  connMid,  u_connect), mutedMid,  u_muted), errMid,  u_error);
  vec3 cSoft = mix(mix(mix(activeSoft, connSoft, u_connect), mutedSoft, u_muted), errSoft, u_error);
  vec3 cHigh = mix(mix(mix(activeHigh, connHigh, u_connect), mutedHigh, u_muted), errHigh, u_error);

  float skyT = smoothstep(-0.6, 0.9, m.x * 0.75 + nxy.y * 0.35 + nxy.x * 0.25);
  vec3 col = mix(cDeep, cMid, skyT);
  col = mix(col, cSoft, veil * 0.86);
  col = mix(col, cHigh, wisp * 0.84);

  // Luminous sunlit inner mist ring reacts immediately to user voice input.
  float inputRim = smoothstep(0.52, 0.96, nr) * (1.0 - smoothstep(0.96, 1.03, nr));
  col = mix(col, cHigh, listenWeight * e * inputRim * 0.52);

  // Gentle luminous core lift during thinking & speech peaks.
  float thinkGlow = u_think * (1.0 - smoothstep(0.0, 0.85, nr)) * (0.14 + 0.08 * sin(u_wall * 3.4));
  col = clamp(col + e * 0.10 * wisp + thinkGlow, 0.0, 1.0);

  // Premultiplied alpha composite: outer listening breath -> connecting arc -> main orb disc.
  vec4 outPremul = vec4(0.0);
  if (rippleAlpha > 0.001) {
    vec3 rc = vec3(0.35, 0.59, 0.98);
    outPremul = vec4(rc * rippleAlpha, rippleAlpha);
  }
  if (loaderAlpha > 0.001) {
    vec4 lc = vec4(loaderCol * loaderAlpha, loaderAlpha);
    outPremul = lc + outPremul * (1.0 - lc.a);
  }
  if (discAlpha > 0.001) {
    vec4 dc = vec4(col * discAlpha, discAlpha);
    outPremul = dc + outPremul * (1.0 - dc.a);
  }
  gl_FragColor = outPremul;
}
`

interface SkyWeights {
  connect: number
  think: number
  speak: number
  muted: number
  error: number
}

interface SkyGlRenderer {
  draw(time: number, wall: number, energy: number, weights: SkyWeights, backingSize: number): void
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
  const program = vs && fs ? gl.createProgram() : null
  if (program && vs && fs) {
    gl.attachShader(program, vs)
    gl.attachShader(program, fs)
    gl.linkProgram(program)
  }
  if (vs) gl.deleteShader(vs)
  if (fs) gl.deleteShader(fs)

  if (!program || !gl.getProgramParameter(program, gl.LINK_STATUS)) {
    if (program) gl.deleteProgram(program)
    return undefined
  }

  const buffer = gl.createBuffer()
  if (!buffer) {
    gl.deleteProgram(program)
    return undefined
  }

  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)

  const posLoc = gl.getAttribLocation(program, 'a_pos')
  const timeLoc = gl.getUniformLocation(program, 'u_time')
  const wallLoc = gl.getUniformLocation(program, 'u_wall')
  const energyLoc = gl.getUniformLocation(program, 'u_energy')
  const connectLoc = gl.getUniformLocation(program, 'u_connect')
  const thinkLoc = gl.getUniformLocation(program, 'u_think')
  const speakLoc = gl.getUniformLocation(program, 'u_speak')
  const mutedLoc = gl.getUniformLocation(program, 'u_muted')
  const errorLoc = gl.getUniformLocation(program, 'u_error')
  const sizeLoc = gl.getUniformLocation(program, 'u_size')

  gl.useProgram(program)
  gl.enableVertexAttribArray(posLoc)
  gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0)
  gl.disable(gl.DEPTH_TEST)

  return {
    draw(time, wall, energy, weights, backingSize) {
      if (gl.isContextLost()) return
      gl.viewport(0, 0, backingSize, backingSize)
      gl.uniform1f(timeLoc, time)
      gl.uniform1f(wallLoc, wall)
      gl.uniform1f(energyLoc, energy)
      gl.uniform1f(connectLoc, weights.connect)
      gl.uniform1f(thinkLoc, weights.think)
      gl.uniform1f(speakLoc, weights.speak)
      gl.uniform1f(mutedLoc, weights.muted)
      gl.uniform1f(errorLoc, weights.error)
      gl.uniform1f(sizeLoc, backingSize)
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    },
    dispose() {
      gl.deleteBuffer(buffer)
      gl.deleteProgram(program)
    }
  }
}

function targetWeights(mode: ReturnType<typeof voiceVisualMode>, isError: boolean): SkyWeights {
  return {
    connect: !isError && mode === 'connecting' ? 1 : 0,
    think: !isError && mode === 'thinking' ? 1 : 0,
    speak: !isError && mode === 'speaking' ? 1 : 0,
    muted: !isError && (mode === 'muted' || mode === 'idle') ? 1 : 0,
    error: isError ? 1 : 0
  }
}

/**
 * Flat circular blue-sky & silky white-cloud voice presence visualizer (Codex / ChatGPT style).
 * Renders a distinct rotating loader while connecting, visibly expands with an inner mist ring when user
 * speech is detected, swirls gently while thinking, and breathes organically with AI speech output.
 */
export function RealtimeVoiceOrb({
  phase,
  muted,
  userSpeaking = false,
  getInputLevel,
  getOutputLevel,
  size = 'md',
  className
}: RealtimeVoiceOrbProps) {
  const reducedMotion = Boolean(useReducedMotion())
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const rendererRef = useRef<SkyGlRenderer | undefined>(undefined)
  const clockRef = useRef(1.2)
  const wallRef = useRef(0)
  const envelopeRef = useRef({ level: 0, time: 0 })
  const [hasWebGl, setHasWebGl] = useState(true)

  const isError = phase === 'error'
  const mode = voiceVisualMode(phase, muted)
  const weightsRef = useRef<SkyWeights>(targetWeights(mode, isError))
  const levelGetter = mode === 'speaking' ? getOutputLevel : mode === 'listening' ? getInputLevel : undefined
  const userSpeakingRef = useRef(userSpeaking)
  userSpeakingRef.current = userSpeaking

  const px = size === 'sm' ? 32 : 68

  // Initialize and dispose WebGL program once per mount.
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const renderer = createSkyGlRenderer(canvas)
    rendererRef.current = renderer
    if (!renderer) setHasWebGl(false)
    return () => {
      rendererRef.current = undefined
      renderer?.dispose()
    }
  }, [])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return

    const dpr = Math.min(2, window.devicePixelRatio || 1)
    const backing = Math.round(px * dpr)
    if (canvas.width !== backing || canvas.height !== backing) {
      canvas.width = backing
      canvas.height = backing
    }

    const targets = targetWeights(mode, isError)
    const continuous = !reducedMotion && mode !== 'muted' && mode !== 'idle'

    const paint = (dt: number) => {
      const weights = weightsRef.current
      if (reducedMotion) {
        weights.connect = targets.connect
        weights.think = targets.think
        weights.speak = targets.speak
        weights.muted = targets.muted
        weights.error = targets.error
      } else if (dt > 0) {
        const blend = 1 - Math.exp(-dt / 0.14)
        weights.connect += (targets.connect - weights.connect) * blend
        weights.think += (targets.think - weights.think) * blend
        weights.speak += (targets.speak - weights.speak) * blend
        weights.muted += (targets.muted - weights.muted) * blend
        weights.error += (targets.error - weights.error) * blend
      }

      const gated = gateVoiceEnergy(envelopeRef.current.level)
      // Non-linear boost makes conversational speech immediately expressive while room silence stays calm.
      const curved = gated > 0 ? Math.pow(gated, 0.72) : 0
      const shaderEnergy = mode === 'thinking' ? 0.22 + 0.1 * (0.5 + 0.5 * Math.sin(wallRef.current * 3.4)) : curved

      if (!reducedMotion && dt > 0) {
        wallRef.current = (wallRef.current + dt) % 1200
        if (mode !== 'muted' && mode !== 'idle') {
          const flowSpeed =
            mode === 'speaking'
              ? 0.7 + shaderEnergy * 2.5
              : mode === 'thinking'
                ? 0.9
                : mode === 'connecting'
                  ? 0.45
                  : 0.28 + shaderEnergy * 2.2
          clockRef.current = (clockRef.current + dt * flowSpeed) % 600
        }
      }

      rendererRef.current?.draw(clockRef.current, wallRef.current, shaderEnergy, weights, backing)
    }

    if (reducedMotion) {
      envelopeRef.current = { level: 0, time: envelopeRef.current.time }
      paint(0)
      return
    }

    let lastTime = performance.now()
    let frame = 0
    const tick = (now: number) => {
      const dt = Math.min(0.064, Math.max(0, (now - lastTime) / 1000))
      const sampled = levelGetter ? levelGetter() : 0
      const speakingNow = userSpeakingRef.current
      // Keep room noise floor (~0.18 normalized / -42 dB) calm while letting real speech onset and VAD pop clearly.
      const listeningLevel = speakingNow ? Math.max(sampled, 0.36) : Math.max(0, (sampled - 0.18) / 0.82)
      const rawLevel = mode === 'listening' ? listeningLevel : mode === 'speaking' ? Math.max(sampled, 0.16) : 0
      envelopeRef.current = advanceVoiceEnvelope(envelopeRef.current, dt, rawLevel)
      lastTime = now
      paint(dt)

      const weights = weightsRef.current
      const settled =
        !continuous &&
        envelopeRef.current.level < 0.005 &&
        Math.abs(weights.connect - targets.connect) < 0.005 &&
        Math.abs(weights.think - targets.think) < 0.005 &&
        Math.abs(weights.speak - targets.speak) < 0.005 &&
        Math.abs(weights.muted - targets.muted) < 0.005 &&
        Math.abs(weights.error - targets.error) < 0.005
      if (!settled) {
        frame = window.requestAnimationFrame(tick)
      }
    }
    tick(lastTime)
    return () => window.cancelAnimationFrame(frame)
  }, [isError, levelGetter, mode, px, reducedMotion])

  const fallbackBackground = isError
    ? 'linear-gradient(135deg, #cc454d 0%, #e87a7f 52%, #f9cfd0 100%)'
    : mode === 'connecting'
      ? 'linear-gradient(135deg, #8faed8 0%, #b8ceef 52%, #f5f8ff 100%)'
      : mode === 'muted' || mode === 'idle'
        ? 'linear-gradient(135deg, #808fa6 0%, #adb9cc 52%, #eef2f7 100%)'
        : 'linear-gradient(135deg, #2461eb 0%, #5c97fa 52%, #eef5ff 100%)'

  return (
    <div
      aria-hidden="true"
      className={cn(
        'relative flex shrink-0 items-center justify-center rounded-full select-none',
        size === 'sm' ? 'size-8' : 'size-17',
        !hasWebGl && 'overflow-hidden',
        className
      )}
      style={!hasWebGl ? { background: fallbackBackground } : undefined}>
      <canvas ref={canvasRef} style={{ width: px, height: px }} className="block shrink-0" />
    </div>
  )
}
