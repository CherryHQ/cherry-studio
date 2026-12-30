import { describe, expect, it } from 'vitest'

import { alignTokenOffsets, decodeBioLogits, mapNerLabelToRedactionCategory, mergeWindowEntities } from '../bioDecoder'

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

  it('keeps internal whitespace in a date and respects the next entity boundary', () => {
    const text = '1992 年 7 月 3 日 Alice'
    const tokens = ['<s>', '▁1992', '▁', '年', '', '7', '▁', '月', '', '3', '▁', '日', '', 'Alice', '</s>']
    const offsets = alignTokenOffsets(text, tokens)
    const labels = { ...ID2LABEL, '3': 'B-private_date', '4': 'I-private_date' }
    const predictions = [0, 3, 0, 4, 0, 4, 0, 4, 0, 4, 0, 4, 0, 1, 0].map((id) => ({ id }))
    const logits = makeLogits(tokens.length, 5, predictions)
    expect(decodeBioLogits(text, offsets, logits, tokens.length, 5, labels)).toEqual([
      expect.objectContaining({ label: 'private_date', value: '1992 年 7 月 3 日' }),
      expect.objectContaining({ label: 'private_person', value: 'Alice' })
    ])
  })

  it('still rejects unaccounted source text after a valid token', () => {
    expect(() => alignTokenOffsets('Hi Alice 未知', ['<s>', 'Hi', 'Alice', '</s>'])).toThrow(/coverage/)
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

  it('retains overlapping names for post-filtering even when the shorter match scores higher', () => {
    const john = { start: 0, end: 4, value: 'John', label: 'private_person', score: 0.99 }
    const fullName = { ...john, end: 10, value: 'John Smith', score: 0.95 }
    const surname = { ...john, start: 11, end: 12, value: '李' }
    const name = { ...surname, end: 13, value: '李明', score: 0.95 }
    const merged = mergeWindowEntities([
      [john, surname],
      [fullName, name, { ...fullName, score: 0.6 }]
    ])

    expect(merged).toHaveLength(4)
    expect(merged).toEqual(expect.arrayContaining([john, fullName, surname, name]))
  })

  it('preserves source offsets for case-sensitive tokens and normalized punctuation', () => {
    const text = 'Alice alice，张三'
    const tokens = ['<s>', 'Alice', 'a', 'lice', ',', '张', '三', '</s>']
    const offsets = alignTokenOffsets(text, tokens)
    expect(offsets.map((span) => span && text.slice(...span))).toEqual([
      null,
      'Alice',
      'a',
      'lice',
      '，',
      '张',
      '三',
      null
    ])
  })

  it.each([
    {
      text: '## TODO: 我叫张三。',
      tokens: ['##', 'TO', 'DO', ':', '我', '叫', '张', '三', '。'],
      source: ['##', 'TO', 'DO', ':', '我', '叫', '张', '三', '。']
    },
    {
      text: 'size≥128… My name is Sarah Miller.',
      tokens: ['size', '≥', '128', '...', 'My', 'name', 'is', 'Sarah', 'Miller', '.'],
      source: ['size', '≥', '128', '…', 'My', 'name', 'is', 'Sarah', 'Miller', '.']
    },
    { text: 'ɖ\u0301e\u0301', tokens: ['', 'ɖ', '\u0301', 'é'], source: [null, 'ɖ', '\u0301', 'e\u0301'] },
    {
      text: 'I called <unk> and <s> yesterday.',
      tokens: ['I', 'called', '<unk>', 'and', '<s>', 'yesterday', '.'],
      source: ['I', 'called', '<unk>', 'and', '<s>', 'yesterday', '.']
    }
  ])('maps AstrLink Guard tokens to the original UTF-16 spans in $text', ({ text, tokens, source }) => {
    const offsets = alignTokenOffsets(text, ['<s>', ...tokens, '</s>'])
    expect(offsets.map((span) => span && text.slice(...span))).toEqual([null, ...source, null])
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
