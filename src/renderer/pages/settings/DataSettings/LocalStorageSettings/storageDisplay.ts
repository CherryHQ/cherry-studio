import { ipcApi } from '@renderer/ipc'
import { formatFileSize } from '@renderer/utils/file'
export function shortenHome(fullPath: string, homePath?: string): string {
  if (!homePath || !fullPath.startsWith(homePath)) return fullPath
  const rel = fullPath.slice(homePath.length)
  return rel.startsWith('/') || rel.startsWith('\\') ? `~${rel}` : fullPath
}

export function formatBytes(
  bytes: number | null,
  completeness: 'complete' | 'partial',
  unavailableText: string
): string {
  if (bytes === null) return unavailableText
  const formatted = formatFileSize(bytes)
  return completeness === 'partial' ? `≥ ${formatted}` : formatted
}

export const handleOpenPath = (targetPath?: string) => {
  if (!targetPath) return
  void ipcApi.request('system.shell.open_path', targetPath)
}
