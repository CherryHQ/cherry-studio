import { Check, Minus, Plus, X } from 'lucide-react'
import type { FC } from 'react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ScrollArea, HelpTooltip } from '@cherrystudio/ui'
import { Button, Dialog, DialogContent, DialogHeader, DialogTitle, Input } from '@cherrystudio/ui'
import EditIcon from '@renderer/components/icons/EditIcon'
import { VaultSecretActions } from '@renderer/components/vault/VaultSecretInput'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import { preferenceAddress, isCredentialPlaceholder } from '@renderer/utils/vaultCredentials'
import type { WebSearchProviderId } from '@shared/data/preference/preferenceTypes'

import { useWebSearchApiKeyList, type WebSearchApiKeyListItem as ApiKeyListItem } from '../hooks/useWebSearchApiKeyList'
import { useWebSearchPersist } from '../hooks/useWebSearchPersist'
import type { ApiKeyValidity } from '../utils/webSearchApiKeys'

interface WebSearchApiKeyListProps {
  providerId: WebSearchProviderId
}

interface WebSearchApiKeyItemProps {
  providerId: string
  item: ApiKeyListItem
  onUpdate: (newKey: string) => Promise<ApiKeyValidity>
  onRemove: () => Promise<void>
}

const WebSearchApiKeyItem: FC<WebSearchApiKeyItemProps> = ({ providerId, item, onUpdate, onRemove }) => {
  const { t } = useTranslation()
  const [isEditing, setIsEditing] = useState(item.isNew || !item.key.trim())
  const [editValue, setEditValue] = useState(isCredentialPlaceholder(item.key) ? '' : item.key)
  const inputRef = useRef<HTMLInputElement>(null)
  const persist = useWebSearchPersist()
  const hasUnsavedChanges = !!editValue.trim() && editValue.trim() !== item.key.trim()

  useEffect(() => {
    if (isEditing) {
      inputRef.current?.focus()
    }
  }, [isEditing])

  useEffect(() => {
    setEditValue(isCredentialPlaceholder(item.key) ? '' : item.key)
    setIsEditing(item.isNew || !item.key.trim())
  }, [item.isNew, item.key])

  const handleSave = async () => {
    const result = await persist(() => onUpdate(editValue), 'Failed to save web search API key')
    if (!result.ok) {
      return
    }

    if (!result.value.isValid) {
      toast.warning(result.value.error)
      return
    }

    setIsEditing(false)
  }

  const handleCancelEdit = () => {
    if (item.isNew || !item.key.trim()) {
      void onRemove()
      return
    }

    setEditValue(isCredentialPlaceholder(item.key) ? '' : item.key)
    setIsEditing(false)
  }

  const handleRemove = async () => {
    const confirmed = await popup.confirm({
      title: t('common.delete_confirm'),
      centered: true,
      okText: t('common.confirm'),
      cancelText: t('common.cancel')
    })

    if (confirmed) {
      await persist(onRemove, 'Failed to remove web search API key')
    }
  }

  return (
    <div className="flex min-h-10 items-center justify-between gap-2 border-b border-border-subtle px-3 py-2 last:border-b-0">
      {isEditing ? (
        <>
          <Input
            ref={inputRef}
            type="password"
            value={editValue}
            onChange={(event) => setEditValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                void handleSave()
              }
            }}
            placeholder={t('settings.provider.api.key.new_key.placeholder')}
            className="h-8 min-w-0 flex-1 rounded-lg border-border-subtle bg-foreground/3 text-xs leading-tight placeholder:text-muted-foreground md:text-xs"
            spellCheck={false}
          />
          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              type="button"
              variant={hasUnsavedChanges ? 'default' : 'ghost'}
              size="icon-sm"
              aria-label={t('common.save')}
              onClick={() => void handleSave()}>
              <Check className="size-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t('common.cancel')}
              onClick={handleCancelEdit}>
              <X className="size-3.5" />
            </Button>
          </div>
        </>
      ) : (
        <>
          <span className="min-w-0 truncate">{isCredentialPlaceholder(item.key) ? item.key : '••••••••'}</span>
          <div className="flex shrink-0 items-center gap-0.5">
            <VaultSecretActions
              address={preferenceAddress(
                'chat.web_search.provider_overrides',
                providerId,
                'apiKeys',
                String(item.index)
              )}
            />
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t('common.edit')}
              onClick={() => setIsEditing(true)}
              className="text-muted-foreground">
              <EditIcon size={14} />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t('common.delete')}
              onClick={() => void handleRemove()}
              className="text-muted-foreground">
              <Minus className="size-3.5" />
            </Button>
          </div>
        </>
      )}
    </div>
  )
}

export const WebSearchApiKeyList: FC<WebSearchApiKeyListProps> = ({ providerId }) => {
  const { t } = useTranslation()
  const [version, setVersion] = useState(0)
  const { provider, keys, displayItems, hasPendingNewKey, addPendingKey, updateListItem, removeListItem } =
    useWebSearchApiKeyList(providerId)

  if (!provider) {
    return <div className="py-3 text-xs leading-tight text-muted-foreground">{t('error.no_api_key')}</div>
  }

  return (
    <div className="py-3">
      <div className="overflow-hidden rounded-xl border border-border-subtle bg-foreground/2">
        {displayItems.length === 0 ? (
          <div className="px-3 py-2 text-xs leading-tight text-muted-foreground">{t('error.no_api_key')}</div>
        ) : (
          <ScrollArea viewportProps={{ className: 'overflow-x-hidden' }} className="max-h-[60vh]">
            <div>
              {displayItems.map((item) => (
                <WebSearchApiKeyItem
                  key={version + ':' + item.id}
                  providerId={providerId}
                  item={item}
                  onUpdate={async (key) => {
                    const result = await updateListItem(item, key)
                    if (result.isValid) setVersion((v) => v + 1)
                    return result
                  }}
                  onRemove={async () => {
                    await removeListItem(item)
                    setVersion((v) => v + 1)
                  }}
                />
              ))}
            </div>
          </ScrollArea>
        )}
      </div>

      <div className="mt-3.5 flex items-center justify-between gap-3">
        <HelpTooltip content={t('settings.provider.api_key.tip')} />
        <Button
          type="button"
          size="sm"
          className={cn('h-7 rounded-lg px-3', keys.length === 0 ? undefined : 'shrink-0')}
          onClick={addPendingKey}
          autoFocus={keys.length === 0}
          disabled={hasPendingNewKey}>
          <Plus className="size-3.5" />
          {t('common.add')}
        </Button>
      </div>
    </div>
  )
}

interface WebSearchApiKeyListDialogProps {
  providerId: WebSearchProviderId
  title?: string
  open: boolean
  onOpenChange: (open: boolean) => void
}

export const WebSearchApiKeyListDialog: FC<WebSearchApiKeyListDialogProps> = ({
  providerId,
  title,
  open,
  onOpenChange
}) => {
  const { t } = useTranslation()

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeOnOverlayClick={false}
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain sm:max-w-150">
        <DialogHeader>
          <DialogTitle>{title || t('settings.provider.api.key.list.title')}</DialogTitle>
        </DialogHeader>
        <WebSearchApiKeyList providerId={providerId} />
      </DialogContent>
    </Dialog>
  )
}
