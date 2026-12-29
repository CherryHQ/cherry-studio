import { lazy, type ReactNode } from 'react'

import { isClaudeCodeProviderId } from '@shared/data/presets/claudeCode'
import { isCodexProviderId } from '@shared/data/presets/codex'
import { isGrokCliProviderId } from '@shared/data/presets/grokCli'
import { isOpenAiOidcProviderId } from '@shared/data/presets/openaiOidc'
import type { Provider } from '@shared/data/types/provider'
import {
  hasApiKeys,
  isAwsBedrockProvider,
  isProviderSupportAuth,
  isVertexProvider,
  matchesPreset
} from '@shared/utils/provider'

import type { useProviderMeta } from '../hooks/providerSetting/useProviderMeta'

const AwsBedrockSettings = lazy(() => import('./AwsBedrockSettings'))
const CherryInOauth = lazy(() => import('./CherryInOauth'))
const ClaudeCodeSettings = lazy(() => import('./ClaudeCodeSettings'))
const DmxapiSettings = lazy(() => import('./DmxapiSettings'))
const GithubCopilotSettings = lazy(() => import('./GithubCopilotSettings'))
const GpuStackSettings = lazy(() => import('./GpuStackSettings'))
const LmStudioSettings = lazy(() => import('./LmStudioSettings'))
const LoginOauthPanel = lazy(() => import('./LoginOauthPanel'))
const OpenAiOidcSettings = lazy(() => import('./OpenAiOidcSettings'))
const OvmsSettings = lazy(() => import('./OvmsSettings'))
const ProviderOauth = lazy(() => import('./ProviderOauth'))
const VertexAiSettings = lazy(() => import('./VertexAiSettings'))
const DoubaoSetupGuide = lazy(() => import('./DoubaoSetupGuide'))

export type ProviderSpecificPlacement = 'beforeAuth' | 'afterAuth'

export type ProviderSpecificContext = {
  provider: Provider
  meta: ReturnType<typeof useProviderMeta>
}

export type ProviderSpecificRegistryEntry = {
  key: string
  when: (context: ProviderSpecificContext) => boolean
  render: (providerId: string) => ReactNode
}

export const PROVIDER_SPECIFIC_SETTINGS_REGISTRY: Record<ProviderSpecificPlacement, ProviderSpecificRegistryEntry[]> = {
  beforeAuth: [
    {
      key: 'oauth',
      when: ({ provider }) => isProviderSupportAuth(provider) || (provider.id === 'silicon' && hasApiKeys(provider)),
      render: (providerId) => <ProviderOauth providerId={providerId} />
    },
    {
      key: 'cherryin-oauth',
      when: ({ meta }) => meta.isCherryIN,
      render: (providerId) => <CherryInOauth providerId={providerId} />
    },
    {
      key: 'ovms-settings',
      when: ({ provider }) => matchesPreset(provider, 'ovms'),
      render: () => <OvmsSettings />
    },
    {
      key: 'dmxapi-settings',
      when: ({ meta }) => meta.isDmxapi,
      render: (providerId) => <DmxapiSettings providerId={providerId} />
    },
    {
      key: 'doubao-setup-guide',
      when: ({ provider }) => matchesPreset(provider, 'doubao'),
      render: (providerId) => <DoubaoSetupGuide providerId={providerId} />
    },
    {
      key: 'claude-code-settings',
      when: ({ provider }) => isClaudeCodeProviderId(provider.id),
      render: (providerId) => <ClaudeCodeSettings providerId={providerId} />
    },
    {
      key: 'codex-oauth',
      when: ({ provider }) => isCodexProviderId(provider.id),
      render: (providerId) => <LoginOauthPanel providerId={providerId} i18nNs="codex" showAccountId />
    },
    {
      key: 'grok-cli-oauth',
      when: ({ provider }) => isGrokCliProviderId(provider.id),
      render: (providerId) => <LoginOauthPanel providerId={providerId} i18nNs="grok_cli" />
    },
    {
      key: 'openai-oidc',
      when: ({ provider }) => isOpenAiOidcProviderId(provider.id),
      render: (providerId) => <OpenAiOidcSettings providerId={providerId} />
    }
  ],
  afterAuth: [
    {
      key: 'lmstudio-settings',
      when: ({ provider }) => matchesPreset(provider, 'lmstudio'),
      render: (providerId) => <LmStudioSettings providerId={providerId} />
    },
    {
      key: 'gpustack-settings',
      when: ({ provider }) => matchesPreset(provider, 'gpustack'),
      render: (providerId) => <GpuStackSettings providerId={providerId} />
    },
    {
      key: 'copilot-settings',
      when: ({ provider }) => matchesPreset(provider, 'copilot'),
      render: (providerId) => <GithubCopilotSettings providerId={providerId} />
    },
    {
      key: 'aws-bedrock-settings',
      when: ({ provider }) => isAwsBedrockProvider(provider),
      render: (providerId) => <AwsBedrockSettings providerId={providerId} />
    },
    {
      key: 'vertexai-settings',
      when: ({ provider }) => isVertexProvider(provider),
      render: (providerId) => <VertexAiSettings providerId={providerId} />
    }
  ]
}
