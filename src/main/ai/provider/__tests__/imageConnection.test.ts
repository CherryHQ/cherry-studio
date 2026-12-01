import { describe, expect, it } from 'vitest'

import { ENDPOINT_TYPE } from '@shared/data/types/model'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

import { makeModel, makeProvider } from '../../__tests__/fixtures'
import { imageConnectionKey } from '../imageConnection'

describe('imageConnectionKey', () => {
  it('changes for qwencloud when only the chat-completions host changes while responses is selected', () => {
    const model = makeModel({
      id: 'qwencloud::qwen-image-max',
      providerId: 'qwencloud',
      apiModelId: 'qwen-image-max',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES]
    })
    const baseProvider = makeProvider({
      id: 'qwencloud',
      presetProviderId: SystemProviderIds.qwencloud,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: 'https://maas.qwencloudapi.com/compatible-mode/v1/'
        },
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
          baseUrl: 'https://maas.qwencloudapi.com/compatible-mode/v1/'
        }
      }
    })
    const updatedChatHostProvider = makeProvider({
      id: 'qwencloud',
      presetProviderId: SystemProviderIds.qwencloud,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: 'https://custom-qwen.example.com/compatible-mode/v1/'
        },
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
          baseUrl: 'https://maas.qwencloudapi.com/compatible-mode/v1/'
        }
      }
    })

    expect(imageConnectionKey(updatedChatHostProvider, model)).not.toBe(imageConnectionKey(baseProvider, model))
  })
})
