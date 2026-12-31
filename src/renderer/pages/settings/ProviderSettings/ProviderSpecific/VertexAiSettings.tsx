import { ChevronDown, Eye, EyeOff, Info } from 'lucide-react'
import type { FC } from 'react'
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Input,
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
  Textarea,
  HelpTooltip
} from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { useProvider, useProviderAuthConfig, useProviderMutations } from '@renderer/hooks/useProvider'
import { useVaultSecretReveal } from '@renderer/hooks/useVaultSecretReveal'
import { toast } from '@renderer/services/toast'
import { DEFAULT_VERTEX_AI_LOCATIONS, parseVertexAIServiceAccountJson } from '@renderer/utils/vertexAi'
import { providerAuthConfig } from '@shared/utils/vault'

import { ProviderHelpLink, ProviderSettingsSubtitle } from '../primitives/ProviderSettingsPrimitives'

const logger = loggerService.withContext('VertexAiSettings')

interface Props {
  providerId: string
}

const selectPrivateKey = (raw: string) => JSON.parse(raw)?.credentials?.privateKey
const selectClientEmail = (raw: string) => JSON.parse(raw)?.credentials?.clientEmail
const VertexAiSettings: FC<Props> = ({ providerId }) => {
  const { t } = useTranslation()
  const { provider } = useProvider(providerId)
  const { data: authConfig } = useProviderAuthConfig(providerId)
  const { updateAuthConfig: saveAuthConfigToServer } = useProviderMutations(providerId)

  const gcpConfig = authConfig?.type === 'iam-gcp' ? authConfig : null

  const [localProjectId, setLocalProjectId] = useState(gcpConfig?.project ?? '')
  const [localLocation, setLocalLocation] = useState(gcpConfig?.location ?? '')
  const [localPrivateKey, setLocalPrivateKey] = useState('')
  const [localClientEmail, setLocalClientEmail] = useState('')
  const [serviceAccountJson, setServiceAccountJson] = useState('')
  const [serviceAccountJsonError, setServiceAccountJsonError] = useState(false)

  // 敏感内容显示/隐藏的状态
  const address = gcpConfig?.hasSecret ? providerAuthConfig(providerId) : undefined
  const email = useVaultSecretReveal(address, localClientEmail, selectClientEmail)
  const privateKey = useVaultSecretReveal(address, localPrivateKey, selectPrivateKey)
  const showClientEmail = email.visible,
    showPrivateKey = privateKey.visible
  const [showProjectId, setShowProjectId] = useState(false)

  // 地区下拉框展开状态
  const [dropdownOpen, setDropdownOpen] = useState(false)

  const isDraftDirtyRef = useRef(false)
  const activeSaveRequestsRef = useRef(0)
  const isJsonImportingRef = useRef(false)
  const locationInputRef = useRef<HTMLInputElement>(null)
  const locationListRef = useRef<HTMLDivElement>(null)

  const resetLocalAuthConfig = useCallback(() => {
    setLocalProjectId(gcpConfig?.project ?? '')
    setLocalLocation(gcpConfig?.location ?? '')
    setLocalPrivateKey('')
    setLocalClientEmail('')
    if (!serviceAccountJsonError) {
      setServiceAccountJson('')
      setServiceAccountJsonError(false)
    }
  }, [gcpConfig?.location, gcpConfig?.project, serviceAccountJsonError])

  function clearDraft() {
    setLocalPrivateKey('')
    setLocalClientEmail('')
    setServiceAccountJson('')
    setServiceAccountJsonError(false)
    isDraftDirtyRef.current = false
    privateKey.hide()
    email.hide()
  }
  useEffect(() => {
    isDraftDirtyRef.current = false
    setLocalPrivateKey('')
    setLocalClientEmail('')
    setServiceAccountJson('')
    setServiceAccountJsonError(false)
  }, [providerId])
  useEffect(() => {
    if (!isDraftDirtyRef.current && activeSaveRequestsRef.current === 0) {
      resetLocalAuthConfig()
    }
  }, [resetLocalAuthConfig])

  const markDraftDirty = () => {
    isDraftDirtyRef.current = true
  }

  const apiKeyWebsite = provider?.websites?.apiKey

  async function editedCredentials() {
    if (!localPrivateKey && !localClientEmail) return undefined
    return {
      ...(localPrivateKey ? { privateKey: localPrivateKey } : {}),
      ...(localClientEmail ? { clientEmail: localClientEmail } : {})
    }
  }
  const saveAuthConfig = async () => {
    activeSaveRequestsRef.current++
    try {
      await saveAuthConfigToServer({
        type: 'iam-gcp' as const,
        project: localProjectId,
        location: localLocation,
        credentials: await editedCredentials()
      })
      if (activeSaveRequestsRef.current === 1) clearDraft()
    } catch (error) {
      logger.error('Failed to save Vertex AI auth config', { providerId, error })
      toast.error(t('settings.provider.save_failed'))
      if (activeSaveRequestsRef.current === 1) {
        isDraftDirtyRef.current = false
        resetLocalAuthConfig()
      }
    } finally {
      activeSaveRequestsRef.current--
    }
  }

  const handleServiceAccountJsonChange = async (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value
    setServiceAccountJson(value)
    if (serviceAccountJsonError) {
      setServiceAccountJsonError(false)
    }

    const trimmed = value.trim()
    if (!trimmed) {
      return
    }

    const parsed = parseVertexAIServiceAccountJson(trimmed)
    if (parsed) {
      setLocalPrivateKey(parsed.privateKey)
      setLocalClientEmail(parsed.clientEmail)
      if (parsed.projectId) {
        setLocalProjectId(parsed.projectId)
      }

      isJsonImportingRef.current = true
      activeSaveRequestsRef.current++
      try {
        await saveAuthConfigToServer({
          type: 'iam-gcp' as const,
          project: parsed.projectId ?? localProjectId,
          location: localLocation,
          credentials: {
            privateKey: parsed.privateKey,
            clientEmail: parsed.clientEmail
          }
        })
        // Defer clearing to avoid being overwritten by Textarea.Input's
        // internal useControllableState handleChange firing after us.
        setTimeout(() => {
          setServiceAccountJson('')
        }, 0)
        clearDraft()
        toast.success(t('settings.provider.vertex_ai.service_account.json_parse_success'))
      } catch (error) {
        logger.error('Failed to save Vertex AI auth config from JSON import', { providerId, error })
        toast.error(t('settings.provider.save_failed'))
        // Preserve user-pasted JSON so they can correct and retry;
        // do not call resetLocalAuthConfig — it would clear the textarea.
        setServiceAccountJsonError(true)
      } finally {
        activeSaveRequestsRef.current--
        isJsonImportingRef.current = false
      }
    }
  }

  const handleServiceAccountJsonBlur = async () => {
    // Skip if onChange already triggered a JSON import (avoids double save + double toast)
    if (isJsonImportingRef.current) return

    const value = serviceAccountJson.trim()

    if (!value) {
      return
    }

    const parsed = parseVertexAIServiceAccountJson(value)
    if (!parsed) {
      toast.error(t('settings.provider.vertex_ai.service_account.json_parse_error'))
      setServiceAccountJsonError(true)
      return
    }

    setLocalPrivateKey(parsed.privateKey)
    setLocalClientEmail(parsed.clientEmail)
    if (parsed.projectId) {
      setLocalProjectId(parsed.projectId)
    }

    activeSaveRequestsRef.current++
    try {
      await saveAuthConfigToServer({
        type: 'iam-gcp' as const,
        project: parsed.projectId ?? localProjectId,
        location: localLocation,
        credentials: {
          privateKey: parsed.privateKey,
          clientEmail: parsed.clientEmail
        }
      })
      clearDraft()
      toast.success(t('settings.provider.vertex_ai.service_account.json_parse_success'))
    } catch (error) {
      logger.error('Failed to save Vertex AI auth config from JSON import', { providerId, error })
      toast.error(t('settings.provider.save_failed'))
      // Preserve user-pasted JSON so they can correct and retry;
      // do not call resetLocalAuthConfig — it would clear the textarea.
      setServiceAccountJsonError(true)
    } finally {
      activeSaveRequestsRef.current--
    }
  }

  const handleLocationSelect = (value: string) => {
    setLocalLocation(value)
    setDropdownOpen(false)
    void saveAuthConfigWithLocation(value)
  }

  const saveAuthConfigWithLocation = async (locationValue: string) => {
    const trimmedLocation = locationValue.trim()
    const previousLocation = localLocation
    activeSaveRequestsRef.current++
    try {
      await saveAuthConfigToServer({
        type: 'iam-gcp' as const,
        project: localProjectId,
        location: trimmedLocation,
        credentials: await editedCredentials()
      })
      if (activeSaveRequestsRef.current === 1) clearDraft()
    } catch (error) {
      logger.error('Failed to save Vertex AI auth config with location', { providerId, error })
      toast.error(t('settings.provider.save_failed'))
      // Only roll back location — do not clear credentials the user already confirmed.
      setLocalLocation(previousLocation)
      if (activeSaveRequestsRef.current === 1) {
        isDraftDirtyRef.current = false
      }
    } finally {
      activeSaveRequestsRef.current--
    }
  }

  return (
    <div className="flex flex-col">
      {address && (
        <Button
          variant="outline"
          onMouseDown={(e) => e.preventDefault()}
          onClick={async () => {
            try {
              await saveAuthConfigToServer({ type: 'iam-gcp', project: localProjectId, location: localLocation }, true)
              clearDraft()
            } catch {
              toast.error(t('settings.provider.save_failed'))
            }
          }}>
          {t('settings.vault.clear')}
        </Button>
      )}
      <ProviderSettingsSubtitle className="mt-1.5">
        {t('settings.provider.vertex_ai.service_account.title')}
      </ProviderSettingsSubtitle>
      <div
        className="mt-1.5 flex gap-2 rounded-md border border-primary/20 bg-primary/5 px-3 py-2.5 text-sm text-foreground"
        role="status">
        <Info className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden />
        <span>{t('settings.provider.vertex_ai.service_account.description')}</span>
      </div>
      <div className="mt-1.5 flex items-baseline gap-1.5">
        <ProviderSettingsSubtitle className="mt-0 flex items-center gap-1.5">
          {t('settings.provider.vertex_ai.service_account.json_input')}
          <HelpTooltip
            content={
              serviceAccountJsonError
                ? t('settings.provider.vertex_ai.service_account.json_parse_error')
                : t('settings.provider.vertex_ai.service_account.json_input_help')
            }
          />
        </ProviderSettingsSubtitle>
        {apiKeyWebsite && (
          <ProviderHelpLink target="_blank" href={apiKeyWebsite} className="mx-0">
            {t('settings.provider.get_api_key')}
          </ProviderHelpLink>
        )}
      </div>
      <Textarea.Input
        className="mt-1.5 min-h-10 w-full px-3 py-1.5 text-sm"
        value={serviceAccountJson}
        placeholder={
          gcpConfig?.hasSecret
            ? t('settings.vault.secretSet')
            : t('settings.provider.vertex_ai.service_account.json_input_placeholder')
        }
        onChange={handleServiceAccountJsonChange}
        onBlur={handleServiceAccountJsonBlur}
        spellCheck={false}
        rows={1}
      />
      <ProviderSettingsSubtitle className="mt-1.5 flex items-center gap-1.5">
        {t('settings.provider.vertex_ai.service_account.client_email')}
        <HelpTooltip content={t('settings.provider.vertex_ai.service_account.client_email_help')} />
      </ProviderSettingsSubtitle>
      <div className="relative mt-1.5 w-full">
        <Input
          className="w-full pr-10"
          type={showClientEmail ? 'text' : 'password'}
          readOnly={email.plaintext !== undefined}
          value={email.plaintext ?? localClientEmail}
          placeholder={
            gcpConfig?.hasSecret
              ? t('settings.vault.secretSet')
              : t('settings.provider.vertex_ai.service_account.client_email_placeholder')
          }
          onChange={(e) => {
            markDraftDirty()
            setLocalClientEmail(e.target.value)
          }}
          onBlur={() => {
            if (isDraftDirtyRef.current) void saveAuthConfig()
          }}
        />
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={email.toggle}
          className="absolute top-1/2 right-3 -translate-y-1/2 text-muted-foreground hover:text-foreground"
          aria-label={t('settings.provider.vertex_ai.service_account.toggle_client_email_visibility')}>
          {showClientEmail ? <Eye className="size-4" /> : <EyeOff className="size-4" />}
        </button>
      </div>
      <ProviderSettingsSubtitle className="mt-1.5 flex items-center gap-1.5">
        {t('settings.provider.vertex_ai.service_account.private_key')}
        <HelpTooltip content={t('settings.provider.vertex_ai.service_account.private_key_help')} />
      </ProviderSettingsSubtitle>
      <div className="relative mt-1.5 w-full">
        <Textarea.Input
          className="min-h-10 w-full resize-none overflow-y-auto px-3 py-1.5 pr-10 text-sm"
          style={
            {
              WebkitTextSecurity: showPrivateKey ? 'none' : 'disc',
              maxHeight: localPrivateKey ? '52px' : '32px'
            } as React.CSSProperties
          }
          readOnly={privateKey.plaintext !== undefined}
          value={privateKey.plaintext ?? localPrivateKey}
          placeholder={
            gcpConfig?.hasSecret
              ? t('settings.vault.secretSet')
              : t('settings.provider.vertex_ai.service_account.private_key_placeholder')
          }
          onChange={(e) => {
            markDraftDirty()
            setLocalPrivateKey(e.target.value)
          }}
          onBlur={() => {
            if (isDraftDirtyRef.current) void saveAuthConfig()
          }}
          spellCheck={false}
          rows={localPrivateKey ? 2 : 1}
        />
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={privateKey.toggle}
          className="absolute top-1/2 right-3 -translate-y-1/2 text-muted-foreground hover:text-foreground"
          aria-label={t('settings.provider.vertex_ai.service_account.toggle_private_key_visibility')}>
          {showPrivateKey ? <Eye className="size-4" /> : <EyeOff className="size-4" />}
        </button>
      </div>
      <>
        <ProviderSettingsSubtitle className="mt-1.5 flex items-center gap-1.5">
          {t('settings.provider.vertex_ai.project_id')}
          <HelpTooltip content={t('settings.provider.vertex_ai.project_id_help')} />
        </ProviderSettingsSubtitle>
        <div className="relative mt-1.5 w-full">
          <Input
            className="w-full pr-10"
            type={showProjectId ? 'text' : 'password'}
            value={localProjectId}
            placeholder={t('settings.provider.vertex_ai.project_id_placeholder')}
            onChange={(e) => {
              markDraftDirty()
              setLocalProjectId(e.target.value)
            }}
            onBlur={() => {
              if (isDraftDirtyRef.current) void saveAuthConfig()
            }}
          />
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setShowProjectId(!showProjectId)}
            className="absolute top-1/2 right-3 -translate-y-1/2 text-muted-foreground hover:text-foreground"
            aria-label={t('settings.provider.vertex_ai.service_account.toggle_project_id_visibility')}>
            {showProjectId ? <Eye className="size-4" /> : <EyeOff className="size-4" />}
          </button>
        </div>
        <ProviderSettingsSubtitle className="mt-1.5 flex items-center gap-1.5">
          {t('settings.provider.vertex_ai.location')}
          <HelpTooltip content={t('settings.provider.vertex_ai.location_help')} />
        </ProviderSettingsSubtitle>
        <Popover open={dropdownOpen} onOpenChange={setDropdownOpen}>
          <PopoverAnchor asChild>
            <div className="relative mt-1.5 w-full">
              <Input
                ref={locationInputRef}
                className="w-full pr-10"
                aria-invalid={!localLocation.trim()}
                value={localLocation}
                placeholder={t('settings.provider.vertex_ai.location_placeholder')}
                onChange={(e) => {
                  markDraftDirty()
                  setLocalLocation(e.target.value)
                }}
                onClick={() => setDropdownOpen(true)}
                onFocus={() => setDropdownOpen(true)}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return
                  event.preventDefault()
                  setDropdownOpen(false)
                  event.currentTarget.blur()
                }}
                onBlur={(event) => {
                  if (!locationListRef.current?.contains(event.relatedTarget)) {
                    void saveAuthConfig()
                  }
                }}
              />
              <PopoverTrigger asChild>
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  className="absolute top-1/2 right-3 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  aria-label={t('settings.provider.vertex_ai.select_location')}
                  aria-haspopup="listbox">
                  <ChevronDown className="size-4" />
                </button>
              </PopoverTrigger>
            </div>
          </PopoverAnchor>
          <PopoverContent
            className="max-h-60 w-[var(--radix-popover-trigger-width)] overflow-y-auto p-1"
            align="start"
            onOpenAutoFocus={(event) => {
              if (locationInputRef.current?.matches(':focus')) event.preventDefault()
            }}>
            <div ref={locationListRef} role="listbox" aria-label={t('settings.provider.vertex_ai.location')}>
              {DEFAULT_VERTEX_AI_LOCATIONS.map((loc) => {
                const isSelected = localLocation === loc.value
                return (
                  <button
                    key={loc.value}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    onClick={() => handleLocationSelect(loc.value)}
                    className="w-full cursor-pointer rounded px-2 py-1.5 text-left text-sm hover:bg-accent hover:text-accent-foreground aria-selected:bg-accent aria-selected:text-accent-foreground">
                    {loc.label}
                  </button>
                )
              })}
            </div>
          </PopoverContent>
        </Popover>
      </>
    </div>
  )
}

export default VertexAiSettings
