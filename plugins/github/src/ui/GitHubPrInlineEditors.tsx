import { Pencil } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { Button, Input, Textarea, Tooltip } from '@cherrystudio/ui'

type TranslateFn = (key: string, vars?: Record<string, unknown>) => string

export function EditButton({ label, onClick }: { readonly label: string; readonly onClick: () => void }) {
  return (
    <Tooltip content={label} asChild>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={label}
        onClick={onClick}
        className="size-5 text-muted-foreground opacity-0 group-hover:opacity-100 hover:text-foreground focus-visible:opacity-100">
        <Pencil className="size-3" />
      </Button>
    </Tooltip>
  )
}

function isImeComposing(event: React.KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229
}

export function InlineTitleEditor({
  value,
  saving,
  onSave,
  onCancel,
  ariaLabel,
  t
}: {
  readonly value: string
  readonly saving: boolean
  readonly onSave: (next: string) => void
  readonly onCancel: () => void
  readonly ariaLabel: string
  readonly t: TranslateFn
}) {
  const [draft, setDraft] = useState(value)
  const save = () => {
    const next = draft.trim()
    if (!next || next === value) onCancel()
    else onSave(next)
  }
  return (
    <div className="space-y-2">
      <Input
        autoFocus
        aria-label={ariaLabel}
        disabled={saving}
        value={draft}
        className="h-8 text-sm"
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (isImeComposing(e)) return
          if (e.key === 'Enter') {
            e.preventDefault()
            save()
          } else if (e.key === 'Escape') {
            e.preventDefault()
            onCancel()
          }
        }}
      />
      <div className="flex justify-end gap-1.5">
        <Button type="button" size="sm" variant="ghost" className="h-7 text-xs" disabled={saving} onClick={onCancel}>
          {t('pr.edit.cancel')}
        </Button>
        <Button type="button" size="sm" className="h-7 text-xs" disabled={saving || !draft.trim()} onClick={save}>
          {saving ? t('pr.edit.saving') : t('pr.edit.save')}
        </Button>
      </div>
    </div>
  )
}

export function InlineMarkdownEditor({
  value,
  saving,
  onSave,
  onCancel,
  ariaLabel,
  placeholder,
  allowEmpty = false,
  t
}: {
  readonly value: string
  readonly saving: boolean
  readonly onSave: (next: string) => void
  readonly onCancel: () => void
  readonly ariaLabel: string
  readonly placeholder?: string
  readonly allowEmpty?: boolean
  readonly t: TranslateFn
}) {
  const [draft, setDraft] = useState(value)
  const ref = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }, [])
  const canSave = !saving && draft !== value && (allowEmpty || draft.trim().length > 0)
  return (
    <div className="space-y-2">
      <Textarea.Input
        ref={ref}
        rows={Math.min(16, Math.max(4, draft.split('\n').length + 1))}
        aria-label={ariaLabel}
        placeholder={placeholder}
        disabled={saving}
        value={draft}
        className="font-mono text-xs"
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (isImeComposing(e)) return
          if (e.key === 'Escape') {
            e.preventDefault()
            onCancel()
          } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && canSave) {
            e.preventDefault()
            onSave(draft)
          }
        }}
      />
      <div className="flex justify-end gap-1.5">
        <Button type="button" size="sm" variant="ghost" className="h-7 text-xs" disabled={saving} onClick={onCancel}>
          {t('pr.edit.cancel')}
        </Button>
        <Button type="button" size="sm" className="h-7 text-xs" disabled={!canSave} onClick={() => onSave(draft)}>
          {saving ? t('pr.edit.saving') : t('pr.edit.save')}
        </Button>
      </div>
    </div>
  )
}
