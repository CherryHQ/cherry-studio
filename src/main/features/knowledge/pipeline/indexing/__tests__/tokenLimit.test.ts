import { describe, expect, it, vi } from 'vitest'

import type { ChunkedKnowledgeContent } from '../chunk'
import { refineChunksByTokenLimit } from '../tokenLimit'

const countChars = async (text: string) => text.length

function expectVerbatimSlices(chunked: ChunkedKnowledgeContent) {
  for (const chunk of chunked.chunks) {
    expect(chunked.contentText.slice(chunk.charStart, chunk.charEnd)).toBe(chunk.text)
  }
}

describe('refineChunksByTokenLimit', () => {
  it('keeps chunks that are already within the token limit', async () => {
    const chunked: ChunkedKnowledgeContent = {
      contentText: 'alpha\n\nbeta',
      chunks: [
        { unitIndex: 4, charStart: 0, charEnd: 5, text: 'alpha' },
        { unitIndex: 9, charStart: 7, charEnd: 11, text: 'beta' }
      ]
    }

    const refined = await refineChunksByTokenLimit(chunked, {
      maxTokens: 5,
      overlapTokens: 1,
      countTokens: countChars
    })

    expect(refined.contentText).toBe(chunked.contentText)
    expect(refined.chunks).toEqual([
      { unitIndex: 0, charStart: 0, charEnd: 5, text: 'alpha' },
      { unitIndex: 1, charStart: 7, charEnd: 11, text: 'beta' }
    ])
    expectVerbatimSlices(refined)
  })

  it('splits oversized chunks and keeps every emitted chunk under the token limit', async () => {
    const chunked: ChunkedKnowledgeContent = {
      contentText: 'abcdefghij',
      chunks: [{ unitIndex: 0, charStart: 0, charEnd: 10, text: 'abcdefghij' }]
    }

    const refined = await refineChunksByTokenLimit(chunked, {
      maxTokens: 4,
      overlapTokens: 1,
      countTokens: countChars
    })

    expect(refined.chunks.length).toBeGreaterThan(1)
    expect(refined.chunks.map((chunk) => chunk.unitIndex)).toEqual(refined.chunks.map((_, index) => index))
    for (const chunk of refined.chunks) {
      expect(await countChars(chunk.text)).toBeLessThanOrEqual(4)
    }
    for (let index = 1; index < refined.chunks.length; index += 1) {
      const previous = refined.chunks[index - 1]
      const current = refined.chunks[index]
      expect(previous.charEnd - current.charStart).toBeLessThanOrEqual(1)
      expect(current.charStart).toBeGreaterThan(previous.charStart)
    }
    expectVerbatimSlices(refined)
  })

  it('prefers natural boundaries before hard token cuts', async () => {
    const chunked: ChunkedKnowledgeContent = {
      contentText: 'alpha beta gamma',
      chunks: [{ unitIndex: 0, charStart: 0, charEnd: 16, text: 'alpha beta gamma' }]
    }

    const refined = await refineChunksByTokenLimit(chunked, {
      maxTokens: 10,
      overlapTokens: 0,
      countTokens: countChars
    })

    expect(refined.chunks[0]).toEqual({ unitIndex: 0, charStart: 0, charEnd: 10, text: 'alpha beta' })
    expectVerbatimSlices(refined)
  })

  it('counts and overlaps whole Unicode characters when refining a chunk', async () => {
    const text = 'A𠮷😀BC𠮷D'
    const { chunks } = await refineChunksByTokenLimit(
      { contentText: text, chunks: [{ unitIndex: 0, charStart: 0, charEnd: text.length, text }] },
      {
        maxTokens: 2,
        overlapTokens: 1,
        countTokens: async (candidate) => {
          expect(candidate.isWellFormed()).toBe(true)
          return [...candidate].length
        }
      }
    )
    expect(chunks.map((chunk) => chunk.text)).toEqual(['A𠮷', '𠮷😀', '😀B', 'BC', 'C𠮷', '𠮷D'])
  })

  it('clamps overlap and still makes progress', async () => {
    const chunked: ChunkedKnowledgeContent = {
      contentText: 'abcdefghijkl',
      chunks: [{ unitIndex: 0, charStart: 0, charEnd: 12, text: 'abcdefghijkl' }]
    }

    const refined = await refineChunksByTokenLimit(chunked, {
      maxTokens: 4,
      overlapTokens: 99,
      countTokens: countChars
    })

    expect(refined.chunks.length).toBeGreaterThan(1)
    for (let index = 1; index < refined.chunks.length; index += 1) {
      expect(refined.chunks[index].charStart).toBeGreaterThan(refined.chunks[index - 1].charStart)
    }
    expect(refined.chunks.at(-1)?.charEnd).toBe(12)
    expectVerbatimSlices(refined)
  })

  it('batches token counting via countTokensBatch and only splits oversized chunks', async () => {
    const texts = Array.from({ length: 130 }, (_, i) => (i === 70 ? 'oversized-chunk' : `c${i}`))
    let offset = 0
    const chunks = texts.map((text, unitIndex) => {
      const charStart = offset
      const charEnd = charStart + text.length
      offset = charEnd + 1
      return { unitIndex, charStart, charEnd, text }
    })
    const countTokensBatch = vi.fn(async (batch: string[]) => batch.map((text) => text.length))
    const countTokens = vi.fn(countChars)

    const refined = await refineChunksByTokenLimit(
      { contentText: texts.join(' '), chunks },
      { maxTokens: 5, overlapTokens: 0, countTokens, countTokensBatch }
    )

    expect(countTokensBatch).toHaveBeenCalledTimes(3)
    expect(countTokensBatch.mock.calls.map(([batch]) => batch.length)).toEqual([64, 64, 2])
    expect(countTokens.mock.calls.length).toBeGreaterThan(0)
    expect(countTokens.mock.calls.length).toBeLessThan(20)
    expect(refined.chunks.length).toBeGreaterThan(130)
    for (const chunk of refined.chunks) {
      expect(chunk.text.length).toBeLessThanOrEqual(5)
    }
    expectVerbatimSlices(refined)
  })

  it('stops refining immediately when signal is aborted', async () => {
    const controller = new AbortController()
    controller.abort(new Error('token limit aborted'))

    await expect(
      refineChunksByTokenLimit(
        { contentText: 'alpha beta', chunks: [{ unitIndex: 0, charStart: 0, charEnd: 10, text: 'alpha beta' }] },
        { maxTokens: 4, overlapTokens: 0, countTokens: countChars, signal: controller.signal }
      )
    ).rejects.toThrow('token limit aborted')
  })
})
