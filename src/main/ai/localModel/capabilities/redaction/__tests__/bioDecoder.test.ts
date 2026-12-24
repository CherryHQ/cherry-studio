import { describe, expect, it } from 'vitest'

import {
  alignTokenOffsets,
  decodeBioLogits,
  mapNerLabelToRedactionCategory,
  mergeWindowEntities,
  splitTextIntoWindows
} from '../bioDecoder'

const ID2LABEL: Record<string, string> = {
  '0': 'O',
  '1': 'B-private_person',
  '2': 'I-private_person',
  '3': 'B-private_address',
  '4': 'I-private_address'
}

function makeLogits(
  seqLen: number,
  numLabels: number,
  predictions: Array<{ id: number; score?: number }>
): Float32Array {
  const data = new Float32Array(seqLen * numLabels).fill(-5)
  for (let i = 0; i < seqLen; i += 1) {
    const pred = predictions[i] ?? { id: 0 }
    data[i * numLabels + pred.id] = pred.score ?? 5
  }
  return data
}

describe('bioDecoder', () => {
  it('aligns SentencePiece tokens across English and Chinese mixed text', () => {
    const text = 'Contact 张三 at John Smith'
    const tokens = ['<s>', '▁Contact', '▁', '张', '三', '▁at', '▁John', '▁Smith', '</s>']
    const offsets = alignTokenOffsets(text, tokens)

    expect(offsets[0]).toBeNull()
    expect(text.slice(...offsets[1]!)).toBe('Contact')
    expect(offsets[2]).toBeNull()
    expect(text.slice(...offsets[3]!)).toBe('张')
    expect(text.slice(...offsets[4]!)).toBe('三')
    expect(text.slice(...offsets[6]!)).toBe('John')
    expect(text.slice(...offsets[7]!)).toBe('Smith')
    expect(offsets[8]).toBeNull()
  })

  it('decodes multi-token BIO spans and orphan I- tags with minScore filtering', () => {
    const text = 'Owner: John Smith lives at 北京市朝阳区'
    const tokens = ['<s>', '▁Owner', ':', '▁John', '▁Smith', '▁lives', '▁at', '▁北京', '市朝阳区', '</s>']
    const offsets = alignTokenOffsets(text, tokens)
    const logits = makeLogits(tokens.length, 5, [
      { id: 0 }, // <s>
      { id: 0 }, // Owner
      { id: 0 }, // :
      { id: 1, score: 4 }, // B-private_person (John)
      { id: 2, score: 4 }, // I-private_person (Smith)
      { id: 0 }, // lives
      { id: 0 }, // at
      { id: 4, score: 4 }, // orphan I-private_address (北京)
      { id: 4, score: 4 }, // I-private_address (市朝阳区)
      { id: 0 } // </s>
    ])

    const entities = decodeBioLogits(text, offsets, logits, tokens.length, 5, ID2LABEL, 0.5)
    expect(entities).toHaveLength(2)
    expect(entities[0]).toMatchObject({ label: 'private_person', value: 'John Smith' })
    expect(text.slice(entities[0].start, entities[0].end)).toBe('John Smith')
    expect(entities[1]).toMatchObject({ label: 'private_address', value: '北京市朝阳区' })
    expect(text.slice(entities[1].start, entities[1].end)).toBe('北京市朝阳区')
  })

  it('filters low-confidence spans', () => {
    const text = 'Maybe Alice'
    const tokens = ['▁Maybe', '▁Alice']
    const offsets = alignTokenOffsets(text, tokens)
    const logits = new Float32Array([
      5, -5, -5, -5, -5,
      // Alice: B-private_person barely beats O (~0.55)
      0, 0.2, -5, -5, -5
    ])

    expect(decodeBioLogits(text, offsets, logits, 2, 5, ID2LABEL, 0.8)).toEqual([])
    expect(decodeBioLogits(text, offsets, logits, 2, 5, ID2LABEL, 0.5)).toHaveLength(1)
  })

  it('splits long text into bounded overlapping windows and deduplicates merged entities', () => {
    const longText = 'line one\n'.repeat(300)
    const windows = splitTextIntoWindows(longText, 500, 100, 4)
    expect(windows).toHaveLength(4)
    expect(windows[0].offset).toBe(0)
    expect(windows[1].offset).toBeLessThan(windows[0].offset + windows[0].text.length)

    const merged = mergeWindowEntities([
      [{ start: 10, end: 20, value: 'John Smith', label: 'private_person', score: 0.9 }],
      [
        { start: 12, end: 20, value: 'hn Smith', label: 'private_person', score: 0.7 },
        { start: 100, end: 110, value: '1234567890', label: 'phone', score: 0.85 }
      ]
    ])
    expect(merged).toHaveLength(2)
    expect(merged[0].value).toBe('John Smith')
    expect(merged[1].value).toBe('1234567890')
  })

  it('maps astrlink-guard labels to RedactionCategory values', () => {
    expect(mapNerLabelToRedactionCategory('private_person')).toBe('person')
    expect(mapNerLabelToRedactionCategory('private_address')).toBe('address')
    expect(mapNerLabelToRedactionCategory('payment_card')).toBe('bank_card')
    expect(mapNerLabelToRedactionCategory('common_secret')).toBe('token')
    expect(mapNerLabelToRedactionCategory('url')).toBe('url')
    expect(mapNerLabelToRedactionCategory('private_date')).toBe('date')
    expect(mapNerLabelToRedactionCategory('email')).toBe('email')
    expect(mapNerLabelToRedactionCategory('unknown_label')).toBeNull()
  })
})
