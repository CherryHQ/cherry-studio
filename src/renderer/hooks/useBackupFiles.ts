import { type Key, useLayoutEffect, useRef, useState } from 'react'

import { useLatest } from '@renderer/hooks/useLatest'
import { retainListedBackupKeys } from '@renderer/utils/backup'

export interface BackupFile {
  fileName: string
  modifiedTime: string
  size: number
}

export function useBackupFiles(
  visible: boolean,
  listFiles: () => Promise<BackupFile[]>,
  onError: (error: unknown) => void
) {
  const [backupFiles, setBackupFiles] = useState<BackupFile[]>([])
  const [loading, setLoading] = useState(false)
  const [selectedRowKeys, setSelectedRowKeys] = useState<Key[]>([])
  const [currentPage, setCurrentPage] = useState(1)
  const reportError = useLatest(onError)
  const refresh = useRef<(() => Promise<void>) | null>(null)

  useLayoutEffect(() => {
    if (!visible) return

    // A filename is only safe to restore or delete in the location that listed it.
    setBackupFiles([])
    setSelectedRowKeys([])
    setCurrentPage(1)
    let latest = 0
    async function load() {
      const request = ++latest
      setLoading(true)
      try {
        const files = await listFiles()
        if (request !== latest) return
        setBackupFiles(files)
        setSelectedRowKeys((keys) => retainListedBackupKeys(keys, files))
      } catch (error) {
        if (request === latest) reportError.current(error)
      } finally {
        if (request === latest) setLoading(false)
      }
    }

    refresh.current = load
    void load()
    return () => {
      latest++
      refresh.current = null
    }
  }, [visible, listFiles, reportError])

  return {
    backupFiles,
    loading,
    selectedRowKeys,
    setSelectedRowKeys,
    currentPage,
    setCurrentPage,
    fetchBackupFiles: () => refresh.current?.()
  }
}
