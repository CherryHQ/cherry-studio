import { describe, expect, it, vi } from 'vitest'

import { createRedactionHandlers } from '../inferenceRedactionHandlers'

class FakeTensor {
  constructor(
    public readonly type: string,
    public readonly data: BigInt64Array,
    public readonly dims: number[]
  ) {}
}

describe('inferenceRedactionHandlers', () => {
  it('encodes texts, passes optional token_type_ids, and decodes BIO logits across batches', async () => {
    const run = vi.fn(async (feeds: Record<string, unknown>) => {
      const inputIds = feeds.input_ids as FakeTensor
      const tokenTypeIds = feeds.token_type_ids as FakeTensor
      const seqLen = inputIds.dims[1]
      expect(tokenTypeIds).toBeInstanceOf(FakeTensor)
      expect(tokenTypeIds.dims).toEqual([1, seqLen])
      const numLabels = 3
      const logits = new Float32Array(seqLen * numLabels).fill(-5)
      for (let i = 0; i < seqLen; i += 1) {
        // Mark token index 2 ("Alice") as B-private_person.
        logits[i * numLabels + (i === 2 ? 1 : 0)] = 5
      }
      return { logits: { data: logits, dims: [1, seqLen, numLabels] } }
    })

    const tokens = ['<s>', '▁Hi', '▁Alice', '</s>']
    const handlers = createRedactionHandlers({
      loadModel: async () => ({
        tokenizer: Object.assign(
          async () => ({
            input_ids: { data: BigInt64Array.from([0n, 1n, 2n, 3n]) },
            attention_mask: { data: BigInt64Array.from([1n, 1n, 1n, 1n]) }
          }),
          { model: { convert_ids_to_tokens: () => tokens } }
        ),
        session: { inputNames: ['input_ids', 'attention_mask', 'token_type_ids'], run },
        id2label: { '0': 'O', '1': 'B-private_person', '2': 'I-private_person' },
        ort: { Tensor: FakeTensor },
        dispose: () => {}
      })
    })

    const result = await handlers.detect({ modelDir: '/fake/model', texts: ['Hi Alice', '   '] }, {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
    } as never)

    expect(run).toHaveBeenCalledTimes(1)
    expect(result.entitiesByText).toHaveLength(2)
    expect(result.entitiesByText[0]).toEqual([
      expect.objectContaining({ label: 'private_person', value: 'Alice', start: 3, end: 8 })
    ])
    expect(result.entitiesByText[1]).toEqual([])
  })
})
