import type { FileHandle } from '@shared/data/types/file'

import { FileObservationSession, type FileObservationState } from './FileObservationSession'

export interface FileObservationHandle {
  getSnapshot: () => FileObservationState
  subscribe: (listener: () => void) => () => void
  whenReady: () => Promise<void>
  refresh: () => Promise<void>
}

class FileObservationService {
  private readonly sessions = new Map<string, FileObservationSession>()

  get(handle: FileHandle): FileObservationHandle {
    const key = JSON.stringify([handle.kind, handle.kind === 'path' ? handle.path : handle.entryId])
    const current = () => {
      let session = this.sessions.get(key)
      if (!session) {
        const created = new FileObservationSession(handle, () => {
          if (this.sessions.get(key) === created) this.sessions.delete(key)
        })
        session = created
        this.sessions.set(key, session)
      }
      return session
    }
    return {
      getSnapshot: () => current().getSnapshot(),
      subscribe: (listener) => current().subscribe(listener),
      whenReady: () => current().whenReady(),
      refresh: () => current().refresh()
    }
  }
}

export const fileObservationService = new FileObservationService()
