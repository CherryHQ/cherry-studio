import * as z from 'zod'

import { WEB_SEARCH_PROVIDER_CATALOG } from '../catalog'
import { apiUrl, invalidResponse, requestJson, requestText } from '../protocols/http'
import type { ProtocolContext, WebSearchProviderModule } from '../types'
import { isHttpUrl } from '../validation'

const ScrapeDoSearchResponseSchema = z.object({
  results: z.array(
    z.object({
      title: z.string().nullish(),
      url: z.string().nullish(),
      content: z.string().nullish(),
      description: z.string().nullish()
    })
  )
})

const TITLE_PREFIX = '- Title:'
const META_LINE = /^- Meta: [A-Za-z][\w:-]*: /
const MARKDOWN_ESCAPE = /\\([!-/:-@[-`{-~])/g
const TEXT_CONTENT_TYPE = /^(?:text\/|application\/(?:[\w.-]+\+)?(?:json|xml)\b)/i

/** Scrape.do authenticates with the `token` query parameter, so the URL holds the API key. */
function requestUrl(context: ProtocolContext, path: string, params: Record<string, string>): string {
  const query = new URLSearchParams({ token: context.call.credentials?.apiKey ?? '', ...params })
  return `${apiUrl(context.apiHost, path)}?${query}`
}

/** Moves the title out of the `- Meta: ` and `- Title: ` lines that may open the Markdown, up to the first blank line. */
function splitHeaderBlock(markdown: string): { title: string; content: string } {
  const body = markdown.replace(/\r\n/g, '\n').trim()
  const lines = body.split('\n')
  const blank = lines.findIndex((line) => !line.trim())
  const block = blank < 0 ? lines : lines.slice(0, blank)
  const isHeader = (line: string) => line.startsWith(TITLE_PREFIX) || META_LINE.test(line)
  const allHeaders = block.every(isHeader)
  // Only meta values span lines, so other text in a block without them is a list that belongs to the page.
  const complete = allHeaders || (blank >= 0 && isHeader(block[0]) && block.some((line) => META_LINE.test(line)))
  if (!complete) return { title: '', content: body }
  const titleLine = block.find((line) => line.startsWith(TITLE_PREFIX)) ?? ''
  return {
    title: titleLine.slice(TITLE_PREFIX.length).trim().replace(MARKDOWN_ESCAPE, '$1'),
    content: lines.slice(block.length).join('\n').trim()
  }
}

export const scrapedo: WebSearchProviderModule = {
  metadata: WEB_SEARCH_PROVIDER_CATALOG.scrapedo,
  async execute(context) {
    const { call } = context
    if (call.capability === 'searchKeywords') {
      const payload = await requestJson(
        context,
        {
          url: requestUrl(context, '/plugin/google/search/light', { q: call.input }),
          method: 'GET',
          headers: { Accept: 'application/json' }
        },
        ScrapeDoSearchResponseSchema
      )
      return payload.results
        .map((item) => ({
          title: item.title?.trim() || '',
          content: item.content?.trim() || item.description?.trim() || '',
          url: item.url?.trim() || '',
          sourceInput: call.input
        }))
        .filter((item) => isHttpUrl(item.url))
        .slice(0, call.config.maxResults)
    }
    if (call.capability !== 'fetchUrls') throw new TypeError('Expected keyword search or URL fetch')
    const response = await requestText(context, {
      url: requestUrl(context, '/', { url: call.input.trim(), output: 'markdown' }),
      method: 'GET',
      headers: {}
    })
    // Scrape.do converts HTML to Markdown and passes other files, such as PDFs, through as raw bytes.
    const contentType = response.headers['content-type']
    if (contentType && !TEXT_CONTENT_TYPE.test(contentType)) {
      throw invalidResponse(context, 'unsupported_content_type', 'Scrape.do returned a file that is not text')
    }
    // Only converted HTML has a header block. Scrape.do marks it with this response header.
    const converted = response.headers['scrape.do-output'] === 'markdown'
    const { title, content } = converted
      ? splitHeaderBlock(response.bodyText)
      : { title: '', content: response.bodyText.trim() }
    if (!content) throw invalidResponse(context, 'empty_content', 'Scrape.do returned empty content')
    return [{ title: title || call.input, content, url: call.input, sourceInput: call.input }]
  }
}
