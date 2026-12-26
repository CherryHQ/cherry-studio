import path from 'node:path'

import {
  ANTIGRAVITY_UUID_PATTERN,
  type AntigravityTranscriptWatcher
} from '@cherrystudio/agent-runtime-antigravity-acp'

import { createJsonlTail, startPolling } from './jsonlTail'

const DEFAULT_POLL_INTERVAL_MS = 300

export function createAntigravityTranscriptWatcher(
  brainDir: string | (() => string),
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS
): AntigravityTranscriptWatcher {
  return (sessionId, onLines) => {
    if (!ANTIGRAVITY_UUID_PATTERN.test(sessionId)) return () => {}
    const resolvedDir = typeof brainDir === 'function' ? brainDir() : brainDir
    const transcriptPath = path.join(resolvedDir, sessionId, '.system_generated', 'logs', 'transcript.jsonl')
    const tail = createJsonlTail()
    return startPolling((isStopped) => tail.readNewLines(transcriptPath, onLines, isStopped), pollIntervalMs)
  }
}
