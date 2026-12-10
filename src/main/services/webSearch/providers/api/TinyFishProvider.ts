import { tinyfish } from '@cherrystudio/web-search/providers/tinyfish'
import type { WebSearchProvider } from '@shared/data/preference/preferenceTypes'
import type { WebSearchExecutionConfig, WebSearchResponse } from '@shared/data/types/webSearch'

import { toExcludedSiteDomains } from '../../utils/blacklist'
import type { ApiKeyRotationState } from '../../utils/provider'
import { RemoteWebSearchProvider } from '../base/RemoteWebSearchProvider'

export class TinyFishProvider extends RemoteWebSearchProvider {
  constructor(provider: WebSearchProvider, state: ApiKeyRotationState) {
    super(provider, state, tinyfish)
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
