import { useCallback, useEffect, useRef, useState } from 'react'

import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import type { ClaudeCodeBinaryStatus } from '@shared/ai/claudeCodeBinary'

const logger = loggerService.withContext('useClaudeCodeBinary')

export function useClaudeCodeBinary(enabled: boolean) {
  const [status, setStatus] = useState<ClaudeCodeBinaryStatus>()
  const revision = useRef({ value: 0 })
  const phaseRef = useRef<ClaudeCodeBinaryStatus['phase'] | undefined>(undefined)
  const request = useCallback(async (retry = false) => {
    const started = revision.current.value
    try {
      const next = await ipcApi.request(retry ? 'ai.claude_code.binary.retry' : 'ai.claude_code.binary.ensure')
      if (revision.current.value === started) {
        phaseRef.current = next.phase
        setStatus(next)
      }
    } catch (error) {
      logger.warn('Failed to request Claude Code installation', { error })
      if (revision.current.value === started) {
        phaseRef.current = 'error'
        setStatus({ version: '', phase: 'error', receivedBytes: 0, error: 'installation' })
      }
    }
  }, [])

  useEffect(() => {
    if (!enabled) return
    const tracker = revision.current
    const unsubscribe = ipcApi.on('ai.claude_code.binary.changed', (next) => {
      tracker.value++
      const previousPhase = phaseRef.current
      phaseRef.current = next.phase
      setStatus(next)
      // The executable can disappear after the mounted composer reported `ready`
      // (deleted file, antivirus quarantine). Fail-fast Send re-broadcasts the
      // on-disk status so the panel appears; re-acquire here so the same mounted
      // composer recovers without a remount. `ensure` is a no-op while a download
      // is already in flight, so a repeated `missing` broadcast cannot stack downloads.
      if (previousPhase === 'ready' && next.phase === 'missing') {
        void request()
      }
    })
    void request()
    return () => {
      tracker.value++
      unsubscribe()
    }
  }, [enabled, request])

  return { status, blocked: enabled && status?.phase !== 'ready', retry: () => void request(true) }
}
