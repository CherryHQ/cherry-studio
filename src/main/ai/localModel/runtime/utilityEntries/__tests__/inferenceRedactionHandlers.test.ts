import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { describe, expect, it, onTestFinished, vi } from 'vitest'

import { createRedactionHandlers, redactionHandlers } from '../inferenceRedactionHandlers'
import * as runtime from '../inferenceRuntime'

class FakeTensor {
  constructor(
    public readonly type: string,
    public readonly data: BigInt64Array,
    public readonly dims: number[]
  ) {}
}

const context = {
  signal: new AbortController().signal,
  emit: vi.fn(),
  callHost: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}

// The pinned classifier uses columns 19 and 20 for B/I-private_person.
const categories = [
  'email',
  'phone',
  'account',
  'payment_card',
  'ip_address',
  'url',
  'common_secret',
  'private_address',
  'private_date',
  'private_person'
]
const id2label = Object.fromEntries(['O', ...categories.flatMap((label) => [`B-${label}`, `I-${label}`])].entries())

function makeDetector() {
  const vocabulary = [
    '<s>',
    '<unk>',
    '</s>',
    'Hi',
    'Alice',
    '你',
    '我',
    '叫',
    '张',
    '三',
    '。',
    'x',
    'My',
    'name',
    'is',
    'Sarah',
    'Miller',
    '.'
  ]
  const tokenIds = new Map(vocabulary.map((token, id) => [token, id]))
  const pieces = (text: string) => text.match(/[a-zA-Z]+|\S/gu) ?? []
  const tokenizer = Object.assign(
    async (text: string, options?: { truncation?: boolean; max_length?: number }) => {
      const ids = [0, ...pieces(text).map((piece) => tokenIds.get(piece) ?? 1), 2]
      const data = BigInt64Array.from(ids.slice(0, options?.truncation ? options.max_length : undefined), BigInt)
      return { input_ids: { data }, attention_mask: { data: new BigInt64Array(data.length).fill(1n) } }
    },
    {
      decode: ([id]: number[]) => vocabulary[id] ?? '<unk>',
      tokenize: (text: string, { add_special_tokens }: { add_special_tokens: boolean }) =>
        add_special_tokens ? ['<s>', ...pieces(text), '</s>'] : pieces(text)
    }
  )
  const run = vi.fn(async (feeds: Record<string, unknown>) => {
    const input = feeds.input_ids as FakeTensor
    const seqLen = input.data.length
    expect(seqLen).toBeLessThanOrEqual(512)
    expect(input.data[0]).toBe(0n)
    expect(input.data.at(-1)).toBe(2n)
    expect((feeds.token_type_ids as FakeTensor).dims).toEqual([1, seqLen])
    const data = new Float32Array(seqLen * 21).fill(-5)
    for (const [index, id] of input.data.entries()) {
      const token = vocabulary[Number(id)]
      const label = ['Alice', '张', 'Sarah'].includes(token) ? 19 : ['三', 'Miller'].includes(token) ? 20 : 0
      data[index * 21 + label] = 5
    }
    return { logits: { data, dims: [1, seqLen, 21] } }
  })
  const handlers = createRedactionHandlers({
    loadModel: async () => ({
      tokenizer,
      session: { inputNames: ['input_ids', 'attention_mask', 'token_type_ids'], run },
      id2label,
      ort: { Tensor: FakeTensor },
      dispose: () => {}
    })
  })
  return {
    run,
    detect: (texts: string[], budgetMs?: number) =>
      handlers.detect({ modelDir: '/fake/model', texts, budgetMs }, context)
  }
}

describe('inferenceRedactionHandlers', () => {
  it('preserves batch positions and finds names past both the dense-token and old character cutoffs', async () => {
    const { detect } = makeDetector()
    const dense = '你'.repeat(610) + '我叫张三。'
    const long = 'x '.repeat(2600) + 'My name is Sarah Miller.'
    const result = await detect(['Hi Alice', '   ', dense, long])
    expect(result.entitiesByText).toEqual([
      [expect.objectContaining({ label: 'private_person', value: 'Alice', start: 3, end: 8 })],
      [],
      [expect.objectContaining({ value: '张三', start: 612, end: 614 })],
      [expect.objectContaining({ value: 'Sarah Miller', start: 5211, end: 5223 })]
    ])
  })

  it('keeps names aligned after unknown token IDs in the same batch', async () => {
    const { detect } = makeDetector()
    const texts = ['Hi Alice', '🩷 My name is Sarah Miller.', '🧑‍💻 Sarah Miller']
    const result = await detect(texts)
    expect(result.entitiesByText).toEqual(
      texts.map((text, index) => {
        const value = index === 0 ? 'Alice' : 'Sarah Miller'
        const start = text.indexOf(value)
        return [expect.objectContaining({ value, start, end: start + value.length })]
      })
    )
  })

  it('skips oversized items without throwing or dropping other batch positions', async () => {
    const { detect } = makeDetector()
    const oversizedTokens = '你'.repeat(3100) + '我叫张三。'
    const oversizedChars = 'x '.repeat(3500) + 'Alice'

    await expect(detect([oversizedTokens])).resolves.toEqual({
      entitiesByText: [[]],
      skippedIndices: [0],
      timedOut: false
    })

    const mixed = await detect([oversizedChars, 'Hi Alice', oversizedTokens, '我叫张三。'])
    expect(mixed).toEqual({
      entitiesByText: [
        [],
        [expect.objectContaining({ label: 'private_person', value: 'Alice', start: 3, end: 8 })],
        [],
        [expect.objectContaining({ label: 'private_person', value: '张三', start: 2, end: 4 })]
      ],
      skippedIndices: [0, 2],
      timedOut: false
    })
  })

  it('stops cooperatively when the batch time budget is exhausted and returns partial results', async () => {
    const { detect, run } = makeDetector()
    const nowSpy = vi.spyOn(performance, 'now')
    let now = 0
    nowSpy.mockImplementation(() => now)
    run.mockImplementationOnce(async (feeds: Record<string, unknown>) => {
      now = 150
      const input = feeds.input_ids as FakeTensor
      const seqLen = input.data.length
      const data = new Float32Array(seqLen * 21).fill(-5)
      data[2 * 21 + 19] = 5
      return { logits: { data, dims: [1, seqLen, 21] } }
    })
    onTestFinished(() => nowSpy.mockRestore())

    const result = await detect(['Hi Alice', '   ', '我叫张三。'], 100)
    expect(result.timedOut).toBe(true)
    expect(result.skippedIndices).toEqual([2])
    expect(result.entitiesByText).toEqual([[expect.objectContaining({ value: 'Alice', start: 3, end: 8 })], [], []])
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('supports empty-batch warmup without running inference', async () => {
    const { detect, run } = makeDetector()
    await expect(detect([])).resolves.toEqual({ entitiesByText: [], skippedIndices: [], timedOut: false })
    expect(run).not.toHaveBeenCalled()
  })

  it.each([
    { dims: [1, 2, 21], data: new Float32Array(42) },
    { dims: [1, 3, 20], data: new Float32Array(60) },
    { dims: [1, 3, 21], data: new Float32Array(62) },
    { dims: [1, 3, 21], data: new Float32Array(63).fill(NaN) }
  ])('rejects malformed classifier output %#', async (logits) => {
    const { detect, run } = makeDetector()
    run.mockResolvedValueOnce({ logits })
    await expect(detect(['Alice'])).rejects.toThrow(/logits/)
  })

  it('only allocates an ONNX session after valid labels and a working tokenizer are available', async () => {
    const modelDir = await mkdtemp(path.join(tmpdir(), 'cherry-ner-'))
    onTestFinished(async () => {
      vi.restoreAllMocks()
      await rm(modelDir, { recursive: true, force: true })
    })
    const create = vi.fn()
    const failure = new Error('Tokenizer unavailable')
    vi.spyOn(runtime, 'getOnnxRuntime').mockReturnValue({ InferenceSession: { create } })
    vi.spyOn(runtime, 'getTransformers').mockReturnValue({
      AutoTokenizer: { from_pretrained: vi.fn().mockRejectedValue(failure) }
    })
    const detect = () => redactionHandlers.detect({ modelDir, texts: ['Alice'] }, context)
    const labels = path.join(modelDir, 'labels.json')
    for (const invalid of [{}, { ...id2label, '20': 'O' }]) {
      await writeFile(labels, JSON.stringify({ id2label: invalid }))
      await expect(detect()).rejects.toThrow(/id2label/)
    }

    await writeFile(labels, JSON.stringify({ id2label }))
    await expect(detect()).rejects.toThrow(failure)
    expect(create).not.toHaveBeenCalled()
  })
})
