// One GPU context serves every visible plot. Each frame is a single draw call per card.
const surface = new OffscreenCanvas(600, 100)
const gl = surface.getContext('webgl2', { antialias: false, depth: false })
const pixel = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })!
const colors = new Map<string, Float32Array>()

function setup(context: NonNullable<typeof gl>) {
  const program = context.createProgram()
  function attach(type: number, source: string) {
    const shader = context.createShader(type)!
    context.shaderSource(shader, source)
    context.compileShader(shader)
    context.attachShader(program, shader)
    context.deleteShader(shader)
  }
  attach(
    context.VERTEX_SHADER,
    `#version 300 es
    uniform float samples[30];
    out float opacity;
    void main(){
      int x=gl_VertexID/5;
      int y=gl_VertexID%5;
      gl_Position=vec4((float(x)+.5)/15.-1.,(float(y)+.5)/2.5-1.,0.,1.);
      gl_PointSize=14.;
      opacity=.12+.88*clamp(samples[x]*5.-float(y),0.,1.);
    }`
  )
  attach(
    context.FRAGMENT_SHADER,
    `#version 300 es
    precision mediump float;
    uniform vec3 color;
    in float opacity;
    out vec4 outputColor;
    void main(){
      float a=opacity*(1.-smoothstep(.4,.49,length(gl_PointCoord-.5)));
      outputColor=vec4(color*a,a);
    }`
  )
  context.linkProgram(program)
  if (!context.getProgramParameter(program, context.LINK_STATUS)) return
  context.useProgram(program)
  return {
    samples: context.getUniformLocation(program, 'samples'),
    color: context.getUniformLocation(program, 'color')
  }
}
const uniforms = gl && setup(gl)
self.onmessage = ({ data }: { data: { id: string; color: string; values: number[] } }) => {
  if (!gl || !uniforms || gl.isContextLost()) {
    self.postMessage(null)
    return
  }
  let rgb = colors.get(data.color)
  if (!rgb) {
    pixel.fillStyle = data.color
    pixel.fillRect(0, 0, 1, 1)
    rgb = Float32Array.from(pixel.getImageData(0, 0, 1, 1).data.slice(0, 3), (v) => v / 255)
    colors.set(data.color, rgb)
  }
  const samples = new Float32Array(30)
  samples.set(data.values, 30 - data.values.length)
  gl.clear(gl.COLOR_BUFFER_BIT)
  gl.uniform1fv(uniforms.samples, samples)
  gl.uniform3fv(uniforms.color, rgb)
  gl.drawArrays(gl.POINTS, 0, 150)
  const bitmap = surface.transferToImageBitmap()
  self.postMessage({ id: data.id, bitmap }, { transfer: [bitmap] })
}
export {}
