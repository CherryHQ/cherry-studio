import { Info } from 'lucide-react'
import type { FC } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ControlRow, Input, Label, RadioGroup, RadioGroupItem, RowFlex, HelpTooltip } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { VaultSecretButtons } from '@renderer/components/vault/VaultSecretInput'
import { useProvider, useProviderApiKeys, useProviderAuthConfig } from '@renderer/hooks/useProvider'
import { useVaultSecretReveal } from '@renderer/hooks/useVaultSecretReveal'
import { toast } from '@renderer/services/toast'
import { providerApiKey, providerAuthConfig } from '@shared/utils/vault'

import { useAuthenticationApiKey } from '../hooks/providerSetting/useAuthenticationApiKey'
import {
  ProviderHelpLink,
  ProviderHelpTextRow,
  ProviderSettingsSubtitle
} from '../primitives/ProviderSettingsPrimitives'

const logger = loggerService.withContext('AwsBedrockSettings')

interface Props {
  providerId: string
}

const selectAccessKeyId = (raw: string) => JSON.parse(raw)?.accessKeyId
const selectSecretAccessKey = (raw: string) => JSON.parse(raw)?.secretAccessKey
const AwsBedrockSettings: FC<Props> = ({ providerId }) => {
  const { t } = useTranslation()
  const { provider, updateAuthConfig, deleteApiKey } = useProvider(providerId)
  const { data: authConfig } = useProviderAuthConfig(providerId)
  const { inputApiKey, setInputApiKey, commitInputApiKeyNow, serverApiKey } = useAuthenticationApiKey()
  const primary = useProviderApiKeys(providerId).data?.keys.find((item) => item.isEnabled)

  const isIamMode = provider?.authType === 'iam-aws'
  const iamConfig = authConfig?.type === 'iam-aws' ? authConfig : null
  const apiKeyAwsConfig = authConfig?.type === 'api-key-aws' ? authConfig : null
  // Region lives on both variants — read whichever one is active.
  const currentRegion = iamConfig?.region ?? apiKeyAwsConfig?.region ?? ''

  const apiKeyWebsite = provider?.websites?.apiKey

  const [localAccessKeyId, setLocalAccessKeyId] = useState('')
  const [localSecretAccessKey, setLocalSecretAccessKey] = useState('')
  const address = iamConfig?.hasSecret ? providerAuthConfig(providerId) : undefined
  const access = useVaultSecretReveal(address, localAccessKeyId, selectAccessKeyId)
  const secret = useVaultSecretReveal(address, localSecretAccessKey, selectSecretAccessKey)
  const apiAddress = primary && !isIamMode ? providerApiKey(providerId, primary.id) : undefined
  const api = useVaultSecretReveal(apiAddress, inputApiKey)
  const [localRegion, setLocalRegion] = useState(currentRegion)
  const isIamDraftDirtyRef = useRef(false)

  const resetLocalIamConfig = useCallback(() => {
    setLocalAccessKeyId('')
    setLocalSecretAccessKey('')
    setLocalRegion(currentRegion)
  }, [currentRegion])

  const clearIamDraft = () => {
    setLocalAccessKeyId('')
    setLocalSecretAccessKey('')
    isIamDraftDirtyRef.current = false
    access.hide()
    secret.hide()
  }
  useEffect(() => {
    isIamDraftDirtyRef.current = false
    setLocalAccessKeyId('')
    setLocalSecretAccessKey('')
  }, [providerId])
  useEffect(() => {
    if (!isIamDraftDirtyRef.current) {
      resetLocalIamConfig()
    }
  }, [resetLocalIamConfig])

  const markIamDraftDirty = () => {
    isIamDraftDirtyRef.current = true
  }

  // Both AWS variants need a region to reach a working Bedrock endpoint.
  // Reject persisting an empty one (no silent 'us-east-1' default, no empty
  // string) so the user explicitly supplies it before it is written.
  const ensureRegionProvided = () => {
    if (localRegion.trim().length > 0) {
      return true
    }
    toast.warning(t('settings.provider.aws-bedrock.region_required'))
    return false
  }

  const handleAuthTypeChange = async (value: string) => {
    if (!ensureRegionProvided()) {
      return
    }
    try {
      const region = localRegion.trim()
      if (value === 'iam') {
        await updateAuthConfig({ type: 'iam-aws', region })
      } else {
        await updateAuthConfig({ type: 'api-key-aws', region })
      }
      clearIamDraft()
    } catch (error) {
      logger.error('Failed to update AWS Bedrock auth type', { providerId, error })
      toast.error(t('settings.provider.save_failed'))
    }
  }

  const saveIamConfig = async (clear = false) => {
    if (!ensureRegionProvided()) {
      return
    }
    try {
      const auth = { type: 'iam-aws' as const, region: localRegion.trim() }
      if (clear) await updateAuthConfig(auth, true)
      else await updateAuthConfig({ ...auth, accessKeyId: localAccessKeyId, secretAccessKey: localSecretAccessKey })
      clearIamDraft()
    } catch (error) {
      logger.error('Failed to save AWS Bedrock IAM config', { providerId, error })
      toast.error(t('settings.provider.save_failed'))
      isIamDraftDirtyRef.current = false
      resetLocalIamConfig()
    }
  }

  const saveApiKeyAwsRegion = async () => {
    try {
      await updateAuthConfig({ type: 'api-key-aws', region: localRegion.trim() })
      clearIamDraft()
    } catch (error) {
      logger.error('Failed to save AWS Bedrock api-key region', { providerId, error })
      toast.error(t('settings.provider.save_failed'))
      isIamDraftDirtyRef.current = false
      resetLocalIamConfig()
    }
  }

  const saveRegion = async () => {
    if (!ensureRegionProvided()) {
      return
    }
    if (isIamMode) {
      await saveIamConfig()
    } else {
      await saveApiKeyAwsRegion()
    }
  }

  const authMode = isIamMode ? 'iam' : 'apiKey'

  return (
    <>
      <ProviderSettingsSubtitle className="mt-1.5">{t('settings.provider.aws-bedrock.title')}</ProviderSettingsSubtitle>
      <div
        className="mt-1.5 flex gap-2 rounded-md border border-primary/20 bg-primary/5 px-3 py-2.5 text-sm text-foreground"
        role="status">
        <Info className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden />
        <span>{t('settings.provider.aws-bedrock.description')}</span>
      </div>
      <ProviderSettingsSubtitle className="mt-4 flex items-center gap-1.5">
        {t('settings.provider.aws-bedrock.auth_type')}
        <HelpTooltip content={t('settings.provider.aws-bedrock.auth_type_help')} />
      </ProviderSettingsSubtitle>
      <RadioGroup
        className="mt-1.5 flex flex-col gap-2"
        value={authMode}
        onValueChange={(v) => {
          void handleAuthTypeChange(v)
        }}>
        <ControlRow
          as="div"
          className="leading-snug"
          control={<RadioGroupItem value="iam" id="aws-bedrock-auth-iam" />}>
          <Label htmlFor="aws-bedrock-auth-iam" className="cursor-pointer font-normal">
            {t('settings.provider.aws-bedrock.auth_type_iam')}
          </Label>
        </ControlRow>
        <ControlRow
          as="div"
          className="leading-snug"
          control={<RadioGroupItem value="apiKey" id="aws-bedrock-auth-apikey" />}>
          <Label htmlFor="aws-bedrock-auth-apikey" className="cursor-pointer font-normal">
            {t('settings.provider.aws-bedrock.auth_type_api_key')}
          </Label>
        </ControlRow>
      </RadioGroup>
      {isIamMode && (
        <>
          <ProviderSettingsSubtitle className="mt-4 flex items-center gap-1.5">
            {t('settings.provider.aws-bedrock.access_key_id')}
            <HelpTooltip content={t('settings.provider.aws-bedrock.access_key_id_help')} />
            <VaultSecretButtons reveal={access} />
          </ProviderSettingsSubtitle>
          <Input
            className="mt-1.5 w-full"
            type={access.visible ? 'text' : 'password'}
            readOnly={access.plaintext !== undefined}
            value={access.plaintext ?? localAccessKeyId}
            placeholder={
              iamConfig?.hasSecret ? t('settings.vault.secretSet') : t('settings.provider.aws-bedrock.access_key_id')
            }
            onChange={(e) => {
              markIamDraftDirty()
              setLocalAccessKeyId(e.target.value)
            }}
            onBlur={() => {
              if (isIamDraftDirtyRef.current) void saveIamConfig()
            }}
          />
          <ProviderSettingsSubtitle className="mt-4 flex items-center gap-1.5">
            {t('settings.provider.aws-bedrock.secret_access_key')}
            <HelpTooltip content={t('settings.provider.aws-bedrock.secret_access_key_help')} />
            <VaultSecretButtons reveal={secret} />
            {iamConfig?.hasSecret && (
              <Button
                variant="outline"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void saveIamConfig(true)}>
                {t('settings.vault.clear')}
              </Button>
            )}
          </ProviderSettingsSubtitle>
          <Input
            className="mt-1.5 w-full"
            type={secret.visible ? 'text' : 'password'}
            readOnly={secret.plaintext !== undefined}
            value={secret.plaintext ?? localSecretAccessKey}
            placeholder={
              iamConfig?.hasSecret
                ? t('settings.vault.secretSet')
                : t('settings.provider.aws-bedrock.secret_access_key')
            }
            onChange={(e) => {
              markIamDraftDirty()
              setLocalSecretAccessKey(e.target.value)
            }}
            onBlur={() => {
              if (isIamDraftDirtyRef.current) void saveIamConfig()
            }}
            spellCheck={false}
          />
          {apiKeyWebsite && (
            <ProviderHelpTextRow className="justify-between">
              <RowFlex>
                <ProviderHelpLink target="_blank" href={apiKeyWebsite}>
                  {t('settings.provider.get_api_key')}
                </ProviderHelpLink>
              </RowFlex>
            </ProviderHelpTextRow>
          )}
        </>
      )}

      {!isIamMode && (
        <>
          <ProviderSettingsSubtitle className="mt-4 flex items-center gap-1.5">
            {t('settings.provider.aws-bedrock.api_key')}
            <HelpTooltip content={t('settings.provider.aws-bedrock.api_key_help')} />
          </ProviderSettingsSubtitle>
          <VaultSecretButtons reveal={api} address={inputApiKey ? undefined : apiAddress} />
          {primary && (
            <Button
              variant="outline"
              onMouseDown={(e) => e.preventDefault()}
              onClick={async () => {
                try {
                  setInputApiKey('')
                  await deleteApiKey(primary.id)
                  api.hide()
                } catch {
                  toast.error(t('settings.provider.save_failed'))
                }
              }}>
              {t('settings.vault.clear')}
            </Button>
          )}
          <Input
            className="mt-1.5 w-full"
            type={api.visible ? 'text' : 'password'}
            readOnly={api.plaintext !== undefined}
            value={api.plaintext ?? inputApiKey}
            placeholder={serverApiKey || t('settings.provider.aws-bedrock.api_key')}
            onChange={(e) => setInputApiKey(e.target.value)}
            onBlur={() => {
              if (api.plaintext === undefined) void commitInputApiKeyNow()
            }}
            spellCheck={false}
          />
        </>
      )}

      <ProviderSettingsSubtitle className="mt-4 flex items-center gap-1.5">
        {t('settings.provider.aws-bedrock.region')}{' '}
        <HelpTooltip content={t('settings.provider.aws-bedrock.region_help')} />
      </ProviderSettingsSubtitle>
      <Input
        className="mt-1.5 w-full"
        value={localRegion}
        placeholder="us-east-1"
        onChange={(e) => {
          markIamDraftDirty()
          setLocalRegion(e.target.value)
        }}
        onBlur={saveRegion}
      />
    </>
  )
}

export default AwsBedrockSettings
