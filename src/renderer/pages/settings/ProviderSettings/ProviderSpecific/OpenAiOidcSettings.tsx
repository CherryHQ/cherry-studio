import { type FC, useCallback, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Input } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { useProvider, useProviderAuthConfig } from '@renderer/hooks/useProvider'
import { toast } from '@renderer/services/toast'
import { OPENAI_OIDC_CALLBACK, OPENAI_OIDC_DEFAULT_SCOPE } from '@shared/data/presets/openaiOidc'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { ProviderHelpText, ProviderSettingsSubtitle } from '../primitives/ProviderSettingsPrimitives'
import LoginOauthPanel from './LoginOauthPanel'

const logger = loggerService.withContext('OpenAiOidcSettings')

interface Props {
  providerId: string
}

function readSaved(provider: Provider | undefined) {
  return {
    apiHost: provider?.endpointConfigs?.[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]?.baseUrl ?? '',
    issuer: provider?.settings.oidc?.issuer ?? '',
    clientId: provider?.settings.oidc?.clientId ?? '',
    scope: provider?.settings.oidc?.scope ?? ''
  }
}

type Draft = ReturnType<typeof readSaved>

const OpenAiOidcSettings: FC<Props> = ({ providerId }) => {
  const { t } = useTranslation()
  const fieldId = useId()
  const { provider, updateProvider } = useProvider(providerId)
  const { data: authConfig } = useProviderAuthConfig(providerId)
  const [edits, setEdits] = useState<Partial<Draft>>({})
  const [signingIn, setSigningIn] = useState(false)

  // Changing the issuer or host under a live or pending session would send its tokens to the new address.
  const signedIn = authConfig?.type === 'oauth'
  const locked = signedIn || signingIn
  const draft: Draft = { ...readSaved(provider), ...edits }

  const save = useCallback(async () => {
    if (!provider) return
    const next = { ...readSaved(provider), ...edits }
    await updateProvider({
      endpointConfigs: {
        ...provider.endpointConfigs,
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          ...provider.endpointConfigs?.[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS],
          baseUrl: next.apiHost.trim()
        }
      },
      providerSettings: {
        oidc: { issuer: next.issuer.trim(), clientId: next.clientId.trim(), scope: next.scope.trim() }
      }
    })
    // The saved values take over, except where the user typed again during the save.
    setEdits((current) => {
      const unsaved = { ...current }
      for (const key of Object.keys(edits) as (keyof Draft)[]) {
        if (unsaved[key] === edits[key]) delete unsaved[key]
      }
      return unsaved
    })
  }, [edits, provider, updateProvider])

  const handleBlur = async () => {
    if (Object.keys(edits).length === 0) return
    try {
      await save()
    } catch (error) {
      logger.error('Failed to save OIDC settings', { providerId, error })
      toast.error(t('settings.provider.save_failed'))
    }
  }

  const fields: { key: keyof Draft; label: string; placeholder: string }[] = [
    { key: 'apiHost', label: t('settings.provider.api_host'), placeholder: 'https://gateway.example.com/v1' },
    {
      key: 'issuer',
      label: t('settings.provider.oidc.issuer'),
      placeholder: 'https://auth.example.com/realms/example'
    },
    { key: 'clientId', label: t('settings.provider.oidc.client_id'), placeholder: 'cherry-studio' },
    { key: 'scope', label: t('settings.provider.oidc.scope'), placeholder: OPENAI_OIDC_DEFAULT_SCOPE }
  ]

  return (
    <div className="flex flex-col gap-3">
      {fields.map(({ key, label, placeholder }) => (
        <div key={key}>
          <ProviderSettingsSubtitle className="mt-0 mb-1.5">
            <label htmlFor={`${fieldId}-${key}`}>{label}</label>
          </ProviderSettingsSubtitle>
          <Input
            id={`${fieldId}-${key}`}
            value={draft[key]}
            placeholder={placeholder}
            disabled={locked}
            spellCheck={false}
            onChange={(event) => setEdits((current) => ({ ...current, [key]: event.target.value }))}
            onBlur={() => void handleBlur()}
          />
        </div>
      ))}
      <ProviderHelpText>
        {signedIn
          ? t('settings.provider.oidc.locked')
          : t('settings.provider.oidc.redirect_uri', { redirectUri: OPENAI_OIDC_CALLBACK.redirectUri })}
      </ProviderHelpText>
      <LoginOauthPanel
        providerId={providerId}
        i18nNs="oidc"
        showAccountId
        signInDisabled={!draft.apiHost.trim() || !draft.issuer.trim() || !draft.clientId.trim()}
        // Always saved, so sign-in uses the connection shown here even if another window changed it.
        onBeforeSignIn={save}
        onSigningInChange={setSigningIn}
      />
    </div>
  )
}

export default OpenAiOidcSettings
