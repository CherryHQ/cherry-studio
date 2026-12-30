import { isWebSearchError } from '@cherrystudio/web-search'
import { WebSearchConfigError, webSearchService } from '@main/services/webSearch'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { vaultErrorCodes } from '@shared/ipc/errors/vault'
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
    if (senderId === null) throw new IpcError(vaultErrorCodes.VAULT_WINDOW_REQUIRED)
    await webSearchService.syncDeepSeekKeys()
  },
  'web_search.search_keywords': async (request) => {
    await webSearchService.searchKeywords(request, undefined, { fallback: false }).catch((error: unknown) => {
      if (
        request.providerId === 'exa-mcp' &&
        error instanceof WebSearchConfigError &&
        error.code === 'api_key_missing'
      ) {
        throw new IpcError(webSearchErrorCodes.WEB_SEARCH_EXA_MCP_KEY_REQUIRED, error.message)
      }
      rethrowCheckError(error, 'searchKeywords')
    })
  },
  'web_search.fetch_urls': async (request) => {
    await webSearchService
      .fetchUrls(request, undefined, { fallback: false })
      .catch((error: unknown) => rethrowCheckError(error, 'fetchUrls'))
  }
}
