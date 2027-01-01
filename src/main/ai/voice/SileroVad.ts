export const SILERO_WINDOW_FRAMES = 512

const CONTEXT_FRAMES = 64
const FFT_FRAMES = 256
const FFT_STRIDE = 128
const FFT_STEPS = 4
const BINS = FFT_FRAMES / 2 + 1
const HIDDEN = 128
const KERNEL = 3
const CONVOLUTIONS = [
  { inputs: BINS, outputs: 128, stride: 1, steps: 4 },
  { inputs: 128, outputs: 64, stride: 2, steps: 2 },
  { inputs: 64, outputs: 64, stride: 2, steps: 1 },
  { inputs: 64, outputs: HIDDEN, stride: 1, steps: 1 }
]

type Convolution = (typeof CONVOLUTIONS)[number] & {
  weight: Float32Array
  bias: Float32Array
  /** One row per time step, with a zero row before and after for the padding. */
  result: Float32Array
}

/**
 * The 16 kHz Silero VAD network. Both ONNX runtimes in the app are downloaded on first use,
 * so this small network runs in plain TypeScript to work on every install.
 * Weights, source and license: resources/voice/silero-vad/README.md.
 */
export class SileroVad {
  private readonly basis: Float32Array
  private readonly convolutions: Convolution[]
  private readonly inputWeight: Float32Array
  private readonly hiddenWeight: Float32Array
  private readonly gateBias: Float32Array
  private readonly outputWeight: Float32Array
  private readonly outputBias: number

  private readonly signal = new Float32Array(CONTEXT_FRAMES + SILERO_WINDOW_FRAMES + CONTEXT_FRAMES)
  private readonly spectrum = new Float32Array((FFT_STEPS + 2) * BINS)
  private readonly gates = new Float32Array(4 * HIDDEN)
  private readonly hidden = new Float32Array(HIDDEN)
  private readonly cell = new Float32Array(HIDDEN)

  constructor(safetensors: Uint8Array) {
    const tensor = readSafetensors(safetensors)
    this.basis = tensor('stft_conv.weight')
    this.convolutions = CONVOLUTIONS.map((shape, index) => ({
      ...shape,
      weight: groupByStep(tensor(`conv${index + 1}.weight`), shape.inputs, shape.outputs),
      bias: tensor(`conv${index + 1}.bias`),
      result: new Float32Array((shape.steps + 2) * shape.outputs)
    }))
    this.inputWeight = tensor('lstm_cell.weight_ih')
    this.hiddenWeight = tensor('lstm_cell.weight_hh')
    const hiddenBias = tensor('lstm_cell.bias_hh')
    this.gateBias = tensor('lstm_cell.bias_ih').map((value, index) => value + hiddenBias[index])
    this.outputWeight = tensor('final_conv.weight')
    this.outputBias = tensor('final_conv.bias')[0]
  }

  /** Returns the speech probability of the next `SILERO_WINDOW_FRAMES` samples. */
  process(window: Float32Array): number {
    const { signal } = this
    signal.copyWithin(0, SILERO_WINDOW_FRAMES, SILERO_WINDOW_FRAMES + CONTEXT_FRAMES)
    signal.set(window, CONTEXT_FRAMES)
    const end = CONTEXT_FRAMES + SILERO_WINDOW_FRAMES
    for (let i = 0; i < CONTEXT_FRAMES; i++) signal[end + i] = signal[end - 2 - i]

    let features = this.transform()
    for (const convolution of this.convolutions) features = convolve(convolution, features)
    return this.remember(features.subarray(HIDDEN, 2 * HIDDEN))
  }

  reset(): void {
    this.signal.fill(0)
    this.hidden.fill(0)
    this.cell.fill(0)
  }

  private transform(): Float32Array {
    for (let step = 0; step < FFT_STEPS; step++)
      for (let bin = 0; bin < BINS; bin++) {
        const offset = step * FFT_STRIDE
        const real = dot(this.basis, bin * FFT_FRAMES, this.signal, offset, FFT_FRAMES)
        const imaginary = dot(this.basis, (bin + BINS) * FFT_FRAMES, this.signal, offset, FFT_FRAMES)
        this.spectrum[(step + 1) * BINS + bin] = Math.sqrt(real * real + imaginary * imaginary)
      }
    return this.spectrum
  }

  private remember(features: Float32Array): number {
    const { gates, hidden, cell } = this
    for (let i = 0; i < gates.length; i++)
      gates[i] =
        this.gateBias[i] +
        dot(this.inputWeight, i * HIDDEN, features, 0, HIDDEN) +
        dot(this.hiddenWeight, i * HIDDEN, hidden, 0, HIDDEN)
    let output = this.outputBias
    for (let i = 0; i < HIDDEN; i++) {
      const input = sigmoid(gates[i])
      const forget = sigmoid(gates[HIDDEN + i])
      const candidate = Math.tanh(gates[2 * HIDDEN + i])
      cell[i] = forget * cell[i] + input * candidate
      hidden[i] = sigmoid(gates[3 * HIDDEN + i]) * Math.tanh(cell[i])
      output += this.outputWeight[i] * Math.max(hidden[i], 0)
    }
    return sigmoid(output)
  }
}

function readSafetensors(file: Uint8Array): (name: string) => Float32Array {
  if (file.byteLength < 8) throw new Error('Silero VAD weights are truncated')
  const headerLength = Number(new DataView(file.buffer, file.byteOffset, file.byteLength).getBigUint64(0, true))
  const dataStart = 8 + headerLength
  if (!Number.isSafeInteger(headerLength) || dataStart > file.byteLength) {
    throw new Error('Silero VAD weights are truncated')
  }
  const header: Record<string, { data_offsets?: [number, number] } | undefined> = JSON.parse(
    new TextDecoder().decode(file.subarray(8, dataStart))
  )
  return (name) => {
    const entry = header[name]
    if (!entry) throw new Error(`Silero VAD weights are missing ${name}`)
    const offsets = entry.data_offsets
    if (
      !Array.isArray(offsets) ||
      offsets.length !== 2 ||
      !Number.isSafeInteger(offsets[0]) ||
      !Number.isSafeInteger(offsets[1]) ||
      offsets[0] < 0 ||
      offsets[1] < offsets[0] ||
      dataStart + offsets[1] > file.byteLength ||
      (offsets[1] - offsets[0]) % 4 !== 0
    ) {
      throw new Error(`Silero VAD weights have invalid offsets for ${name}`)
    }
    const [start, end] = offsets
    return new Float32Array(new Uint8Array(file.subarray(dataStart + start, dataStart + end)).buffer)
  }
}

/** Reorders [output][input][step] to [output][step][input], so a kernel reads its input rows in sequence. */
function groupByStep(weight: Float32Array, inputs: number, outputs: number): Float32Array {
  const grouped = new Float32Array(weight.length)
  for (let output = 0; output < outputs; output++)
    for (let input = 0; input < inputs; input++)
      for (let step = 0; step < KERNEL; step++)
        grouped[(output * KERNEL + step) * inputs + input] = weight[(output * inputs + input) * KERNEL + step]
  return grouped
}

function convolve({ inputs, outputs, stride, steps, weight, bias, result }: Convolution, features: Float32Array) {
  const size = KERNEL * inputs
  for (let step = 0; step < steps; step++)
    for (let output = 0; output < outputs; output++) {
      const value = bias[output] + dot(weight, output * size, features, step * stride * inputs, size)
      result[(step + 1) * outputs + output] = Math.max(value, 0)
    }
  return result
}

function dot(a: Float32Array, aOffset: number, b: Float32Array, bOffset: number, length: number): number {
  let sum = 0
  for (let i = 0; i < length; i++) sum += a[aOffset + i] * b[bOffset + i]
  return sum
}

function sigmoid(value: number): number {
  return 1 / (1 + Math.exp(-value))
}
