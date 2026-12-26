import type { ChatCompletionRequest } from '@copilotkit/aimock'

import { startAimockServer } from '../../../helpers/ai/aimockServer'

export async function startTranslationSettingsServer() {
  const inputs = [
    '今天阳光明媚，我们一起去公园散步，欣赏美丽的花朵。',
    '明天天气晴朗，我们准备一起去图书馆阅读有趣的书籍。',
    '周末我们计划去博物馆参观，了解这座城市悠久的历史。'
  ]
  const answers = [
    'It is sunny today. Let us walk in the park and enjoy the beautiful flowers.',
    'The weather will be fine tomorrow. We plan to read interesting books at the library.',
    'This weekend we plan to visit the museum and learn about the long history of this city.'
  ]
  const server = await startAimockServer()
  for (const [index, input] of inputs.entries()) {
    const detection = { content: 'zh-cn', usage: { prompt_tokens: 17, completion_tokens: 3 } }
    server.addFixture({
      match: { systemMessage: 'Detect the language in the user message.', userMessage: input },
      response: detection
    })
    // The regression controller can also run against released builds.
    server.addFixture({
      match: { systemMessage: [input, 'precisely identify the language'], userMessage: 'follow system prompt' },
      response: detection
    })
    server.addFixture({
      match: { userMessage: input },
      response: { content: answers[index], usage: { prompt_tokens: 29, completion_tokens: 11 } }
    })
  }
  return {
    baseUrl: server.baseUrl,
    get requests() {
      return server.requests.map(({ body }) => body as ChatCompletionRequest)
    },
    inputs,
    answers,
    close: () => server.close()
  }
}
