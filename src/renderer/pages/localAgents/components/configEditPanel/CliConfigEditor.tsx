import { Wand2 } from 'lucide-react'
import type { FC } from 'react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Tabs, TabsContent, TabsList, TabsTrigger, Tooltip } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { LazyCodeEditor } from '@renderer/components/LazyCodeEditor'
import { formatCliConfigDraftFile } from '@renderer/services/cliConfig'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import { type CliConfigFileDraft } from '@shared/cliConfig'

interface CliConfigEditorProps {
  files: CliConfigFileDraft[]
  height?: string
  error?: string
  onChange: (files: CliConfigFileDraft[]) => void
}

export const CliConfigEditor: FC<CliConfigEditorProps> = ({ files, error, onChange, height = '260px' }) => {
  const { t } = useTranslation()
  const [fontSize] = usePreference('chat.message.font_size')
  const [requestedTarget, setRequestedTarget] = useState<string>(files[0]?.target ?? '')
  const activeTarget = files.some((file) => file.target === requestedTarget)
    ? requestedTarget
    : (files[0]?.target ?? '')

  const activeFile = useMemo(
    () => files.find((file) => file.target === activeTarget) ?? files[0],
    [activeTarget, files]
  )

  if (!files.length) return null

  const updateFile = (target: string, content: string) => {
    if (files.find((file) => file.target === target)?.content === content) return
    onChange(files.map((file) => (file.target === target ? { ...file, content } : file)))
  }

  const handleFormat = () => {
    if (!activeFile) return
    try {
      onChange(files.map((file) => (file.target === activeFile.target ? formatCliConfigDraftFile(file) : file)))
    } catch {
      // The user's own draft failed to parse; its text may hold tokens and is not a reportable fault.
      toast.error({ title: t('code.cli_config.format_failed'), data: { suppressDetail: true } })
    }
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="shrink-0 text-xs font-normal text-foreground">{t('code.cli_config.title')}</span>
          <span className="min-w-0 truncate text-[10px] text-foreground-tertiary">{activeFile?.path}</span>
        </div>
        <Tooltip content={t('code.format_json')}>
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={t('code.format_json')}
            className="h-7 w-7 shrink-0 p-0"
            onClick={handleFormat}
            disabled={activeFile?.language !== 'json'}>
            <Wand2 size={12} />
          </Button>
        </Tooltip>
      </div>

      {files.length > 1 ? (
        <Tabs value={activeFile?.target} onValueChange={setRequestedTarget} className="min-w-0">
          {/* The list's 2px padding is narrower than the halo, so a padded wrapper does the scrolling. */}
          <div className="-m-[3px] flex overflow-x-auto p-[3px]">
            <TabsList className="h-8 justify-start rounded-md bg-muted/40 p-0.5">
              {files.map((file) => (
                <TabsTrigger key={file.target} value={file.target} className="h-7 shrink-0 px-2 text-xs">
                  {file.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>
          {activeFile && (
            <TabsContent key={activeFile.target} value={activeFile.target} className="mt-2">
              <EditorBody file={activeFile} fontSize={fontSize} height={height} onChange={updateFile} />
            </TabsContent>
          )}
        </Tabs>
      ) : (
        activeFile && <EditorBody file={activeFile} fontSize={fontSize} height={height} onChange={updateFile} />
      )}

      {error && (
        <div className="rounded-md border border-error-border bg-error-subtle px-2 py-1.5 text-xs text-error-subtle-foreground">
          {error}
        </div>
      )}
    </div>
  )
}

const EditorBody: FC<{
  file: CliConfigFileDraft
  fontSize: number
  height: string
  onChange: (target: string, content: string) => void
}> = ({ file, fontSize, height, onChange }) => (
  // The frame clips the editor, so it draws the editor's focus border and halo.
  <div
    className={cn(
      'overflow-hidden rounded-lg border border-border-subtle bg-background has-[.cm-content:focus-visible]:border-ring has-[.cm-content:focus-visible]:outline-3'
    )}>
    <LazyCodeEditor
      fontSize={fontSize - 1}
      value={file.content}
      language={file.language === 'dotenv' ? 'dotenv' : file.language}
      onChange={(value) => onChange(file.target, value)}
      height={height}
      maxHeight={height}
      expanded={false}
      wrapped
      options={{
        autocompletion: true,
        lineNumbers: true,
        foldGutter: true,
        keymap: true
      }}
    />
  </div>
)
