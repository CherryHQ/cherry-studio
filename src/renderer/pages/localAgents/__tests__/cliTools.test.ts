import { describe, expect, it } from 'vitest'

import { CLI_TOOLS } from '@renderer/components/icons/CliIcon'
import { filterSupportedProvidersForCliTool } from '@renderer/services/cliConfig'
import type { Provider } from '@shared/data/types/provider'
import { CodeCli, GATEWAY_CAPABLE_CLI_TOOLS, LOGIN_CAPABLE_CLI_TOOLS } from '@shared/types/codeCli'

describe('CLI_TOOLS', () => {
  it('exposes every CodeCli enum value with a renderable icon component', () => {
    const expectedValues = Object.values(CodeCli)
    const actualValues = CLI_TOOLS.map((tool) => tool.value)

    expect(actualValues.sort()).toEqual([...expectedValues].sort())

    for (const tool of CLI_TOOLS) {
      expect(typeof tool.icon).toBe('function')
    }
  })
})

describe('LOGIN_CAPABLE_CLI_TOOLS', () => {
  it('covers the tools that support launching with existing CLI credentials', () => {
    expect([...LOGIN_CAPABLE_CLI_TOOLS].sort()).toEqual(
      [
        CodeCli.CLAUDE_CODE,
        CodeCli.OPENAI_CODEX,
        CodeCli.ANTIGRAVITY_CLI,
        CodeCli.QWEN_CODE,
        CodeCli.KIMI_CODE,
        CodeCli.PI,
        CodeCli.OMP,
        CodeCli.MINIMAX_CODE
      ].sort()
    )
  })
})

describe('Hermes provider support', () => {
  const provider = (partial: Record<string, unknown>): Provider =>
    ({ id: 'provider', name: 'Provider', endpointConfigs: {}, ...partial }) as unknown as Provider

  it('offers the Unified Gateway plus Anthropic and OpenAI-compatible providers', () => {
    expect(GATEWAY_CAPABLE_CLI_TOOLS.has(CodeCli.HERMES)).toBe(true)
    const supported = filterSupportedProvidersForCliTool(CodeCli.HERMES, [
      provider({ id: 'anthropic', endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://api.example' } } }),
      provider({ id: 'chat', endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://api.example/v1' } } }),
      provider({ id: 'gemini', endpointConfigs: { 'google-generate-content': { baseUrl: 'https://api.example' } } })
    ])

    expect(supported.map((item) => item.id)).toEqual(['anthropic', 'chat'])
  })
})

describe('MiniMax Code provider support', () => {
  const provider = (partial: Record<string, unknown>): Provider =>
    ({ id: 'provider', name: 'Provider', endpointConfigs: {}, ...partial }) as unknown as Provider

  it('offers the Unified Gateway plus Anthropic and OpenAI-compatible providers', () => {
    expect(GATEWAY_CAPABLE_CLI_TOOLS.has(CodeCli.MINIMAX_CODE)).toBe(true)
    expect(LOGIN_CAPABLE_CLI_TOOLS.has(CodeCli.MINIMAX_CODE)).toBe(true)
    const supported = filterSupportedProvidersForCliTool(CodeCli.MINIMAX_CODE, [
      provider({ id: 'anthropic', endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://api.example' } } }),
      provider({ id: 'responses', endpointConfigs: { 'openai-responses': { baseUrl: 'https://api.example/v1' } } }),
      provider({ id: 'gemini', endpointConfigs: { 'google-generate-content': { baseUrl: 'https://api.example' } } })
    ])

    expect(supported.map((item) => item.id)).toEqual(['anthropic', 'responses'])
  })
})

describe('OMP provider support', () => {
  const provider = (partial: Record<string, unknown>): Provider =>
    ({ id: 'provider', name: 'Provider', endpointConfigs: {}, ...partial }) as unknown as Provider

  it('offers the Unified Gateway plus Anthropic, OpenAI-compatible and Gemini providers', () => {
    expect(GATEWAY_CAPABLE_CLI_TOOLS.has(CodeCli.OMP)).toBe(true)
    expect(LOGIN_CAPABLE_CLI_TOOLS.has(CodeCli.OMP)).toBe(true)
    const supported = filterSupportedProvidersForCliTool(CodeCli.OMP, [
      provider({ id: 'anthropic', endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://api.example' } } }),
      provider({
        id: 'chat',
        endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://api.example/v1' } }
      }),
      provider({ id: 'gemini', endpointConfigs: { 'google-generate-content': { baseUrl: 'https://api.example' } } })
    ])

    expect(supported.map((item) => item.id)).toEqual(['anthropic', 'chat', 'gemini'])
  })
})

describe('Antigravity provider support', () => {
  it('matches Gemini-compatible providers and offers the Unified Gateway', () => {
    const providers = [
      {
        id: 'gemini',
        endpointConfigs: { 'google-generate-content': { baseUrl: 'https://google.example' } }
      },
      { id: 'aihubmix', endpointConfigs: {} },
      { id: 'anthropic', endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://anthropic.example' } } }
    ] as unknown as Provider[]

    const antigravityIds = filterSupportedProvidersForCliTool(CodeCli.ANTIGRAVITY_CLI, providers).map(
      (provider) => provider.id
    )

    expect(antigravityIds).toEqual(['gemini', 'aihubmix'])
    expect(GATEWAY_CAPABLE_CLI_TOOLS.has(CodeCli.ANTIGRAVITY_CLI)).toBe(true)
  })
})

describe('DeepSeek Harness provider support', () => {
  const provider = (partial: Record<string, unknown>): Provider =>
    ({
      id: 'provider',
      name: 'Provider',
      authType: 'api-key',
      apiKeys: [],
      endpointConfigs: {},
      ...partial
    }) as unknown as Provider

  it('offers the Unified Gateway and providers with usable API-key credentials', () => {
    expect(GATEWAY_CAPABLE_CLI_TOOLS.has(CodeCli.DEEPSEEK_HARNESS)).toBe(true)
    const supported = filterSupportedProvidersForCliTool(CodeCli.DEEPSEEK_HARNESS, [
      provider({
        id: 'api-key',
        apiKeys: [{ id: 'key', isEnabled: true }],
        defaultChatEndpoint: 'openai-responses',
        endpointConfigs: {
          'openai-responses': { baseUrl: 'https://api.example/v1', dialect: { developerRole: true } }
        }
      }),
      provider({
        id: 'keyless',
        authOptional: true,
        endpointConfigs: { 'anthropic-messages': { baseUrl: 'http://127.0.0.1:11434' } }
      }),
      provider({
        id: 'missing-key',
        endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://api.example/v1' } }
      }),
      provider({
        id: 'oauth-with-api-key',
        authType: 'oauth',
        apiKeys: [{ id: 'key', isEnabled: true }],
        endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://api.example' } }
      }),
      provider({
        id: 'oauth-only',
        authType: 'oauth',
        authMethods: ['oauth'],
        authOptional: true,
        apiKeys: [{ id: 'stale-key', isEnabled: true }],
        endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://api.example' } }
      }),
      provider({
        id: 'gemini-only',
        apiKeys: [{ id: 'key', isEnabled: true }],
        endpointConfigs: { 'google-generate-content': { baseUrl: 'https://google.example' } }
      })
    ])

    expect(supported.map((item) => item.id)).toEqual(['api-key', 'keyless', 'oauth-with-api-key'])
  })

  it('excludes providers without developer role and without an Anthropic fallback', () => {
    const supported = filterSupportedProvidersForCliTool(CodeCli.DEEPSEEK_HARNESS, [
      provider({
        id: 'openai-only-no-developer-role',
        apiKeys: [{ id: 'key', isEnabled: true }],
        defaultChatEndpoint: 'openai-chat-completions',
        endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://api.example/v1' } }
      }),
      provider({
        id: 'openai-only-with-developer-role',
        apiKeys: [{ id: 'key', isEnabled: true }],
        defaultChatEndpoint: 'openai-chat-completions',
        endpointConfigs: {
          'openai-chat-completions': { baseUrl: 'https://api.example/v1', dialect: { developerRole: true } }
        }
      }),
      provider({
        id: 'no-developer-role-but-has-anthropic-fallback',
        apiKeys: [{ id: 'key', isEnabled: true }],
        defaultChatEndpoint: 'openai-chat-completions',
        endpointConfigs: {
          'openai-chat-completions': { baseUrl: 'https://api.example/v1' },
          'anthropic-messages': { baseUrl: 'https://api.example/anthropic' }
        }
      })
    ])

    expect(supported.map((item) => item.id)).toEqual([
      'openai-only-with-developer-role',
      'no-developer-role-but-has-anthropic-fallback'
    ])
  })
})
