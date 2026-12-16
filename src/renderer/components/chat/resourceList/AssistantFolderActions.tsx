import { FolderPlus, MoreHorizontal } from 'lucide-react'
import { useCallback, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, FieldError } from '@cherrystudio/ui'
import { CommandPopupMenu } from '@renderer/components/command'
import { CreateGroupDialog } from '@renderer/components/CreateGroupDialog'
import EditNameDialog from '@renderer/components/EditNameDialog'
import ConfirmActionPopup from '@renderer/components/popups/ConfirmActionPopup'
import { GroupSelector } from '@renderer/components/resourceCatalog/dialogs/components/GroupSelector'
import { useAssistantGroupMove, useGroupMutations } from '@renderer/hooks/useGroups'
import { toast } from '@renderer/services/toast'
import { projectAssistantGroupTree } from '@renderer/utils/chat/assistantGroupTree'
import { GROUP_NAME_MAX_LENGTH, type Group } from '@shared/data/types/group'

import { ResourceList } from './base'

type DialogState =
  | { kind: 'create'; parentId: string | null }
  | { kind: 'rename'; group: Group }
  | { kind: 'move'; current: string | null; folderId?: string; save: (destination: string | null) => Promise<unknown> }

export function useAssistantFolderActions(groups: readonly Group[]) {
  const { t } = useTranslation()
  const { createGroup, updateGroup, deleteGroup } = useGroupMutations('assistant', { refreshOnDelete: ['/assistants'] })
  const moveGroup = useAssistantGroupMove()
  const [dialog, setDialog] = useState<DialogState | null>(null)
  const [destination, setDestination] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveFailed, setSaveFailed] = useState(false)
  const saveInFlight = useRef(false)
  const tree = useMemo(() => projectAssistantGroupTree(groups), [groups])
  const rowById = useMemo(() => new Map(tree.map((row) => [row.group.id, row])), [tree])
  const openMove = useCallback(
    (current: string | null, save: (id: string | null) => Promise<unknown>, folderId?: string) => {
      setDestination(current)
      setSaveFailed(false)
      setDialog({ kind: 'move', current, folderId, save })
    },
    []
  )

  const menuForGroup = useCallback(
    (id: string) => {
      const row = rowById.get(id)
      if (!row) return null
      const { group, path } = row
      return (
        <CommandPopupMenu
          location="webcontents.context"
          side="bottom"
          align="end"
          getExtraItems={() => [
            {
              type: 'item',
              id: 'assistant-folder.create',
              label: t('common.group.create'),
              onSelect: () => setDialog({ kind: 'create', parentId: id })
            },
            {
              type: 'item',
              id: 'assistant-folder.rename',
              label: t('chat.list.custom_groups.rename'),
              onSelect: () => setDialog({ kind: 'rename', group })
            },
            {
              type: 'item',
              id: 'assistant-folder.move',
              label: t('chat.list.custom_groups.move_to'),
              onSelect: () => openMove(group.parentId ?? null, (parentId) => moveGroup(id, { parentId }), id)
            },
            { type: 'separator' },
            {
              type: 'item',
              id: 'assistant-folder.delete',
              label: t('assistants.groups.delete'),
              destructive: true,
              onSelect: () => {
                void ConfirmActionPopup.show({
                  title: t('assistants.groups.delete'),
                  content: t('assistants.groups.deleteNestedConfirm'),
                  danger: true,
                  action: () => deleteGroup(id)
                })
              }
            }
          ]}>
          <ResourceList.GroupHeaderActionButton
            type="button"
            aria-label={`${t('common.more')}: ${path}`}
            onClick={(event) => event.stopPropagation()}>
            <MoreHorizontal />
          </ResourceList.GroupHeaderActionButton>
        </CommandPopupMenu>
      )
    },
    [deleteGroup, moveGroup, openMove, rowById, t]
  )

  const rootAction = (
    <ResourceList.GroupHeaderActionButton
      type="button"
      aria-label={t('common.group.create')}
      onClick={() => setDialog({ kind: 'create', parentId: null })}>
      <FolderPlus />
    </ResourceList.GroupHeaderActionButton>
  )
  const moveChoices =
    dialog?.kind === 'move'
      ? tree
          .filter(
            ({ group, ancestorIds }) =>
              !dialog.folderId || (group.id !== dialog.folderId && !ancestorIds.includes(dialog.folderId))
          )
          .map(({ group }) => group)
      : []
  const canSave =
    dialog?.kind === 'move' &&
    destination !== dialog.current &&
    (destination === null || moveChoices.some(({ id }) => id === destination))
  const dialogs = (
    <>
      {dialog?.kind === 'create' && (
        <CreateGroupDialog
          open
          onOpenChange={(open) => {
            if (!open) setDialog(null)
          }}
          onCreate={(name) => createGroup(name, dialog.parentId)}
        />
      )}
      {dialog?.kind === 'rename' && (
        <EditNameDialog
          open
          title={t('chat.list.custom_groups.rename_title')}
          initialName={dialog.group.name}
          onOpenChange={(open) => {
            if (!open) setDialog(null)
          }}
          validateName={(name) =>
            name.length > GROUP_NAME_MAX_LENGTH
              ? t('common.group.name_max_length', { max: GROUP_NAME_MAX_LENGTH })
              : null
          }
          onSubmit={async (name) => {
            try {
              await updateGroup(dialog.group.id, { name })
            } catch {
              toast.error(t('chat.list.custom_groups.error.rename_failed'))
              return false
            }
          }}
        />
      )}
      {dialog?.kind === 'move' && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !saveInFlight.current) setDialog(null)
          }}>
          <DialogContent size="sm">
            <DialogHeader>
              <DialogTitle>{t('chat.list.custom_groups.move_to')}</DialogTitle>
            </DialogHeader>
            <GroupSelector
              value={destination}
              onChange={setDestination}
              groups={moveChoices}
              disabled={saving}
              labelForGroup={(group) => rowById.get(group.id)?.path}
            />
            <Button
              type="button"
              variant="ghost"
              disabled={saving || destination === null}
              onClick={() => setDestination(null)}>
              {t('assistants.groups.moveToRoot')}
            </Button>
            {saveFailed ? <FieldError>{t('common.error')}</FieldError> : null}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={saving} onClick={() => setDialog(null)}>
                {t('common.cancel')}
              </Button>
              <Button
                type="button"
                variant="emphasis"
                loading={saving}
                disabled={!canSave}
                onClick={async () => {
                  if (!canSave || saveInFlight.current) return
                  saveInFlight.current = true
                  setSaving(true)
                  setSaveFailed(false)
                  try {
                    await dialog.save(destination)
                    setDialog(null)
                  } catch {
                    setSaveFailed(true)
                  } finally {
                    saveInFlight.current = false
                    setSaving(false)
                  }
                }}>
                {t('common.confirm')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  )
  return { dialogs, menuForGroup, moveGroup, openMove, rootAction, tree }
}
