import { useEffect, useRef } from 'react'

const VERTEX_SHADER = `
attribute vec2 position;
void main() { gl_Position = vec4(position, 0.0, 1.0); }
`

const FRAGMENT_SHADER = `
precision mediump float;
uniform vec2 resolution;
uniform float progress;
uniform float time;
uniform float steps;
uniform float ultra;
uniform float burst;
uniform vec3 blue;
uniform vec3 violet;
uniform vec3 rose;
uniform vec3 gold;
uniform vec3 track;
uniform vec3 marker;
void main() {
  vec2 p = gl_FragCoord.xy;
  float radius = resolution.y * 0.42;
  vec2 center = resolution * 0.5;
  vec2 q = abs(p - center) - vec2(center.x - radius, 0.0);
  float edge = length(max(q, 0.0)) - radius;
  float mask = 1.0 - smoothstep(-1.0, 1.0, edge);
  float x = p.x / resolution.x;
  float wave = sin(x * 9.0 - time * 0.8 + p.y / resolution.y * 2.0);
  float filledWidth = (resolution.y * 0.5 + progress * (resolution.x - resolution.y)) / resolution.x;
  float blend = clamp(x / max(filledWidth, 0.1) + wave * 0.06, 0.0, 1.0);
  vec3 color = mix(blue, violet, smoothstep(0.05, 0.65, blend));
  color = mix(color, rose, smoothstep(0.55, 1.0, blend));
  float ribbon = pow(0.5 + 0.5 * sin(x * 12.0 - time * 1.4 + p.y / resolution.y * 3.0), 8.0);
  color = min(color * 1.2 + ribbon * 0.14, vec3(1.0));
  float y = p.y / resolution.y;
  float flow = sin(x * 10.0 - time * 0.65 + y * 3.0);
  float secondFlow = sin(x * 15.0 + time * 0.45 - y * 5.0);
  vec3 charged = mix(violet, rose, 0.5 + flow * 0.35);
  float vein = pow(0.5 + secondFlow * 0.5, 12.0);
  charged = mix(charged, gold, vein * 0.65);
  vec2 cell = vec2(x * 28.0, y * 7.0);
  float seed = fract(sin(dot(floor(cell), vec2(127.1, 311.7))) * 43758.5453);
  float star = (1.0 - smoothstep(0.015, 0.09, length(fract(cell) - 0.5)))
    * step(0.86, seed) * pow(0.5 + 0.5 * sin(time * 1.2 + seed * 30.0), 6.0);
  charged += star * mix(gold, vec3(1.0), 0.45) * 0.5;
  color = mix(color, charged * 1.15, ultra);
  float sweep = 1.0 - smoothstep(0.0, 0.10, abs(x - burst * 1.3));
  float release = (1.0 - smoothstep(0.0, 0.3, 1.0 - x)) * sin(clamp((burst - 0.55) / 0.45, 0.0, 1.0) * 3.14159);
  float ignition = step(0.0, burst) * (1.0 - smoothstep(0.8, 1.0, burst));
  color += mix(gold, vec3(1.0), 0.5) * (sweep * 0.3 + release * 0.25) * ignition * ultra;
  float end = resolution.y * 0.5 + progress * (resolution.x - resolution.y);
  float fill = 1.0 - smoothstep(end - 1.0, end + 1.0, p.x);
  color = mix(track, color, fill);
  float tickX = (p.x - resolution.y * 0.5) / (resolution.x - resolution.y) * steps;
  float tickDistance = abs(tickX - floor(tickX + 0.5)) * (resolution.x - resolution.y) / max(1.0, steps);
  float dots = step(1.0, steps) * (1.0 - smoothstep(resolution.y * 0.028, resolution.y * 0.045, length(vec2(tickDistance, p.y - center.y))));
  color = mix(color, mix(marker, vec3(1.0), fill), dots * 0.5);
  gl_FragColor = vec4(color * mask, mask);
}
`

/** Animated GPU track; the shared Slider still owns pointer, keyboard and accessibility semantics. */
export function ReasoningSliderVisual({
  steps,
  ultraActive,
  ultraBurst
}: {
  steps: number
  ultraActive: boolean
  ultraBurst: number
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const inputRef = useRef({ ultraActive, ultraBurst })
  const scheduleRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    inputRef.current = { ultraActive, ultraBurst }
    scheduleRef.current?.()
  }, [ultraActive, ultraBurst])

  useEffect(() => {
    const canvas = canvasRef.current
    const container = canvas?.parentElement
    if (!canvas || !container || typeof WebGLRenderingContext === 'undefined') return
    const thumb = container.querySelector<HTMLElement>('[role="slider"]')
    if (!thumb) return
    const gl = canvas.getContext('webgl', { alpha: true, antialias: false, powerPreference: 'low-power' })
    if (!gl) return

    const compile = (type: number, source: string) => {
      const shader = gl.createShader(type)
      if (!shader) return null
      gl.shaderSource(shader, source)
      gl.compileShader(shader)
      if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader
      gl.deleteShader(shader)
      return null
    }
    const vertex = compile(gl.VERTEX_SHADER, VERTEX_SHADER)
    const fragment = compile(gl.FRAGMENT_SHADER, FRAGMENT_SHADER)
    const program = gl.createProgram()
    if (!vertex || !fragment || !program) {
      if (vertex) gl.deleteShader(vertex)
      if (fragment) gl.deleteShader(fragment)
      if (program) gl.deleteProgram(program)
      return
    }
    gl.attachShader(program, vertex)
    gl.attachShader(program, fragment)
    gl.linkProgram(program)
    gl.deleteShader(vertex)
    gl.deleteShader(fragment)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program)
      return
    }
    const buffer = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW)
    gl.useProgram(program)
    const position = gl.getAttribLocation(program, 'position')
    gl.enableVertexAttribArray(position)
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0)
    const uniforms = Object.fromEntries(
      [
        'resolution',
        'progress',
        'time',
        'steps',
        'ultra',
        'burst',
        'blue',
        'violet',
        'rose',
        'gold',
        'track',
        'marker'
      ].map((name) => [name, gl.getUniformLocation(program, name)])
    )
    const colorCanvas = document.createElement('canvas')
    colorCanvas.width = colorCanvas.height = 1
    const colorContext = colorCanvas.getContext('2d', { willReadFrequently: true })
    const refreshPalette = () => {
      if (!colorContext) return
      const probe = document.createElement('span')
      probe.hidden = true
      container.append(probe)
      probe.style.color = 'var(--popover)'
      const surface = getComputedStyle(probe).color
      for (const [uniform, token] of [
        ['blue', '--chart-1'],
        ['violet', '--chart-3'],
        ['rose', '--chart-5'],
        ['gold', '--chart-2'],
        ['track', '--muted'],
        ['marker', '--muted-foreground']
      ]) {
        colorContext.clearRect(0, 0, 1, 1)
        colorContext.fillStyle = surface
        colorContext.fillRect(0, 0, 1, 1)
        probe.style.color = `var(${token})`
        colorContext.fillStyle = getComputedStyle(probe).color
        colorContext.fillRect(0, 0, 1, 1)
        const [r, g, b] = colorContext.getImageData(0, 0, 1, 1).data
        gl.uniform3f(uniforms[uniform], r / 255, g / 255, b / 255)
      }
      probe.remove()
    }
    refreshPalette()
    const motion = matchMedia('(prefers-reduced-motion: reduce)')
    let frame = 0
    let width = 0
    let height = 0
    let currentProgress = 0
    let lost = false
    let ultraIntensity = inputRef.current.ultraActive ? 1 : 0
    let lastFrameTime = performance.now()
    let seenBurst = inputRef.current.ultraBurst
    let pendingBurstTime = -Infinity
    let burstStart = -Infinity
    let lastBurstTime = -Infinity
    const draw = (timestamp: number) => {
      frame = 0
      if (lost || document.hidden || !width || !height) return
      const input = inputRef.current
      if (input.ultraBurst !== seenBurst) {
        seenBurst = input.ultraBurst
        pendingBurstTime = seenBurst > 0 ? timestamp : -Infinity
        if (seenBurst === 0) burstStart = -Infinity
      }
      if (motion.matches) pendingBurstTime = -Infinity
      if (input.ultraActive && timestamp - pendingBurstTime < 1000) {
        // Accept a delayed controlled selection, but suppress repeated flashes near the tier boundary.
        if (timestamp - lastBurstTime >= 800) burstStart = lastBurstTime = timestamp
        pendingBurstTime = -Infinity
      }
      if (!input.ultraActive || motion.matches) burstStart = -Infinity
      const target = input.ultraActive ? 1 : 0
      const delta = Math.min(1, Math.max(0, timestamp - lastFrameTime) / 200)
      ultraIntensity = motion.matches
        ? target
        : ultraIntensity + Math.sign(target - ultraIntensity) * Math.min(Math.abs(target - ultraIntensity), delta)
      lastFrameTime = timestamp
      const burstPhase = (timestamp - burstStart) / 550
      gl.viewport(0, 0, canvas.width, canvas.height)
      gl.uniform1f(uniforms.ultra, ultraIntensity)
      gl.uniform1f(uniforms.burst, burstPhase <= 1 ? burstPhase : -1)
      gl.uniform1f(uniforms.progress, currentProgress)
      gl.uniform1f(uniforms.time, motion.matches ? 0 : timestamp / 1000)
      gl.uniform1f(uniforms.steps, Math.max(0, steps))
      gl.uniform2f(uniforms.resolution, canvas.width, canvas.height)
      gl.drawArrays(gl.TRIANGLES, 0, 6)
      if (!motion.matches) frame = requestAnimationFrame(draw)
    }
    const schedule = () => {
      if (!frame && !lost) frame = requestAnimationFrame(draw)
    }
    scheduleRef.current = schedule
    const readProgress = () => {
      const min = Number(thumb.getAttribute('aria-valuemin'))
      const max = Number(thumb.getAttribute('aria-valuemax'))
      currentProgress = max === min ? 0 : (Number(thumb.getAttribute('aria-valuenow')) - min) / (max - min)
      schedule()
    }
    const resize = new ResizeObserver(([entry]) => {
      width = entry.contentRect.width
      height = entry.contentRect.height
      const scale = Math.min(devicePixelRatio, 2)
      canvas.width = Math.round(width * scale)
      canvas.height = Math.round(height * scale)
      schedule()
    })
    resize.observe(canvas)
    const valueObserver = new MutationObserver(readProgress)
    valueObserver.observe(thumb, {
      attributes: true,
      attributeFilter: ['aria-valuenow', 'aria-valuemin', 'aria-valuemax']
    })
    const themeObserver = new MutationObserver(() => {
      refreshPalette()
      schedule()
    })
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme']
    })
    const contextLost = (event: Event) => {
      event.preventDefault()
      lost = true
      cancelAnimationFrame(frame)
      container.removeAttribute('data-gpu-track')
    }
    canvas.addEventListener('webglcontextlost', contextLost)
    document.addEventListener('visibilitychange', schedule)
    motion.addEventListener('change', schedule)
    container.setAttribute('data-gpu-track', 'true')
    readProgress()
    return () => {
      scheduleRef.current = null
      cancelAnimationFrame(frame)
      resize.disconnect()
      valueObserver.disconnect()
      themeObserver.disconnect()
      canvas.removeEventListener('webglcontextlost', contextLost)
      document.removeEventListener('visibilitychange', schedule)
      motion.removeEventListener('change', schedule)
      container.removeAttribute('data-gpu-track')
      gl.deleteBuffer(buffer)
      gl.deleteProgram(program)
    }
  }, [steps])

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      data-ultra={ultraActive || undefined}
      className="model-speed-gpu-track"
    />
  )
}
