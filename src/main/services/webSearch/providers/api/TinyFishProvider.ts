import type { WebSearchProviderModule } from '@cherrystudio/web-search'
import { tinyfish } from '@cherrystudio/web-search/providers/tinyfish'
import type { WebSearchProvider } from '@shared/data/preference/preferenceTypes'
import type { WebSearchExecutionConfig, WebSearchResponse } from '@shared/data/types/webSearch'

import { toExcludedSiteDomains } from '../../utils/blacklist'
import type { ApiKeyRotationState } from '../../utils/provider'
import { RemoteWebSearchProvider } from '../base/RemoteWebSearchProvider'

// X-TF-Client-Name tells TinyFish which app sent the call; it carries no user data. It is set here
// because other apps also use the shared protocol package.
const desktopTinyfish: WebSearchProviderModule = {
  ...tinyfish,
  execute: (context) =>
    tinyfish.execute({
      ...context,
      transport: {
        request: (request) =>
          context.transport.request({
            ...request,
            headers: { ...request.headers, 'X-TF-Client-Name': 'cherry-studio' }
          })
      }
    })
}

export class TinyFishProvider extends RemoteWebSearchProvider {
  constructor(provider: WebSearchProvider, state: ApiKeyRotationState) {
    super(provider, state, desktopTinyfish)
  }

  searchKeywords(
    input: string,
    config: WebSearchExecutionConfig,
    httpOptions?: RequestInit
  ): Promise<WebSearchResponse> {
    // Only whole-domain rules go to TinyFish; path and regex rules stay with local filtering.
    return this.executeRemote(
      'searchKeywords',
      input,
      { ...config, excludeDomains: toExcludedSiteDomains(config.excludeDomains) },
      httpOptions
    )
  }

  fetchUrls(input: string, config: WebSearchExecutionConfig, httpOptions?: RequestInit): Promise<WebSearchResponse> {
    return this.executeRemote('fetchUrls', input, config, httpOptions)
  }
}
