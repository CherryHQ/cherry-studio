import { useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import type { ComposerSessionSettings } from '@renderer/components/composer/tools/types'
import { useDataChange, useMutation, useQuery } from '@renderer/data/hooks/useDataApi'
import { toast } from '@renderer/services/toast'
import type { PaSettings, UpdatePaSettings } from '@shared/data/api/schemas/paSettings'

const emptySkills: PaSettings['skills'] = []
const emptyServers: string[] = []

export function useSharedAssistantSettings() {
  const query = useQuery('/pa/settings', {
    swrOptions: { revalidateOnMount: true, keepPreviousData: false }
  })
  useDataChange(['/pa/settings', '/skills', '/mcp-servers'], () => void query.refetch())
  return query
}

export function usePaComposerSettings() {
  const { t } = useTranslation()
  const { data, error, mutate, refetch } = useSharedAssistantSettings()
  const { trigger, isLoading } = useMutation('PATCH', '/pa/settings')
  const disabled = !data || !!error || isLoading
  const save = useCallback(
    async (body: UpdatePaSettings) => {
      if (disabled) return
      const saved = await trigger({ body })
      await mutate(saved, { revalidate: false })
    },
    [disabled, mutate, trigger]
  )
  const settings = useMemo<ComposerSessionSettings>(
    () => ({
      permissionMode: data?.permissionMode ?? 'default',
      disabled,
      onPermissionModeChange: (permissionMode) => {
        void save({ permissionMode }).catch(() => toast.error(t('personal_assistant.shared_settings.save_error')))
      },
      onMcpServerIdsChange: (mcps) => save({ mcps })
    }),
    [data?.permissionMode, disabled, save, t]
  )

  return {
    settings,
    mcpServerIds: data?.mcps ?? emptyServers,
    skills: data?.skills ?? emptySkills,
    skillsPending: !data || !!error,
    refreshSkills: refetch
  }
}
