import * as z from 'zod'

import { WEB_SEARCH_PROVIDER_CATALOG } from '../catalog'
import { apiUrl, bearer, requestJson } from '../protocols/http'
import type { WebSearchProviderModule } from '../types'

// срезAI (srezai.ru) — веб-поиск для ИИ-агентов: поиск по Рунету и глобальному
// вебу, чтение страниц в Markdown и проверка утверждений с цитатами.
//
// API: POST https://srezai.ru/api/v1/search
// Авторизация: заголовок Authorization: Bearer <ключ вида srz_live_…>
// Ответ: { query, tookMs, results: [{ title, url, content, engine? }] }
//
// Один поисковый запрос стоит 0,10 ₽; пробный режим — 25 запросов в сутки без
// ключа (сервер определяет его по IP, поэтому поле apiKey помечено 'required':
// для постоянного использования ключ нужен).
const SrezaiSearchResponseSchema = z.object({
  query: z.string().optional(),
  results: z
    .array(
      z.object({
        title: z.string().optional(),
        url: z.string().optional(),
        // Основное поле — content; snippet принимаем на случай, если сервер
        // когда-нибудь отдаст сокращённый вариант в отдельном поле.
        content: z.string().optional(),
        snippet: z.string().optional(),
        engine: z.string().optional()
      })
    )
    .default([])
})

export const srezai: WebSearchProviderModule = {
  metadata: WEB_SEARCH_PROVIDER_CATALOG.srezai,
  async execute(context) {
    const { call } = context
    if (call.capability !== 'searchKeywords') throw new TypeError('Expected keyword search')

    const payload = await requestJson(
      context,
      {
        url: apiUrl(context.apiHost, '/api/v1/search'),
        method: 'POST',
        headers: bearer(context),
        body: {
          query: call.input,
          num: call.config.maxResults,
          ...(call.config.excludeDomains?.length
            ? { excludeDomains: call.config.excludeDomains }
            : {})
        }
      },
      SrezaiSearchResponseSchema
    )

    return payload.results.slice(0, call.config.maxResults).map((item) => ({
      title: item.title?.trim() || '',
      url: item.url || '',
      content: (item.content ?? item.snippet ?? '').trim(),
      sourceInput: call.input
    }))
  }
}
