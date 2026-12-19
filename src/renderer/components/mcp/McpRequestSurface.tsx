import { type ComponentProps, type ReactNode, useLayoutEffect, useRef, useState } from 'react'

import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@cherrystudio/ui'
import { DecisionDock } from '@renderer/components/composer/variants/shared/DecisionDock'
import { McpLogo } from '@renderer/components/icons/SvgIcon'

import { type ElicitationRequestedSchema, getElicitationChoices } from './McpElicitationFields'

// Keep optional, choice and typed fields in the schema form with their original controls.
export function getMcpTextInput(
  schema: ElicitationRequestedSchema | undefined,
  form: string,
  values: Record<string, unknown>,
  onChange: (name: string, value: string) => void
): { description?: string; props: ComponentProps<'textarea'> } | undefined {
  const fields = Object.entries(schema?.properties ?? {})
  if (fields.length !== 1) return
  const [name, field] = fields[0]
  if (field.type !== 'string' || field.format || getElicitationChoices(field) || !schema?.required?.includes(name))
    return
  const label = field.title || name
  return {
    description: field.description,
    props: {
      form,
      required: true,
      'aria-label': label,
      placeholder: label,
      minLength: field.minLength,
      maxLength: field.maxLength,
      value: String(values[name] ?? ''),
      onChange: (event) => onChange(name, event.currentTarget.value),
      onKeyDown: (event) => {
        if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
        event.preventDefault()
        if (event.currentTarget.value.trim()) event.currentTarget.form?.requestSubmit()
      }
    }
  }
}

export function findInvalidFormControl(form: HTMLFormElement | null) {
  if (!form || form.checkValidity()) return null
  // The composer textarea is associated by form ID and lives outside the form.
  for (const control of Array.from(form.elements)) {
    if (
      (control instanceof HTMLInputElement ||
        control instanceof HTMLTextAreaElement ||
        control instanceof HTMLSelectElement) &&
      control.willValidate &&
      !control.validity.valid
    )
      return control
  }
  return null
}

function focusControl(target: HTMLElement) {
  if (!target.isConnected) return
  target.focus()
  target.scrollIntoView?.({ block: 'nearest' })
}

export function useMcpRequestCollapse() {
  const [collapsed, setCollapsed] = useState(false)
  const pendingFocus = useRef<HTMLElement | null>(null)

  useLayoutEffect(() => {
    if (collapsed || !pendingFocus.current) return
    const target = pendingFocus.current
    pendingFocus.current = null
    focusControl(target)
  }, [collapsed])

  const revealAndFocus = (target: HTMLElement) => {
    if (!collapsed) return focusControl(target)
    pendingFocus.current = target
    setCollapsed(false)
  }

  return { collapsed, setCollapsed, revealAndFocus }
}

interface Props {
  collapsed?: boolean
  onCollapsedChange?: (collapsed: boolean) => void
  input?: ComponentProps<'textarea'>
  inline?: boolean
  serverName: string
  toolName?: string
  title: string
  description?: string
  children: ReactNode
  actions: ReactNode
  onClose: () => void
}

export function McpRequestSurface({
  inline,
  collapsed,
  onCollapsedChange,
  input,
  serverName,
  toolName,
  title,
  description,
  children,
  actions,
  onClose
}: Props) {
  const source = (
    <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
      <McpLogo width={14} height={14} aria-hidden />
      <span className="truncate">{serverName}</span>
      {toolName && (
        <>
          <span aria-hidden>·</span>
          <span className="truncate">{toolName}</span>
        </>
      )}
    </div>
  )
  if (inline)
    return (
      <section
        className="pointer-events-auto relative mx-4.5 mb-4.5 min-w-0"
        aria-label={title}
        data-composer-viewport-inset-target="">
        <DecisionDock
          collapsed={collapsed}
          onCollapsedChange={onCollapsedChange}
          title={source}
          actions={actions}
          input={input}>
          <div className="space-y-2">
            <h2 className="break-words text-sm font-medium">{title}</h2>
            {description && <p className="text-xs text-muted-foreground">{description}</p>}
            {children}
          </div>
        </DecisionDock>
      </section>
    )
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader className="gap-2">
          {source}
          <DialogTitle className="text-base leading-snug">{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        {children}
        <DialogFooter>{actions}</DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
