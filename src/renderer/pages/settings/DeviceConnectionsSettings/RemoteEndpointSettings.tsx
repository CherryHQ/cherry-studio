import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { advertisedEndpointSchema, directEndpointUrl, parseDirectEndpoint } from '@cherrystudio/remote-protocol'
import { Field, FieldError, InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@cherrystudio/ui'
import { toast } from '@renderer/services/toast'
import type { AdvertisedRemoteEndpoint } from '@shared/data/preference/preferenceTypes'

export function RemoteEndpointSettings({
  endpoint,
  onSave,
  onClose
}: {
  endpoint: AdvertisedRemoteEndpoint | null
  onClose: () => void
  onSave: (endpoint: AdvertisedRemoteEndpoint | null) => Promise<void>
}) {
  const { t } = useTranslation()
  const [value, setValue] = useState(endpoint ? (endpoint.inputUrl ?? directEndpointUrl(endpoint)) : '')
  const [invalid, setInvalid] = useState(false)
  const [saving, setSaving] = useState(false)
  const save = async (address: string) => {
    let next: AdvertisedRemoteEndpoint | null = null
    const inputUrl = address.trim()
    try {
      if (inputUrl) next = { ...advertisedEndpointSchema.parse(parseDirectEndpoint(inputUrl)), inputUrl }
    } catch {
      setInvalid(true)
      return
    }
    setInvalid(false)
    setSaving(true)
    try {
      await onSave(next)
      onClose()
    } catch {
      toast.error(t('common.save_failed'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        void save(value)
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !saving) onClose()
      }}>
      <Field data-invalid={invalid} className="gap-1.5">
        <InputGroup>
          <InputGroupInput
            aria-label={t('deviceConnections.pairing.address')}
            value={value}
            disabled={saving}
            aria-invalid={invalid}
            aria-describedby={invalid ? 'remote-endpoint-error' : 'remote-endpoint-description'}
            placeholder={t('deviceConnections.endpoint.placeholder')}
            onChange={(event) => {
              setValue(event.target.value)
              setInvalid(false)
            }}
          />
          <InputGroupAddon align="inline-end">
            <InputGroupButton type="submit" disabled={saving}>
              {t('common.save')}
            </InputGroupButton>
          </InputGroupAddon>
        </InputGroup>
        {invalid ? (
          <FieldError id="remote-endpoint-error">{t('deviceConnections.endpoint.invalid')}</FieldError>
        ) : (
          <p id="remote-endpoint-description" className="text-xs text-muted-foreground">
            {t('deviceConnections.endpoint.description')}
          </p>
        )}
      </Field>
    </form>
  )
}
