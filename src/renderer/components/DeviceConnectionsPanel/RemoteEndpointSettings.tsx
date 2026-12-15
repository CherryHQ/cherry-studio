import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { advertisedEndpointSchema, directEndpointUrl, parseDirectEndpoint } from '@cherrystudio/remote-protocol'
import { Field, FieldError, InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@cherrystudio/ui'
import { toast } from '@renderer/services/toast'
import type { AdvertisedRemoteEndpoint } from '@shared/data/preference/preferenceTypes'

export function RemoteEndpointSettings({
  className,
  endpoint,
  onSave,
  onClose
}: {
  className?: string
  endpoint: AdvertisedRemoteEndpoint | null
  onClose: () => void
  onSave: (endpoint: AdvertisedRemoteEndpoint | null) => Promise<void>
}) {
  const { t } = useTranslation()
  const errorId = useId()
  const descriptionId = useId()
  const [value, setValue] = useState(endpoint ? (endpoint.inputUrl ?? directEndpointUrl(endpoint)) : '')
  const [isInvalid, setIsInvalid] = useState(false)
  const [isSaving, setIsSaving] = useState(false)
  const save = async (address: string) => {
    let next: AdvertisedRemoteEndpoint | null = null
    const inputUrl = address.trim()
    try {
      if (inputUrl) next = { ...advertisedEndpointSchema.parse(parseDirectEndpoint(inputUrl)), inputUrl }
    } catch {
      setIsInvalid(true)
      return
    }
    setIsInvalid(false)
    setIsSaving(true)
    try {
      await onSave(next)
      onClose()
    } catch {
      toast.error(t('common.save_failed'))
    } finally {
      setIsSaving(false)
    }
  }

  return (
    <form
      className={className}
      onSubmit={(event) => {
        event.preventDefault()
        void save(value)
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !isSaving) onClose()
      }}>
      <Field data-invalid={isInvalid} className="gap-1.5">
        <InputGroup className="h-8">
          <InputGroupInput
            aria-label={t('deviceConnections.pairing.address')}
            value={value}
            disabled={isSaving}
            aria-invalid={isInvalid}
            aria-describedby={isInvalid ? errorId : descriptionId}
            placeholder={t('deviceConnections.endpoint.placeholder')}
            onChange={(event) => {
              setValue(event.target.value)
              setIsInvalid(false)
            }}
          />
          <InputGroupAddon align="inline-end">
            <InputGroupButton type="submit" disabled={isSaving}>
              {t('common.save')}
            </InputGroupButton>
          </InputGroupAddon>
        </InputGroup>
        {isInvalid ? (
          <FieldError id={errorId}>{t('deviceConnections.endpoint.invalid')}</FieldError>
        ) : (
          <p id={descriptionId} className="text-xs text-muted-foreground">
            {t('deviceConnections.endpoint.description')}
          </p>
        )}
      </Field>
    </form>
  )
}
