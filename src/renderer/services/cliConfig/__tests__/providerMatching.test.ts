import { describe, expect, it } from 'vitest'

import type { ApiKeyEntry, Provider } from '@shared/data/types/provider'
import { CodeCli } from '@shared/types/codeCli'
import { MASKED_VAULT_SECRET } from '@shared/utils/vault'

import { extractConnectionFromCliConfigDraft } from '../parser'
import { cliConfigConnectionMatchesProvider } from '../providerMatching'

// Mirrors the provider-registry seed: chat endpoint at https://aihubmix.com/v1,
// no dedicated google-generate-content endpoint.
const aihubmixProvider = {
  id: 'aihubmix',
  name: 'AiHubMix',
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'openai-chat-completions': { baseUrl: 'https://aihubmix.com/v1' }
  }
} as unknown as Provider

const openAIProvider = {
  id: 'deepseek',
  name: 'DeepSeek',
  endpointConfigs: {
    'openai-chat-completions': { baseUrl: 'https://express-ent-admin.cherryin.ai' },
    'openai-responses': { baseUrl: 'https://responses.example.com' }
  }
} as unknown as Provider

const openAIChatProvider = {
  id: 'deepseek-chat',
  name: 'DeepSeek Chat',
  endpointConfigs: {
    'openai-chat-completions': { baseUrl: 'https://express-ent-admin.cherryin.ai' }
  }
} as unknown as Provider

const anthropicProvider = {
  id: 'anthropic',
  name: 'Anthropic',
  endpointConfigs: {
    'anthropic-messages': { baseUrl: 'https://api.anthropic.com' }
  }
} as unknown as Provider

const apiKeys: ApiKeyEntry[] = [{ id: 'k1', key: 'sk-secret', isEnabled: true }]

describe('cliConfigConnectionMatchesProvider', () => {
  it.each([true, false])('uses the main process credential match (%s)', (credentialMatchesProvider) => {
    const connection = extractConnectionFromCliConfigDraft(CodeCli.CLAUDE_CODE, [
      {
        target: 'claude-settings',
        path: 'settings.json',
        language: 'json',
        label: 'Claude',
        preview: { credentialMatchesProvider },
        content: JSON.stringify({
          env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com', ANTHROPIC_AUTH_TOKEN: '••••••••' }
        })
      }
    ])
    expect(cliConfigConnectionMatchesProvider(CodeCli.CLAUDE_CODE, connection, anthropicProvider, apiKeys)).toBe(
      credentialMatchesProvider
    )
  })

  it.each([true, false])(
    'checks local Ollama preview metadata without stored keys (%s)',
    (credentialMatchesProvider) => {
      const baseUrl = 'http://localhost:11434'
      const ollama = {
        ...anthropicProvider,
        id: 'ollama',
        name: 'Ollama',
        authOptional: true,
        endpointConfigs: { 'anthropic-messages': { baseUrl } }
      }
      const connection = { baseUrl, apiKey: MASKED_VAULT_SECRET, credentialMatchesProvider }
      expect(cliConfigConnectionMatchesProvider(CodeCli.CLAUDE_CODE, connection, ollama, [])).toBe(
        credentialMatchesProvider
      )
    }
  )

  it('matches MiniMax Code against the formatted OpenAI or Anthropic endpoint', () => {
    expect(
      cliConfigConnectionMatchesProvider(
        CodeCli.MINIMAX_CODE,
        { baseUrl: 'https://express-ent-admin.cherryin.ai/v1', apiKey: 'sk-secret' },
        openAIChatProvider,
        apiKeys
      )
    ).toBe(true)
    expect(
      cliConfigConnectionMatchesProvider(
        CodeCli.MINIMAX_CODE,
        { baseUrl: 'https://api.anthropic.com', apiKey: 'sk-secret' },
        anthropicProvider,
        apiKeys
      )
    ).toBe(true)
  })

  it('matches Codex and OpenCode against formatted /v1 endpoints', () => {
    expect(
      cliConfigConnectionMatchesProvider(
        CodeCli.OPENAI_CODEX,
        { baseUrl: 'https://responses.example.com/v1', apiKey: 'sk-secret' },
        openAIProvider,
        apiKeys
      )
    ).toBe(true)
    expect(
      cliConfigConnectionMatchesProvider(
        CodeCli.OPEN_CODE,
        { baseUrl: 'https://express-ent-admin.cherryin.ai/v1', apiKey: 'sk-secret' },
        openAIProvider,
        apiKeys
      )
    ).toBe(true)
  })

  it('keeps Claude matching on the raw Anthropic endpoint', () => {
    expect(
      cliConfigConnectionMatchesProvider(
        CodeCli.CLAUDE_CODE,
        { baseUrl: 'https://api.anthropic.com/v1', apiKey: 'sk-secret' },
        anthropicProvider,
        apiKeys
      )
    ).toBe(false)
    expect(
      cliConfigConnectionMatchesProvider(
        CodeCli.CLAUDE_CODE,
        { baseUrl: 'https://api.anthropic.com', apiKey: 'sk-secret' },
        anthropicProvider,
        apiKeys
      )
    ).toBe(true)
  })

  it('does not treat the same Gemini proxy URL as a match for non-Gemini tools', () => {
    expect(
      cliConfigConnectionMatchesProvider(
        CodeCli.OPENAI_CODEX,
        { baseUrl: 'https://aihubmix.com/gemini' },
        aihubmixProvider,
        apiKeys
      )
    ).toBe(false)
  })

  it('rejects a connection for the same provider when the configured api key differs', () => {
    expect(
      cliConfigConnectionMatchesProvider(
        CodeCli.QWEN_CODE,
        { baseUrl: 'https://express-ent-admin.cherryin.ai/v1', apiKey: 'sk-other' },
        openAIProvider,
        apiKeys
      )
    ).toBe(false)
  })
})
