import { beforeEach, describe, expect, it, vi } from 'vitest'

const fetchRemoteTextMock = vi.hoisted(() => vi.fn())
const extractReadableMarkdownMock = vi.hoisted(() => vi.fn())

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn()
    })
  }
}))

vi.mock('@main/utils/remoteFetch', () => ({
  fetchRemoteDocument: fetchRemoteTextMock
}))

vi.mock('@main/services/readableContent', () => ({
  readableContentService: { extractReadableMarkdown: extractReadableMarkdownMock }
}))

import { fetchWebSearchContent } from '../fetchContent'

describe('fetchWebSearchContent', () => {
  beforeEach(() => {
    fetchRemoteTextMock.mockReset()
    extractReadableMarkdownMock.mockReset()
    extractReadableMarkdownMock.mockResolvedValue({ title: '', content: '' })
  })

  it('keeps literal markup and indentation in fetched source code', async () => {
    const text = 'def page():\n    return "<script>start()</script>"\n'
    fetchRemoteTextMock.mockResolvedValue({ text, inputKind: 'text' })

    expect((await fetchWebSearchContent('https://example.com/raw')).content).toBe(text)
  })

  it('normalizes empty readability output to an empty string', async () => {
    fetchRemoteTextMock.mockResolvedValue({ text: '<html><body><div></div></body></html>', inputKind: 'html' })

    const result = await fetchWebSearchContent('https://example.com/article')

    expect(result).toEqual({
      title: 'https://example.com/article',
      url: 'https://example.com/article',
      content: '',
      sourceInput: 'https://example.com/article'
    })
  })

  it('parses fetched HTML in the shared worker and passes through the abort signal', async () => {
    const html = '<html><body><article><p>hello</p></article></body></html>'
    const controller = new AbortController()
    fetchRemoteTextMock.mockResolvedValue({ text: html, inputKind: 'html' })
    extractReadableMarkdownMock.mockResolvedValue({ title: 'Worker title', content: 'hello' })

    const result = await fetchWebSearchContent('https://example.com/article', { signal: controller.signal })

    expect(extractReadableMarkdownMock).toHaveBeenCalledWith(html, { signal: controller.signal })
    expect(result.title).toBe('Worker title')
    expect(result.content).toBe('hello')
  })

  it('follows a redirect instead of dropping the search result', async () => {
    // Mirrors fetchRemoteText: hops are opt-in, and 0 turns any 3xx into an error.
    fetchRemoteTextMock.mockImplementation(async (_url: string, options: { maxRedirects?: number }) => {
      if (!options.maxRedirects) throw new Error('HTTP error: 301')
      return { text: '<html><body><article><p>hello</p></article></body></html>', inputKind: 'html' }
    })
    extractReadableMarkdownMock.mockResolvedValue({ title: 'Moved article', content: 'hello' })

    await expect(fetchWebSearchContent('https://example.com/article')).resolves.toMatchObject({
      title: 'Moved article',
      content: 'hello'
    })
  })

  it('throws when fetching content fails', async () => {
    fetchRemoteTextMock.mockRejectedValue(new Error('HTTP error: 500'))

    await expect(fetchWebSearchContent('https://example.com/article')).rejects.toThrow('HTTP error: 500')
  })

  it('propagates remote fetch safety errors', async () => {
    fetchRemoteTextMock.mockRejectedValue(new Error('Unsafe remote url: local or private addresses are not allowed'))

    await expect(fetchWebSearchContent('http://169.254.169.254/latest/meta-data/')).rejects.toThrow(/local or private/)
  })

  it('propagates caller aborts from the shared worker', async () => {
    const abortError = Object.assign(new Error('request aborted'), { name: 'AbortError' })
    fetchRemoteTextMock.mockResolvedValue({
      text: '<html><body><article><p>hello</p></article></body></html>',
      inputKind: 'html'
    })
    extractReadableMarkdownMock.mockRejectedValue(abortError)

    await expect(fetchWebSearchContent('https://example.com/article')).rejects.toBe(abortError)
  })
})
