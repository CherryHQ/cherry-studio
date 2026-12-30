import { FileEditRecovery } from '@renderer/components/FileEditSessionProvider'
import { useCache } from '@renderer/data/hooks/useCache'
import { useTabs } from '@renderer/hooks/tab'
import { AbsoluteFilePathSchema } from '@shared/types/file'

export function WindowFileEditRecovery() {
  const [, setActiveFilePath] = useCache('notes.active_file_path')
  const { openTab, replaceActiveRoute } = useTabs()

  return (
    <FileEditRecovery
      getReopenAction={(session) => {
        if (session.ownerId !== 'notes') return undefined
        return () => {
          setActiveFilePath(AbsoluteFilePathSchema.parse(session.locator))
          if (!replaceActiveRoute('/app/notes')) openTab('/app/notes')
        }
      }}
    />
  )
}
