import { beforeEach, describe, expect, it, vi } from 'vitest'

import { type AfterFailure, type TranslationJob, TranslationQueue } from '../TranslationQueue'

const direction = { source: 'ja', target: 'en' }

let session: AbortController
let done: string[]
/** The requests that were made, each with what answers it. */
let asked: { text: string; answer: (translation: string) => void; fail: (error: Error) => void }[]
const afterFailure = vi.fn<(error: unknown, attempt: number) => AfterFailure | Promise<AfterFailure>>()

beforeEach(() => {
  session = new AbortController()
  done = []
  asked = []
  afterFailure.mockReset()
})

function queueOf(texts: readonly string[], atOnce?: number) {
  const queue = new TranslationQueue<TranslationJob>(
    {
      atOnce,
      afterFailure,
      translate: ({ text }) => {
        const { promise, resolve, reject } = Promise.withResolvers<string>()
        asked.push({ text, answer: resolve, fail: reject })
        return promise
      }
    },
    {
      translated: ({ text }, translation) => done.push(`${text} > ${translation}`),
      skipped: ({ text }) => done.push(`${text} skipped`),
      failed: (error) => done.push(`failed: ${(error as Error).message}`)
    },
    session.signal
  )
  for (const text of texts) queue.add({ text, direction })
  return queue
}

const requests = () => asked.map(({ text }) => text)
const asksFor = (...texts: string[]) => vi.waitFor(() => expect(requests()).toEqual(texts))

describe('translating clauses', () => {
  it('translates one clause after another unless the engine allows more', async () => {
    queueOf(['a', 'b'])
    expect(requests()).toEqual(['a'])
    asked[0].answer('A')
    await asksFor('a', 'b')
  })

  it('translates two at once, and none of them waits for the other', async () => {
    const queue = queueOf(['a', 'b', 'c'], 2)
    expect(requests()).toEqual(['a', 'b'])
    asked[1].answer('B')
    await asksFor('a', 'b', 'c')
    asked[2].answer('C')
    await vi.waitFor(() => expect(done).toEqual(['b > B', 'c > C']))

    let idle = false
    const waiting = queue.idle().then(() => (idle = true))
    await Promise.resolve()
    expect(idle).toBe(false)
    asked[0].answer('A')
    await waiting
    expect(done).toEqual(['b > B', 'c > C', 'a > A'])
  })

  it('tries again when the engine says so, and counts the attempts', async () => {
    afterFailure.mockResolvedValueOnce('retry').mockResolvedValueOnce('skip')
    const queue = queueOf(['a', 'b'])
    asked[0].fail(new Error('busy'))
    await asksFor('a', 'a')
    asked[1].fail(new Error('still busy'))
    await asksFor('a', 'a', 'b')
    expect(afterFailure.mock.calls.map(([error, attempt]) => [(error as Error).message, attempt])).toEqual([
      ['busy', 1],
      ['still busy', 2]
    ])
    asked[2].answer('B')
    await queue.idle()
    expect(done).toEqual(['a skipped', 'b > B'])
  })

  it('reports every clause that is left before it fails, and takes no more', async () => {
    afterFailure.mockReturnValue('end')
    const queue = queueOf(['a', 'b', 'c'], 2)
    asked[0].fail(new Error('refused'))
    await vi.waitFor(() => expect(done).toEqual(['a skipped', 'b skipped', 'c skipped', 'failed: refused']))
    queue.add({ text: 'd', direction })
    asked[1].fail(new Error('refused'))
    await queue.idle()
    expect(done.slice(4)).toEqual(['d skipped'])
    expect(requests()).toEqual(['a', 'b'])
  })

  it('makes no other attempt for a clause that was given up while it waited for one', async () => {
    const pause = Promise.withResolvers<AfterFailure>()
    afterFailure.mockReturnValue(pause.promise)
    const queue = queueOf(['a'])
    asked[0].fail(new Error('busy'))
    await vi.waitFor(() => expect(afterFailure).toHaveBeenCalled())
    queue.giveUp()
    pause.resolve('retry')
    await queue.idle()
    expect(requests()).toEqual(['a'])
    expect(done).toEqual(['a skipped'])
  })

  it.each([
    ['answers', () => asked[0].answer('A')],
    ['fails', () => asked[0].fail(new Error('gone'))]
  ])('sends nothing more when the last request %s after the session has ended', async (_, settle) => {
    afterFailure.mockReturnValue('end')
    const queue = queueOf(['a', 'b'])
    session.abort()
    settle()
    await queue.idle()
    expect(requests()).toEqual(['a'])
    expect(done).toEqual([])
  })
})
