import type { OutputFor } from '@shared/ipc/types'
export type CodeStyleVarious = 'auto' | string

export type AppInfo = OutputFor<'app.get_info'>
export type EditorView = 'preview' | 'source' | 'read'
