import { ENDPOINT_TYPE, type EndpointType } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { matchesPreset } from '@shared/utils/provider'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

const chat = ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
const responses = ENDPOINT_TYPE.OPENAI_RESPONSES
const messages = ENDPOINT_TYPE.ANTHROPIC_MESSAGES
const endpoints = [chat, responses, messages] as const

// Keep explicit routing on the selected host. A saved model may outlive
// edits to the default endpoint or to an individual secondary URL.
export function lunomiRoutes(provider: Provider): EndpointType[] | undefined {
  if (!matchesPreset(provider, SystemProviderIds.lunomi)) return undefined
  const selected = provider.defaultChatEndpoint ?? chat
  const routes = endpoints.filter((type) => {
    const expected = type === messages ? 'https://api.lunomi.io' : 'https://api.lunomi.io/v1'
    return provider.endpointConfigs?.[type]?.baseUrl?.replace(/\/+$/, '') === expected
  })
  if (!routes.some((type) => type === selected)) return []
  return [selected, ...routes.filter((type) => type !== selected)]
}
