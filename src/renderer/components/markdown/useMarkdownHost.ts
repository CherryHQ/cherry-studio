import { createContext, use } from 'react'

import type { FileLocation } from '@renderer/types/fileLocation'

export interface MarkdownHost {
  /** Owning surface renders relative image destinations; returns input for non-relative sources, null if resolution fails. */
  resolveImageSrc?: (src: string) => string | null
  readLocalImage?: (src: string) => Promise<{ data: Uint8Array; mimeType: string } | null>
  openExternalUrl?: (url: string) => void | Promise<void>
  copyRichContent?: (
    content: { plainText: string; html: string },
    options?: { successMessage?: string }
  ) => void | Promise<void>
  exportTableAsExcel?: (data: string[][]) => boolean | Promise<boolean>
  notifySuccess?: (message: string) => void
  notifyError?: (message: string) => void
  /** Opens a schemeless Markdown link as a local file in the owning surface. */
  openFilePath?: (path: string, location?: FileLocation) => void | Promise<void>
}

export const MarkdownHostContext = createContext<MarkdownHost | null>(null)

export function useMarkdownHost(): MarkdownHost {
  return use(MarkdownHostContext) ?? {}
}
