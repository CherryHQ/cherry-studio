import { Check, Edit3, Eye, EyeOff, Plus, Trash2, X } from 'lucide-react'
import { type Dispatch, type SetStateAction, useEffect, useLayoutEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { v4 as uuidv4 } from 'uuid'

import {
  Button,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  ScrollArea,
  Switch,
  Tooltip
} from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { VaultSecretButtons } from '@renderer/components/vault/VaultSecretInput'
import { useProviderApiKeys, useProviderMutations } from '@renderer/hooks/useProvider'
import { useVaultSecretReveal } from '@renderer/hooks/useVaultSecretReveal'
import { toast } from '@renderer/services/toast'
import type { MaskedApiKey as ApiKeyEntry } from '@renderer/utils/vaultCredentials'
import { providerApiKey } from '@shared/utils/vault'

import ProviderSettingsDrawer from '../primitives/ProviderSettingsDrawer'
import { apiKeyListClasses, fieldClasses } from '../primitives/ProviderSettingsPrimitives'

interface ProviderApiKeyListDrawerProps {
  providerId: string
  open: boolean
  onClose: () => void
}

interface DraftState {
  id: string
  key: string
  maskedKey?: string
  label: string
  isNew: boolean
}

const createEmptyDraft = (): DraftState => ({
  id: uuidv4(),
  key: '',
  label: '',
  isNew: true
})

const logger = loggerService.withContext('ProviderApiKeyListDrawer')

function normalizeApiKeyValue(value: string) {
  return value.trim()
}

function toDraft(entry: ApiKeyEntry): DraftState {
  return {
    id: entry.id,
    maskedKey: entry.maskedKey,
    key: '',
    label: entry.label ?? '',
    isNew: false
  }
}

interface ProviderApiKeyListDeps {
  addApiKey: ReturnType<typeof useProviderMutations>['addApiKey']
  deleteApiKey: ReturnType<typeof useProviderMutations>['deleteApiKey']
  draft: DraftState | null
  editingId: string | null
  providerId: string
  setDraft: Dispatch<SetStateAction<DraftState | null>>
  setEditingId: Dispatch<SetStateAction<string | null>>
  setSaving: Dispatch<SetStateAction<boolean>>
  t: ReturnType<typeof useTranslation>['t']
  updateApiKey: ReturnType<typeof useProviderMutations>['updateApiKey']
}

function createProviderApiKeyListActions(depsRef: { current: ProviderApiKeyListDeps }) {
  let saving = false

  const persist = async (mutation: () => Promise<void>) => {
    if (saving) {
      return false
    }

    const { providerId, setSaving, t } = depsRef.current
    saving = true
    setSaving(true)
    try {
      await mutation()
      return true
    } catch (error) {
      logger.error('Failed to persist provider API keys', { providerId, error })
      toast.error(t('settings.provider.api_key.save_failed'))
      return false
    } finally {
      saving = false
      setSaving(false)
    }
  }

  const validateDraft = (nextDraft: DraftState) => {
    const key = normalizeApiKeyValue(nextDraft.key)
    if (!key && nextDraft.isNew) {
      toast.warning(depsRef.current.t('settings.provider.api.key.error.empty'))
      return null
    }

    return key
  }

  const cancelEdit = () => {
    depsRef.current.setEditingId(null)
    depsRef.current.setDraft(null)
  }

  return {
    cancelEdit,
    removeKey: async (id: string) => {
      const { deleteApiKey, editingId } = depsRef.current
      if ((await persist(() => deleteApiKey(id))) && editingId === id) {
        cancelEdit()
      }
    },
    saveDraft: async () => {
      const { addApiKey, draft, updateApiKey } = depsRef.current
      if (!draft) {
        return
      }

      const key = validateDraft(draft)
      if (key === null) {
        return
      }

      const label = draft.label.trim()
      const saved = await persist(() =>
        draft.isNew ? addApiKey(key, label || undefined) : updateApiKey(draft.id, { ...(key ? { key } : {}), label })
      )
      if (saved) {
        cancelEdit()
      }
    },
    startAdd: () => {
      const nextDraft = createEmptyDraft()
      depsRef.current.setEditingId(nextDraft.id)
      depsRef.current.setDraft(nextDraft)
    },
    startEdit: (entry: ApiKeyEntry) => {
      const nextDraft = toDraft(entry)
      depsRef.current.setEditingId(nextDraft.id)
      depsRef.current.setDraft(nextDraft)
    },
    toggleEnabled: async (entry: ApiKeyEntry, isEnabled: boolean) => {
      const { updateApiKey } = depsRef.current
      await persist(() => updateApiKey(entry.id, { isEnabled }))
    }
  }
}

export default function ProviderApiKeyListDrawer({ providerId, open, onClose }: ProviderApiKeyListDrawerProps) {
  const { t } = useTranslation()
  const { data: apiKeysData } = useProviderApiKeys(providerId)
  const { addApiKey, updateApiKey, deleteApiKey } = useProviderMutations(providerId)
  const apiKeys = useMemo(() => apiKeysData?.keys ?? [], [apiKeysData?.keys])
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState<DraftState | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!open) {
      setEditingId(null)
      setDraft(null)
    }
  }, [open])

  const enabledCount = apiKeys.filter((item) => item.isEnabled).length

  const [depsRef] = useState<{ current: ProviderApiKeyListDeps }>(() => ({
    current: {
      addApiKey,
      deleteApiKey,
      draft,
      editingId,
      providerId,
      setDraft,
      setEditingId,
      setSaving,
      t,
      updateApiKey
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      addApiKey,
      deleteApiKey,
      draft,
      editingId,
      providerId,
      setDraft,
      setEditingId,
      setSaving,
      t,
      updateApiKey
    }
  }, [addApiKey, deleteApiKey, depsRef, draft, editingId, providerId, t, updateApiKey])
  const [actions] = useState(() => createProviderApiKeyListActions(depsRef))

  return (
    <ProviderSettingsDrawer
      open={open}
      onClose={onClose}
      title={t('settings.provider.api.key.list.title')}
      description={t('settings.provider.api_key.list_description')}
      footer={
        <div className={apiKeyListClasses.summaryMeta}>
          {enabledCount} / {apiKeys.length} {t('settings.provider.api_key.enabled_suffix')}
        </div>
      }>
      <div className="space-y-4">
        <div className={apiKeyListClasses.listWrap}>
          <ScrollArea className={apiKeyListClasses.listScroller}>
            {apiKeys.length === 0 && !draft ? (
              <div className="px-4 py-6 text-center text-sm text-muted-foreground">{t('error.no_api_key')}</div>
            ) : null}
            {apiKeys.map((entry) => (
              <div key={entry.id} className={apiKeyListClasses.keyRow}>
                {editingId === entry.id && draft ? (
                  <ApiKeyDraftRow
                    providerId={providerId}
                    draft={draft}
                    saving={saving}
                    onChange={setDraft}
                    onSave={actions.saveDraft}
                    onCancel={actions.cancelEdit}
                  />
                ) : (
                  <ApiKeyDisplayRow
                    providerId={providerId}
                    entry={entry}
                    saving={saving}
                    onEdit={() => actions.startEdit(entry)}
                    onRemove={() => void actions.removeKey(entry.id)}
                    onToggleEnabled={(next) => void actions.toggleEnabled(entry, next)}
                  />
                )}
              </div>
            ))}
            {draft?.isNew ? (
              <div className={apiKeyListClasses.keyRow}>
                <ApiKeyDraftRow
                  providerId={providerId}
                  draft={draft}
                  saving={saving}
                  onChange={setDraft}
                  onSave={actions.saveDraft}
                  onCancel={actions.cancelEdit}
                />
              </div>
            ) : null}
          </ScrollArea>
        </div>

        <Button
          className="w-full"
          variant="secondary"
          size="sm"
          disabled={!!draft || saving}
          onClick={actions.startAdd}>
          <Plus size={14} />
          {t('settings.provider.api_setup.add_key')}
        </Button>
      </div>
    </ProviderSettingsDrawer>
  )
}

interface ApiKeyDraftRowProps {
  providerId: string
  draft: DraftState
  saving: boolean
  onChange: (draft: DraftState) => void
  onSave: () => void | Promise<void>
  onCancel: () => void
}

function ApiKeyDraftRow({ providerId, draft, saving, onChange, onSave, onCancel }: ApiKeyDraftRowProps) {
  const { t } = useTranslation()
  const reveal = useVaultSecretReveal(draft.isNew ? undefined : providerApiKey(providerId, draft.id), draft.key)
  const showKey = reveal.visible
  const visibilityLabel = showKey ? t('settings.provider.api_key.hide_key') : t('settings.provider.api_key.show_key')

  return (
    <div className={apiKeyListClasses.keyDraftRow}>
      <div className={apiKeyListClasses.keyDraftInputs}>
        <Input
          value={draft.label}
          placeholder={t('settings.provider.api_key.label_placeholder')}
          className={apiKeyListClasses.keyDraftInput}
          disabled={saving}
          onChange={(event) => onChange({ ...draft, label: event.target.value })}
        />
        <InputGroup className={apiKeyListClasses.keyDraftKeyGroup}>
          <InputGroupInput
            type={showKey ? 'text' : 'password'}
            aria-label={t('settings.provider.api_key.label')}
            autoComplete="off"
            readOnly={reveal.plaintext !== undefined}
            value={reveal.plaintext ?? draft.key}
            placeholder={draft.maskedKey ?? t('settings.provider.api.key.new_key.placeholder')}
            className={fieldClasses.input}
            disabled={saving}
            spellCheck={false}
            autoFocus
            onChange={(event) => onChange({ ...draft, key: event.target.value })}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                void onSave()
              }
              if (event.key === 'Escape') {
                event.preventDefault()
                onCancel()
              }
            }}
          />
          <InputGroupAddon align="inline-end" className="-mr-0.5 pr-0">
            <Tooltip content={visibilityLabel}>
              <button
                type="button"
                className={fieldClasses.apiKeyVisibilityToggle}
                aria-label={visibilityLabel}
                disabled={saving}
                onMouseDown={(e) => e.preventDefault()}
                onClick={reveal.toggle}>
                {showKey ? <EyeOff size={12} /> : <Eye size={12} />}
              </button>
            </Tooltip>
          </InputGroupAddon>
        </InputGroup>
      </div>
      <div className={apiKeyListClasses.keyRowActions}>
        <Tooltip content={t('common.save')}>
          <button
            type="button"
            className={apiKeyListClasses.keySaveIconButton}
            aria-label={t('common.save')}
            disabled={saving}
            onClick={onSave}>
            <Check />
          </button>
        </Tooltip>
        <Tooltip content={t('common.cancel')}>
          <button
            type="button"
            className={apiKeyListClasses.keyDestructiveIconButton}
            aria-label={t('common.cancel')}
            disabled={saving}
            onClick={onCancel}>
            <X />
          </button>
        </Tooltip>
      </div>
    </div>
  )
}

interface ApiKeyDisplayRowProps {
  providerId: string
  entry: ApiKeyEntry
  saving: boolean
  onEdit: () => void
  onRemove: () => void
  onToggleEnabled: (enabled: boolean) => void
}

function ApiKeyDisplayRow({ providerId, entry, saving, onEdit, onRemove, onToggleEnabled }: ApiKeyDisplayRowProps) {
  const { t } = useTranslation()

  const address = providerApiKey(providerId, entry.id)
  const reveal = useVaultSecretReveal(address)
  return (
    <div className={apiKeyListClasses.keyDisplayRow}>
      <div className={apiKeyListClasses.keyTextBlock}>
        {entry.label ? <div className={apiKeyListClasses.keyLabel}>{entry.label}</div> : null}
        <span className={apiKeyListClasses.keyValue}>{reveal.plaintext ?? entry.maskedKey}</span>
      </div>
      <div className={apiKeyListClasses.keyRowActions}>
        <VaultSecretButtons address={address} reveal={reveal} disabled={saving} />
        <button
          type="button"
          className={apiKeyListClasses.keyIconButton}
          aria-label={t('common.edit')}
          disabled={saving}
          onClick={onEdit}>
          <Edit3 />
        </button>
        <button
          type="button"
          className={apiKeyListClasses.keyDestructiveIconButton}
          aria-label={t('common.delete')}
          disabled={saving}
          onClick={onRemove}>
          <Trash2 />
        </button>
        <Switch size="xs" checked={entry.isEnabled} disabled={saving} onCheckedChange={onToggleEnabled} />
      </div>
    </div>
  )
}
