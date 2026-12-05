import { File } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Command, CommandInput, CommandItem, CommandList, Dialog, DialogContent, DialogTitle } from '@cherrystudio/ui'
import { normalizeArtifactPaneFilePath } from '@renderer/components/chat/panes/artifactPanePath'
import { useCommandContextKey, useCommandHandler } from '@renderer/hooks/command'
import { AbsoluteFilePathSchema } from '@shared/types/file'

interface WorkspaceFilePickerProps {
  workspacePath: string
  onOpenFile: (relativePath: string) => void
}

export function WorkspaceFilePicker({ workspacePath, onOpenFile }: WorkspaceFilePickerProps) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const opener = useRef<HTMLElement | null>(null)
  useCommandContextKey('agent.workspace.active', true)
  useCommandHandler('agent.workspace.quick_open', () => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setQuery('')
    setOpen(true)
  })

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {open && (
        <DialogContent
          aria-describedby={undefined}
          className="overflow-hidden p-0"
          showCloseButton={false}
          onCloseAutoFocus={(event) => {
            if (opener.current?.isConnected) {
              event.preventDefault()
              opener.current.focus({ preventScroll: true })
            }
          }}>
          <DialogTitle className="sr-only">{t('settings.shortcuts.quick_open_file')}</DialogTitle>
          <Command shouldFilter={false} label={t('settings.shortcuts.quick_open_file')}>
            <CommandInput
              value={query}
              onValueChange={setQuery}
              placeholder={t('agent.preview_pane.search_placeholder')}
            />
            <WorkspaceFileResults
              key={query.trim()}
              query={query.trim()}
              workspacePath={workspacePath}
              onOpenFile={(path) => {
                setOpen(false)
                onOpenFile(path)
              }}
            />
          </Command>
        </DialogContent>
      )}
    </Dialog>
  )
}

function WorkspaceFileResults({ workspacePath, query, onOpenFile }: WorkspaceFilePickerProps & { query: string }) {
  const { t } = useTranslation()
  const [paths, setPaths] = useState<string[]>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let active = true
    const timer = setTimeout(
      async () => {
        try {
          const files = await window.api.file.listDirectory(AbsoluteFilePathSchema.parse(workspacePath), {
            recursive: !!query && query !== '.',
            maxDepth: 0,
            includeDirectories: false,
            includeFiles: true,
            maxEntries: 50,
            searchPattern: query || '.'
          })
          if (active)
            setPaths(
              files.map((file) => normalizeArtifactPaneFilePath(workspacePath, file)).filter((path) => path !== null)
            )
        } catch {
          if (active) setFailed(true)
        }
      },
      query ? 150 : 0
    )
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [query, workspacePath])

  return (
    <CommandList aria-busy={!failed && !paths}>
      {paths?.length ? (
        paths.map((path) => (
          <CommandItem key={path} value={path} onSelect={() => onOpenFile(path)}>
            <File />
            <span className="truncate" title={path}>
              {path}
            </span>
          </CommandItem>
        ))
      ) : (
        <div className="p-3 text-muted-foreground text-sm" role="status">
          {failed
            ? t('agent.preview_pane.tree_error.load_error.title')
            : paths
              ? t('agent.preview_pane.no_search_results')
              : t('common.loading')}
        </div>
      )}
    </CommandList>
  )
}
