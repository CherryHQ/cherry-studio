import { ChevronDown, Eye, EyeOff, Info } from 'lucide-react'
import type { FC, KeyboardEvent } from 'react'
import React, { useCallback, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Input, Popover, PopoverAnchor, PopoverContent, PopoverTrigger, Textarea, HelpTooltip } from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { useProvider, useProviderAuthConfig, useProviderMutations } from '@renderer/hooks/useProvider'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import { DEFAULT_VERTEX_AI_LOCATIONS, parseVertexAIServiceAccountJson } from '@renderer/utils/vertexAi'

import { ProviderHelpLink, ProviderSettingsSubtitle } from '../primitives/ProviderSettingsPrimitives'

const logger = loggerService.withContext('VertexAiSettings')

interface Props {
  providerId: string
}

const VertexAiSettings: FC<Props> = ({ providerId }) => {
  const { t } = useTranslation()
  const { provider } = useProvider(providerId)
  const { data: authConfig } = useProviderAuthConfig(providerId)
  const { updateAuthConfig: saveAuthConfigToServer } = useProviderMutations(providerId)

  const gcpConfig = authConfig?.type === 'iam-gcp' ? authConfig : null
  const credentials = gcpConfig?.credentials as Record<string, string> | undefined

  const [localProjectId, setLocalProjectId] = useState(gcpConfig?.project ?? '')
  const [localLocation, setLocalLocation] = useState(gcpConfig?.location ?? '')
  const [localPrivateKey, setLocalPrivateKey] = useState(credentials?.privateKey ?? '')
  const [localClientEmail, setLocalClientEmail] = useState(credentials?.clientEmail ?? '')
  const [serviceAccountJson, setServiceAccountJson] = useState('')
  const [serviceAccountJsonError, setServiceAccountJsonError] = useState(false)

  // 敏感内容显示/隐藏的状态
  const [showClientEmail, setShowClientEmail] = useState(false)
  const [showPrivateKey, setShowPrivateKey] = useState(false)
  const [showProjectId, setShowProjectId] = useState(false)

  // 地区下拉框展开状态
  const [dropdownOpen, setDropdownOpen] = useState(false)
  const locationListboxId = useId()
  const locationAnchorRef = useRef<HTMLDivElement | null>(null)
  const [activeLocationIndex, setActiveLocationIndex] = useState(-1)
  const locationOptionRefs = useRef(new Map<number, HTMLButtonElement>())

  const isDraftDirtyRef = useRef(false)
  // Bumped on every edit, so a save that finishes after newer typing does not mark that typing as saved.
  const draftRevisionRef = useRef(0)
  // True while focus is handed back to the input after the list closes, so that focus does not reopen it.
  const isRestoringLocationFocusRef = useRef(false)
  const activeSaveRequestsRef = useRef(0)
  const isJsonImportingRef = useRef(false)
  const isSelectingLocationRef = useRef(false)

  const resetLocalAuthConfig = useCallback(() => {
    setLocalProjectId(gcpConfig?.project ?? '')
    setLocalLocation(gcpConfig?.location ?? '')
    setLocalPrivateKey(credentials?.privateKey ?? '')
    setLocalClientEmail(credentials?.clientEmail ?? '')
    if (!serviceAccountJsonError) {
      setServiceAccountJson('')
      setServiceAccountJsonError(false)
    }
  }, [
    credentials?.clientEmail,
    credentials?.privateKey,
    gcpConfig?.location,
    gcpConfig?.project,
    serviceAccountJsonError
  ])

  useEffect(() => {
    if (!isDraftDirtyRef.current && activeSaveRequestsRef.current === 0) {
      resetLocalAuthConfig()
    }
  }, [resetLocalAuthConfig])

  const markDraftDirty = () => {
    isDraftDirtyRef.current = true
    draftRevisionRef.current++
  }

  const apiKeyWebsite = provider?.websites?.apiKey

  const saveAuthConfig = async () => {
    const savedRevision = draftRevisionRef.current
    activeSaveRequestsRef.current++
    try {
      await saveAuthConfigToServer({
        type: 'iam-gcp' as const,
        project: localProjectId,
        location: localLocation,
        credentials: {
          privateKey: localPrivateKey,
          clientEmail: localClientEmail
        }
      })
      if (activeSaveRequestsRef.current === 1 && draftRevisionRef.current === savedRevision) {
        isDraftDirtyRef.current = false
      }
    } catch (error) {
      logger.error('Failed to save Vertex AI auth config', { providerId, error })
      toast.error(t('settings.provider.save_failed'))
      if (activeSaveRequestsRef.current === 1 && draftRevisionRef.current === savedRevision) {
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
        setServiceAccountJsonError(false)
        // Intentionally do NOT clear isDraftDirtyRef here: the useEffect reset
        // will run on the next server refetch and re-sync local state from
        // gcpConfig (which already contains the values we just saved). Clearing
        // here would clobber a concurrent user edit in another field.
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
      setServiceAccountJson('')
      setServiceAccountJsonError(false)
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

  // The location field is an editable combobox: DOM focus stays in the input, and the suggestion list is
  // driven with aria-activedescendant. No option is active until the user presses an arrow key, so Enter
  // and typing never pick a suggestion by accident while a custom location is being entered.
  useEffect(() => {
    if (!dropdownOpen) setActiveLocationIndex(-1)
  }, [dropdownOpen])

  useEffect(() => {
    if (activeLocationIndex < 0) return
    locationOptionRefs.current.get(activeLocationIndex)?.scrollIntoView?.({ block: 'nearest' })
  }, [activeLocationIndex])

  const locationOptionId = (index: number) => `${locationListboxId}-option-${index}`

  const handleLocationInputKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const count = DEFAULT_VERTEX_AI_LOCATIONS.length
    if (event.nativeEvent.isComposing || count === 0) return
    if (!dropdownOpen) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        setDropdownOpen(true)
      }
      return
    }
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault()
        setActiveLocationIndex(activeLocationIndex < 0 ? 0 : (activeLocationIndex + 1) % count)
        return
      case 'ArrowUp':
        event.preventDefault()
        setActiveLocationIndex(activeLocationIndex < 0 ? count - 1 : (activeLocationIndex - 1 + count) % count)
        return
      case 'Enter':
        // Only an option the user arrowed to is chosen; otherwise Enter keeps its normal input meaning.
        if (activeLocationIndex >= 0 && DEFAULT_VERTEX_AI_LOCATIONS[activeLocationIndex]) {
          event.preventDefault()
          handleLocationSelect(DEFAULT_VERTEX_AI_LOCATIONS[activeLocationIndex].value)
        }
        return
      case 'Escape':
        event.preventDefault()
        event.stopPropagation()
        setDropdownOpen(false)
        return
      default:
        break
    }
  }

  const handleLocationSelect = (value: string) => {
    setLocalLocation(value)
    setDropdownOpen(false)
    void saveAuthConfigWithLocation(value)
    isSelectingLocationRef.current = false
  }

  const saveAuthConfigWithLocation = async (locationValue: string) => {
    const trimmedLocation = locationValue.trim()
    const previousLocation = localLocation
    const savedRevision = draftRevisionRef.current
    activeSaveRequestsRef.current++
    try {
      await saveAuthConfigToServer({
        type: 'iam-gcp' as const,
        project: localProjectId,
        location: trimmedLocation,
        credentials: {
          privateKey: localPrivateKey,
          clientEmail: localClientEmail
        }
      })
      if (activeSaveRequestsRef.current === 1 && draftRevisionRef.current === savedRevision) {
        isDraftDirtyRef.current = false
      }
    } catch (error) {
      logger.error('Failed to save Vertex AI auth config with location', { providerId, error })
      toast.error(t('settings.provider.save_failed'))
      // Only roll back location — do not clear credentials the user already confirmed.
      setLocalLocation(previousLocation)
      if (activeSaveRequestsRef.current === 1 && draftRevisionRef.current === savedRevision) {
        isDraftDirtyRef.current = false
      }
    } finally {
      activeSaveRequestsRef.current--
    }
  }

  return (
    <div className="flex flex-col">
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
        placeholder={t('settings.provider.vertex_ai.service_account.json_input_placeholder')}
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
          value={localClientEmail}
          placeholder={t('settings.provider.vertex_ai.service_account.client_email_placeholder')}
          onChange={(e) => {
            markDraftDirty()
            setLocalClientEmail(e.target.value)
          }}
          onBlur={saveAuthConfig}
        />
        <button
          type="button"
          onClick={() => setShowClientEmail(!showClientEmail)}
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
          value={localPrivateKey}
          placeholder={t('settings.provider.vertex_ai.service_account.private_key_placeholder')}
          onChange={(e) => {
            markDraftDirty()
            setLocalPrivateKey(e.target.value)
          }}
          onBlur={saveAuthConfig}
          spellCheck={false}
          rows={localPrivateKey ? 2 : 1}
        />
        <button
          type="button"
          onClick={() => setShowPrivateKey(!showPrivateKey)}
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
            onBlur={saveAuthConfig}
          />
          <button
            type="button"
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
            <div ref={locationAnchorRef} className="relative mt-1.5 w-full">
              <Input
                role="combobox"
                aria-autocomplete="list"
                aria-haspopup="listbox"
                aria-expanded={dropdownOpen}
                aria-controls={locationListboxId}
                aria-activedescendant={
                  dropdownOpen && activeLocationIndex >= 0 ? locationOptionId(activeLocationIndex) : undefined
                }
                onKeyDown={handleLocationInputKeyDown}
                className="w-full pr-10"
                aria-invalid={!localLocation.trim()}
                value={localLocation}
                placeholder={t('settings.provider.vertex_ai.location_placeholder')}
                onChange={(e) => {
                  markDraftDirty()
                  setLocalLocation(e.target.value)
                  // Typing replaces the highlighted preset as the entry's meaning, so Enter must not
                  // still pick it up and overwrite the custom text.
                  setActiveLocationIndex(-1)
                }}
                onClick={() => setDropdownOpen(true)}
                onFocus={() => {
                  if (!isRestoringLocationFocusRef.current) setDropdownOpen(true)
                }}
                onBlur={() => {
                  if (!isSelectingLocationRef.current) {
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
                  tabIndex={-1}
                  aria-haspopup="listbox"
                  aria-expanded={dropdownOpen}
                  aria-controls={locationListboxId}>
                  <ChevronDown className="size-4" />
                </button>
              </PopoverTrigger>
            </div>
          </PopoverAnchor>
          <PopoverContent
            className="max-h-60 w-[var(--radix-popover-trigger-width)] overflow-y-auto p-1"
            align="start"
            // Focus stays in the input so a custom location can be typed. Interacting with the input itself
            // (click or focus) is not an outside interaction, or it would close and reopen the list.
            onOpenAutoFocus={(event) => event.preventDefault()}
            onCloseAutoFocus={(event) => {
              // Return focus to the input, not the chevron trigger, unless the user already moved on.
              event.preventDefault()
              const active = document.activeElement
              if (!active || active === document.body || locationAnchorRef.current?.contains(active)) {
                isRestoringLocationFocusRef.current = true
                try {
                  locationAnchorRef.current?.querySelector('input')?.focus()
                } finally {
                  isRestoringLocationFocusRef.current = false
                }
              }
            }}
            onPointerDownOutside={(event) => {
              if (locationAnchorRef.current?.contains(event.target as Node)) event.preventDefault()
            }}
            onFocusOutside={(event) => {
              if (locationAnchorRef.current?.contains(event.target as Node)) event.preventDefault()
            }}>
            <div role="listbox" id={locationListboxId} aria-label={t('settings.provider.vertex_ai.location')}>
              {DEFAULT_VERTEX_AI_LOCATIONS.map((loc, index) => {
                const isSelected = localLocation === loc.value
                return (
                  <button
                    key={loc.value}
                    id={locationOptionId(index)}
                    ref={(el) => {
                      if (el) {
                        locationOptionRefs.current.set(index, el)
                      } else {
                        locationOptionRefs.current.delete(index)
                      }
                    }}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    tabIndex={-1}
                    onMouseDown={(event) => {
                      // Keep focus in the input while an option is pressed.
                      event.preventDefault()
                      isSelectingLocationRef.current = true
                    }}
                    onClick={() => handleLocationSelect(loc.value)}
                    className={cn(
                      'w-full cursor-pointer rounded px-2 py-1.5 text-left text-sm hover:bg-accent hover:text-accent-foreground aria-selected:bg-accent aria-selected:text-accent-foreground',
                      // The aria-activedescendant row must be visible too; it is
                      // distinct from the selected (aria-selected) row.
                      index === activeLocationIndex && 'bg-primary/10 text-primary'
                    )}>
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
