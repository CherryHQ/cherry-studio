export type MessageMenuBarButtonId =
  | 'user-edit'
  | 'user-fork-session'
  | 'copy'
  | 'read-aloud'
  | 'assistant-regenerate'
  | 'assistant-mention-model'
  | 'translate'
  | 'useful'
  | 'notes'
  | 'delete'
  | 'more-menu'

export const DEFAULT_MESSAGE_MENUBAR_BUTTON_IDS: MessageMenuBarButtonId[] = [
  'copy',
  'read-aloud',
  'user-edit',
  'user-fork-session',
  'assistant-regenerate',
  'assistant-mention-model',
  'translate',
  'useful',
  'notes',
  'delete',
  'more-menu'
]

export const STREAMING_DISABLED_BUTTON_IDS: ReadonlySet<MessageMenuBarButtonId> = new Set([
  'user-edit',
  'read-aloud',
  'delete',
  'assistant-regenerate'
])
