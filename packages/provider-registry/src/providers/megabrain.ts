import { openaiCompatible } from './types'

// One key for Claude, GPT, Gemini, Grok, Kimi, GLM, DeepSeek and Qwen. Chat Completions at
// /api/gateway/v1 (models from the live `/v1/models` list), Anthropic Messages at /api/anthropic.
export default openaiCompatible({
  id: 'megabrain',
  name: 'MegaBrain',
  availableInEditions: ['global'],
  baseUrl: 'https://getmegabrain.com/api/gateway/v1',
  anthropic: 'https://getmegabrain.com/api/anthropic',
  reasoningFormat: { type: 'openai-chat' },
  website: {
    apiKey: 'https://getmegabrain.com/keys',
    docs: 'https://getmegabrain.com/docs/gateway',
    models: 'https://getmegabrain.com/models',
    official: 'https://getmegabrain.com'
  }
})
