import { createHmac, randomBytes } from 'node:crypto'

import { applyEdits, visit } from 'jsonc-parser'

import { t } from '@main/i18n'
import {
  createCliConfigDraftFiles,
  getAdapter,
  type CliConfigWriteFile,
  type FileConfiguredCli
} from '@shared/cliConfig'
import { MASKED_VAULT_SECRET as mask } from '@shared/utils/vault'

import type { CliConfigReadFile } from './configWriter'

const revisionKey = randomBytes(32)
export function configRevision(cliTool: string, files: CliConfigReadFile[]) {
  return createHmac('sha256', revisionKey)
    .update(JSON.stringify([cliTool, files.map(({ target, path, content }) => [target, path, content])]))
    .digest('hex')
}

// Use JSONC offsets to preserve comments and spelling outside the credential field.
function credentialSlots(file: CliConfigReadFile) {
  const slots: { target: string; field: string; value: string; offset: number; length: number }[] = []
  if (!file.content || (file.target !== 'claude-settings' && file.target !== 'codex-auth')) return slots
  visit(file.content, {
    onLiteralValue(value, offset, length, _line, _col, path) {
      const keys = path()
      const field = keys.at(-1)
      if (typeof value !== 'string' || !value) return
      if (
        file.target === 'codex-auth'
          ? keys.length === 1 && field === 'OPENAI_API_KEY'
          : keys.length === 2 &&
            keys[0] === 'env' &&
            (field === 'ANTHROPIC_AUTH_TOKEN' || field === 'ANTHROPIC_API_KEY')
      ) {
        slots.push({ target: file.target, field: String(field), value, offset, length })
      }
    }
  })
  return slots
}

export function maskConfigFiles(files: CliConfigReadFile[], token: string | undefined) {
  return files.map((file) => {
    if (!file.content || file.target === 'codex-config') return file
    const slots = credentialSlots(file)
    if (file.target === 'claude-settings' || file.target === 'codex-auth')
      return {
        ...file,
        content: applyEdits(
          file.content,
          slots.map(({ offset, length }) => ({ offset, length, content: JSON.stringify(mask) }))
        )
      }
    if (!token) return file
    const quoted = file.content.replaceAll(JSON.stringify(token), JSON.stringify(mask))
    return { ...file, content: quoted === file.content ? file.content.replaceAll(token, mask) : quoted }
  })
}

export function resolvePreview(
  cliTool: FileConfiguredCli,
  current: CliConfigReadFile[],
  files: CliConfigWriteFile[],
  revision: string
) {
  const conflict = () => new Error(t('code_cli.config_changed'))
  if (configRevision(cliTool, current) !== revision || files.length !== current.length) throw conflict()
  const draft = current.map((file, i) => {
    const edit = files[i]
    if (edit.target !== file.target || edit.delete) throw conflict()
    return { ...file, content: edit.content }
  })
  const adapter = getAdapter(cliTool)
  const before = adapter?.extractConnection(createCliConfigDraftFiles(current))
  const after = adapter?.extractConnection(createCliConfigDraftFiles(draft))
  if ((before?.apiKey && !after?.apiKey) || (after?.apiKey !== mask && after?.apiKey?.includes('•'))) throw conflict()
  if (draft.some((file) => /(?:\\u2022){2,}/.test(file.content))) throw conflict()
  if (after?.apiKey !== mask) return files
  const original = current.flatMap(credentialSlots)
  const edited = draft.flatMap(credentialSlots)
  if (
    original.length !== 1 ||
    edited.length !== 1 ||
    original[0].target !== edited[0].target ||
    original[0].field !== edited[0].field ||
    edited[0].value !== mask ||
    !before?.apiKey ||
    before.baseUrl !== after.baseUrl
  )
    throw conflict()
  const { offset, length } = edited[0]
  return draft.map((file) => {
    if (file.target !== edited[0].target) return file
    return {
      ...file,
      content: applyEdits(file.content, [{ offset, length, content: JSON.stringify(original[0].value) }])
    }
  })
}
