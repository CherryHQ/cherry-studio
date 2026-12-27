import { dialog } from 'electron'

import { t } from '@main/i18n'
import type { InputFor } from '@shared/ipc/types'
import { AbsoluteFilePathSchema } from '@shared/types/file'

export async function selectFolder({ defaultPath, title, canCreateDirectory }: InputFor<'file.select_folder'>) {
  const { canceled, filePaths } = await dialog.showOpenDialog({
    title: title ?? t('dialog.select_folder'),
    properties: canCreateDirectory ? ['openDirectory', 'createDirectory'] : ['openDirectory'],
    defaultPath
  })
  return canceled || !filePaths[0] ? null : AbsoluteFilePathSchema.parse(filePaths[0])
}
