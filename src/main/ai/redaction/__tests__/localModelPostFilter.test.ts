import { describe, expect, it } from 'vitest'

import { filterLocalModelSpans } from '../filters/localModelPostFilter'
import type { DetectedSpan } from '../types'

function makeSpan(text: string, value: string, category: DetectedSpan['category'], confidence = 0.92): DetectedSpan {
  const start = text.indexOf(value)
  return {
    start,
    end: start + value.length,
    value,
    layer: 'local_model',
    category,
    confidence
  }
}

describe('filterLocalModelSpans', () => {
  it('keeps high-confidence names, addresses, and credentialed URLs', () => {
    const text = '联系人张三住在北京市朝阳区建国路88号，联系 John Smith，连接 https://user:secret@db.internal'
    const spans = [
      makeSpan(text, '张三', 'person', 0.91),
      makeSpan(text, '北京市朝阳区建国路88号', 'address', 0.89),
      makeSpan(text, 'John Smith', 'person', 0.94),
      makeSpan(text, 'https://user:secret@db.internal', 'url', 0.9)
    ]

    expect(filterLocalModelSpans(text, spans).map((s) => s.value)).toEqual([
      '张三',
      '北京市朝阳区建国路88号',
      'John Smith',
      'https://user:secret@db.internal'
    ])
  })

  it('suppresses code identifiers, inline backtick tokens, file paths, plain public URLs, and low-confidence hits', () => {
    const text = 'See `Alice`, RedactionService, max_retries, src/main/index.ts, https://github.com/CherryHQ and Bob'
    const spans = [
      makeSpan(text, 'Alice', 'person', 0.95),
      makeSpan(text, 'RedactionService', 'person', 0.95),
      makeSpan(text, 'max_retries', 'account', 0.95),
      makeSpan(text, 'src/main/index.ts', 'address', 0.95),
      makeSpan(text, 'https://github.com/CherryHQ', 'url', 0.95),
      makeSpan(text, 'Bob', 'person', 0.7)
    ]

    expect(filterLocalModelSpans(text, spans)).toEqual([])
  })
})
