import { application } from '@application'
import { isWebSearchError } from '@cherrystudio/web-search'
import { providerService } from '@data/services/ProviderService'
import { webSearchService } from '@main/services/webSearch'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { VaultErrorCode } from '@shared/ipc/errors/vault'
import { webSearchErrorCodes } from '@shared/ipc/errors/webSearch'
import type { webSearchRequestSchemas } from '@shared/ipc/schemas/webSearch'
import type { IpcHandlersFor } from '@shared/ipc/types'

function rethrowCheckError(error: unknown, capability: 'searchKeywords' | 'fetchUrls'): never {
  if (isWebSearchError(error) && error.providerId === 'querit' && error.capability === capability) {
    if (error.kind === 'invalid_response' && error.code === 'schema_mismatch') {
      throw new IpcError(webSearchErrorCodes.WEB_SEARCH_QUERIT_INVALID_RESPONSE, error.message)
    }
    if (capability === 'fetchUrls' && error.kind === 'provider' && error.code === 'page_fetch_failed') {
      throw new IpcError(webSearchErrorCodes.WEB_SEARCH_PAGE_FETCH_FAILED, error.message)
    }
  }
  throw error
}

/**
 * Thin adapters for the web-search request routes: each one forwards a parsed route
 * call to a `WebSearchService` method (business logic + API-key rotation state stay in
 * that service).
 *
 * All routes are `output: z.void()` — the renderer only awaits success/failure for the
 * settings "check" flow. Checks disable provider fallback so a working ExaMCP or Cherry
 * Fetch fallback cannot make a broken selected provider appear healthy.
 */
export const webSearchHandlers: IpcHandlersFor<typeof webSearchRequestSchemas> = {
  'web_search.sync_deepseek_keys': async (_, { senderId }) => {
    if (senderId === null) throw new IpcError(VaultErrorCode.VAULT_WINDOW_REQUIRED)
    const apiKeys = providerService.getApiKeysForRuntime('deepseek', { enabled: true }).map((entry) => entry.key)
    if (!apiKeys.length) throw new Error('No enabled DeepSeek key')
    const prefs = application.get('PreferenceService')
    const name = 'chat.web_search.provider_overrides'
    const overrides = prefs.get(name)
    await prefs.set(name, { ...overrides, deepseek: { ...overrides.deepseek, apiKeys } })
  },
  'web_search.search_keywords': async (request) => {
    await webSearchService
      .searchKeywords(request, undefined, { fallback: false })
      .catch((error: unknown) => rethrowCheckError(error, 'searchKeywords'))
  },
  'web_search.fetch_urls': async (request) => {
    await webSearchService
      .fetchUrls(request, undefined, { fallback: false })
      .catch((error: unknown) => rethrowCheckError(error, 'fetchUrls'))
  }
}
