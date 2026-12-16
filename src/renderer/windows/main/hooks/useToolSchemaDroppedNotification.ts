import { useTranslation } from 'react-i18next'

import { useIpcOn } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'

/**
 * Surface a dropped native-Gemini tool schema as a toast.
 *
 * `toolSchemaCompatibility` drops tools whose reachable `$ref` the Google adapter cannot
 * resolve (issue #27505) rather than failing the whole turn; main emits
 * `ai.tool_schema.dropped` to the main window only (`broadcastToType(WindowType.Main)`).
 * Main-only IPC->toast subscriber, twin of `useTopicNamingErrorNotification` — mounted
 * once from `MainWindowRuntime`.
 */
export function useToolSchemaDroppedNotification(): void {
  const { t } = useTranslation()

  useIpcOn('ai.tool_schema.dropped', ({ toolNames }) => {
    // Sticky key: a multi-step tool loop re-emits the same degradation, and one toast must
    // replace it in place instead of stacking a new one per step.
    toast.warning({
      key: 'tool-schema-dropped',
      title: t('chat.tools.schema_dropped_title'),
      description: t('chat.tools.schema_dropped_description', { tools: toolNames.join(', ') })
    })
  })
}
