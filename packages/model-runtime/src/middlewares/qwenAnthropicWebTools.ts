import type { LanguageModelMiddleware } from 'ai'

export const QWEN_ANTHROPIC_CLIENT_IDENTIFIER = 'x-anthropic-billing-header: cc_entrypoint=cli;'

/** Qwen requires its documented client identifier in the system body for native Anthropic web tools. */
export function createQwenAnthropicWebToolsMiddleware(): LanguageModelMiddleware {
  return {
    specificationVersion: 'v3',
    transformParams: async ({ params }) => {
      const hasWebTool = params.tools?.some(
        (tool) => tool.type === 'provider' && /^anthropic\.web_(search|fetch)_\d+$/.test(tool.id)
      )
      if (
        !hasWebTool ||
        params.prompt.some(
          (message) => message.role === 'system' && message.content.includes(QWEN_ANTHROPIC_CLIENT_IDENTIFIER)
        )
      ) {
        return params
      }
      return {
        ...params,
        prompt: [{ role: 'system', content: QWEN_ANTHROPIC_CLIENT_IDENTIFIER }, ...params.prompt]
      }
    }
  }
}
