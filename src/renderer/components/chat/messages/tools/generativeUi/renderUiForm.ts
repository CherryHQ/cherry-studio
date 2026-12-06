import { createContext, use } from 'react'

import type { RenderUiField } from '@shared/ai/renderUi'

export interface RenderUiForm {
  /** False while the UI streams, a reply is generating, or the list cannot send. */
  enabled: boolean
  fields: ReadonlyMap<string, RenderUiField>
  send: (text: string) => void
}

export const RenderUiFormContext = createContext<RenderUiForm>({ enabled: false, fields: new Map(), send: () => {} })

export function useRenderUiForm(): RenderUiForm {
  return use(RenderUiFormContext)
}

/** json-render addresses state by JSON Pointer, so names are escaped per RFC 6901. */
export function fieldStatePath(name: string): string {
  return `/${name.replaceAll('~', '~0').replaceAll('/', '~1')}`
}

/** The text a field contributes to a Button message; undefined when empty. */
export function formatFieldValue(value: unknown): string | undefined {
  if (Array.isArray(value)) return value.length > 0 ? value.join(', ') : undefined
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}
