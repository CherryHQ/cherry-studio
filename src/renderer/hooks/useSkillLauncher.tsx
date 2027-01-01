import { createContext, type PropsWithChildren, use, useCallback, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ConfirmDialog } from '@cherrystudio/ui'
import { dataApiService } from '@data/DataApiService'
import { loggerService } from '@logger'
import { useMutation } from '@renderer/data/hooks/useDataApi'
import { ipcApi } from '@renderer/ipc'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import { runWithCherryAssistant } from '@renderer/services/runWithCherryAssistant'
import { toast } from '@renderer/services/toast'
import type { InstalledSkill } from '@shared/data/types/agent'

const logger = loggerService.withContext('SkillLauncher')

type LaunchSkill = (skill: InstalledSkill) => Promise<void>

type PendingLaunch = {
  skill: InstalledSkill
  disabledPlugin?: { id: string; name: string }
}

const SkillLauncherContext = createContext<LaunchSkill | null>(null)

export function SkillLauncherProvider({ children }: PropsWithChildren) {
  const { t } = useTranslation()
  const { trigger: enableSkill } = useMutation('PATCH', '/skills/:skillId', {
    refresh: ['/skills', '/skills/*']
  })
  const [pendingLaunch, setPendingLaunch] = useState<PendingLaunch | null>(null)
  const launchRequest = useRef(0)
  const [isLaunching, setIsLaunching] = useState(false)

  const createSessionAndOpen = useCallback(async (skill: InstalledSkill) => {
    setIsLaunching(true)
    try {
      await runWithCherryAssistant(async () => {
        const { sessionId } = await ipcApi.request('ai.agent.skill_session.create', { skillId: skill.id })
        openRoute('/app/agents', { intent: 'skill', sessionId, skillId: skill.id })
      })
    } finally {
      setIsLaunching(false)
    }
  }, [])

  const launchSkill = useCallback<LaunchSkill>(
    async (skill) => {
      const request = ++launchRequest.current
      try {
        if (!skill.isGlobalEnabled) {
          const plugin = skill.sourcePluginId
            ? await ipcApi.request('plugin.get', { pluginId: skill.sourcePluginId })
            : null
          if (request !== launchRequest.current) return
          const disabledPlugin =
            plugin?.installState === 'installed-disabled'
              ? { id: plugin.id, name: plugin.display.displayName || plugin.id }
              : undefined
          setPendingLaunch({ skill, disabledPlugin })
          return
        }
        await createSessionAndOpen(skill)
      } catch (error) {
        if (request !== launchRequest.current) return
        logger.error('Failed to launch Skill in Cherry Assistant', error as Error, { skillId: skill.id })
        toast.error(t('settings.skills.launchFailed', { name: skill.name }))
      }
    },
    [createSessionAndOpen, t]
  )

  const confirmLaunch = useCallback(async () => {
    if (!pendingLaunch) return
    const { skill, disabledPlugin } = pendingLaunch

    setIsLaunching(true)
    try {
      let current = skill
      if (disabledPlugin) {
        const pluginId = disabledPlugin.id
        const updated = await ipcApi.request('plugin.set_enabled', { pluginId, enabled: true })
        if (updated.installState !== 'installed-enabled') throw new Error('Plugin is still disabled')
        uiPluginRegistry.enablePlugin(pluginId)
        // The parent switch preserves each component's preference. Only enable this Skill if it still needs it.
        current = await dataApiService.get(`/skills/${skill.id}`)
      }
      if (!current.isGlobalEnabled) {
        current = await enableSkill({ params: { skillId: skill.id }, body: { isGlobalEnabled: true } })
        if (!current.isGlobalEnabled) throw new Error('Skill is still globally disabled')
      }
      setPendingLaunch(null)
      await createSessionAndOpen(current)
    } catch (error) {
      logger.error('Failed to enable and launch Skill', error as Error, { skillId: skill.id })
      toast.error(t('settings.skills.launchFailed', { name: skill.name }))
    } finally {
      setIsLaunching(false)
    }
  }, [createSessionAndOpen, enableSkill, pendingLaunch, t])

  return (
    <SkillLauncherContext value={launchSkill}>
      {children}
      <ConfirmDialog
        open={Boolean(pendingLaunch)}
        onOpenChange={(open) => {
          if (!open && !isLaunching) setPendingLaunch(null)
        }}
        title={t('settings.skills.enableToTry.title')}
        description={
          pendingLaunch?.disabledPlugin
            ? t('settings.skills.enableToTry.pluginDescription', {
                name: pendingLaunch.skill.name,
                plugin: pendingLaunch.disabledPlugin.name
              })
            : t('settings.skills.enableToTry.description', { name: pendingLaunch?.skill.name ?? '' })
        }
        confirmText={t('settings.skills.enableToTry.confirm')}
        cancelText={t('common.cancel')}
        confirmLoading={isLaunching}
        onConfirm={confirmLaunch}
      />
    </SkillLauncherContext>
  )
}

export function useSkillLauncher(): LaunchSkill {
  const launchSkill = use(SkillLauncherContext)
  if (!launchSkill) throw new Error('useSkillLauncher must be used within SkillLauncherProvider')
  return launchSkill
}
