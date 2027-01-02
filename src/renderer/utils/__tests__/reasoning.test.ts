import { describe, expect, it } from 'vitest'

import { ENDPOINT_TYPE, type Model, MODEL_CAPABILITY, SERVER_TOOL } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { getUnavailableReasoningEfforts } from '../reasoning'

const model: Model = {
  id: 'openai::gpt-5',
  providerId: 'openai',
  apiModelId: 'gpt-5',
  name: 'GPT-5',
  capabilities: [MODEL_CAPABILITY.REASONING, MODEL_CAPABILITY.FUNCTION_CALL],
  supportsStreaming: true,
  isEnabled: true,
  isHidden: false,
  reasoning: { selectableEfforts: ['minimal', 'low', 'medium', 'high'] }
}

const provider = {
  id: 'openai',
  defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
  serverTools: [{ id: SERVER_TOOL.WEB_SEARCH, modelScope: 'model-dependent' }]
} as Provider

const nativeSearch = {
  webSearchEnabled: true,
  clientSearchAvailable: false,
  clientFetchAvailable: false,
  modelToolsPreferred: true
}

describe('getUnavailableReasoningEfforts', () => {
  it('hides the incompatible native-search grade and restores it when search is turned off', () => {
    expect(getUnavailableReasoningEfforts(model, provider, nativeSearch)).toEqual(['minimal'])
    expect(getUnavailableReasoningEfforts(model, provider, { ...nativeSearch, webSearchEnabled: false })).toEqual([])
    expect(model.reasoning?.selectableEfforts).toEqual(['minimal', 'low', 'medium', 'high'])
  })

  it.each([true, false])('keeps Minimal when client search works, with native preference %s', (modelToolsPreferred) => {
    expect(
      getUnavailableReasoningEfforts(model, provider, {
        ...nativeSearch,
        clientSearchAvailable: true,
        modelToolsPreferred
      })
    ).toEqual([])
  })

  it('does not hide a grade merely because the provider has no native search backend', () => {
    expect(getUnavailableReasoningEfforts(model, { ...provider, serverTools: [] }, nativeSearch)).toEqual([])
  })

  it('does not hide reasoning grades for an unrelated native-tool conflict', () => {
    const gemini: Model = {
      ...model,
      id: 'gemini::gemini-2.5-pro',
      providerId: 'gemini',
      apiModelId: 'gemini-2.5-pro',
      reasoning: { selectableEfforts: ['low', 'high'] }
    }
    const geminiProvider = {
      id: 'gemini',
      defaultChatEndpoint: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
      serverTools: [{ id: SERVER_TOOL.WEB_SEARCH, modelScope: 'model-dependent' }]
    } as Provider

    expect(
      getUnavailableReasoningEfforts(gemini, geminiProvider, { ...nativeSearch, hasFunctionToolSignals: true })
    ).toEqual([])
  })
})
