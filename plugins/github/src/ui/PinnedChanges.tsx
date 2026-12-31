import { useState } from 'react'

import { Button } from '@cherrystudio/ui'

import { quotePreview } from '../review'
import type { ReviewModel } from '../server/pageContract'
import { useGitHubPage, usePluginTranslation, useWindow } from './pageApi'

type Anchor = { file: number; side: 'left' | 'right'; line: number }
export function PinnedChanges({ model }: { model: ReviewModel }) {
  const { t } = usePluginTranslation()
  const { previewLimit, propose } = useGitHubPage()
  const { notify } = useWindow()
  const [anchor, setAnchor] = useState<Anchor>()
  const [extent, setExtent] = useState(0)
  const [pending, setPending] = useState(false)
  const start = Math.min(anchor?.line ?? 0, extent),
    end = Math.max(anchor?.line ?? 0, extent)
  const files = model.files ?? []
  const comparison =
    model.baseRefOid && model.headRefOid ? { baseRefOid: model.baseRefOid, headRefOid: model.headRefOid, files } : null
  const selection = anchor && { file: anchor.file, side: anchor.side, start, end }
  const size = selection && comparison ? quotePreview(model, comparison, selection)?.length : undefined
  const valid = size !== undefined && size <= previewLimit
  const quote = async () => {
    if (!selection || !valid) return
    setPending(true)
    try {
      await propose(selection)
    } catch {
      notify({ level: 'error', title: t('toast.action_failed') })
    } finally {
      setPending(false)
    }
  }
  return (
    <>
      {model.truncated && <p className="text-xs text-warning">{t('inbox.diff_truncated')}</p>}
      {model.rowLimit && (
        <p className="text-xs text-warning">{t('inbox.diff_rows_truncated', { count: model.rowLimit })}</p>
      )}
      <div className="sticky top-0 z-10 flex items-center justify-between gap-1 bg-background py-2 text-xs">
        <span className={size !== undefined && size > previewLimit ? 'text-destructive' : ''}>
          {anchor && (anchor.side === 'left' ? '−' : '+') + ' L' + start + (end === start ? '' : '–' + end)}{' '}
          {size !== undefined && size > previewLimit && size + ' / ' + previewLimit}
        </span>
        <Button aria-label={t('inbox.code.quote')} size="sm" disabled={!valid || pending} onClick={() => void quote()}>
          {t('inbox.code.quote')}
        </Button>
      </div>
      {files.map(({ path, lines }, file) => (
        <details key={file} open className="mb-2 overflow-hidden rounded-lg border">
          <summary className="cursor-pointer break-all bg-muted px-2 py-1.5 font-mono text-xs">
            {path.trim() === path ? path : JSON.stringify(path)}
          </summary>
          <div className="overflow-auto font-mono text-xs">
            {lines.map(({ text, left, right }, index) => (
              <div
                key={index}
                className={
                  'flex w-max min-w-full has-[button[aria-pressed=true]]:bg-primary/15 ' +
                  (text.startsWith('+') ? 'bg-success/10' : text.startsWith('-') ? 'bg-destructive/10' : '')
                }>
                {(['left', 'right'] as const).map((side) => {
                  const line = side === 'left' ? left : right
                  if (!line) return <span key={side} className="w-10 shrink-0" />
                  return (
                    <button
                      type="button"
                      aria-label={(side === 'left' ? '−' : '+') + ' L' + line}
                      className="w-10 shrink-0 select-none pr-1 text-end tabular-nums text-muted-foreground enabled:hover:bg-muted-foreground/20 aria-pressed:text-primary"
                      key={side}
                      disabled={pending}
                      aria-pressed={Boolean(
                        line && anchor?.file === file && anchor.side === side && line >= start && line <= end
                      )}
                      onClick={(e) => {
                        if (!e.shiftKey || anchor?.file !== file || anchor.side !== side)
                          setAnchor({ file, side, line })
                        setExtent(line)
                      }}>
                      {line}
                    </button>
                  )
                })}
                <code className="whitespace-pre px-2">{text}</code>
              </div>
            ))}
          </div>
        </details>
      ))}
    </>
  )
}
