import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { usePreference } from '@data/hooks/usePreference'
import { preferenceService } from '@data/PreferenceService'
import { AgentTerminalDialog } from '@renderer/components/localAgent/AgentTerminalDialog'
import { useAvailableTerminals } from '@renderer/hooks/agent/useAvailableTerminals'
import { ipcApi } from '@renderer/ipc'
import type { InlineErrorDetailInput } from '@renderer/services/AppErrorDetailService'
import { toast } from '@renderer/services/toast'
import { getErrorMessage } from '@renderer/utils/error'
import { getLocalAgentCliToolId, type LocalAgentPreset } from '@shared/ai/localAgent'
import type { CodeCliConfigs, CodeCliWorkspace } from '@shared/data/preference/preferenceTypes'
import { AbsoluteFilePathSchema } from '@shared/types/file'

const workspacePreferences = {
  configs: 'feature.code_cli.configs',
  workspace: 'feature.code_cli.workspace'
} as const

/** `failure` is shown inside the dialog, which stays open for a retry; omit it when nothing failed (e.g. cancelled). */
export type TerminalLaunchOutcome = { ok: true } | { ok: false; failure?: InlineErrorDetailInput }

function resolveWorkspace(configs: CodeCliConfigs, key: string, workspace: CodeCliWorkspace) {
  if (workspace.directoryHistory !== undefined) {
    return { directory: workspace.directory, directoryHistory: workspace.directoryHistory }
  }

  const legacy = [configs[key], ...Object.values(configs)].filter((config) => config !== undefined)
  return {
    directory: legacy.find((config) => config.directory)?.directory,
    directoryHistory: [
      ...new Set(
        legacy.flatMap(({ directory, directoryHistory }) => directoryHistory ?? (directory ? [directory] : []))
      )
    ]
  }
}

export function LocalAgentTerminalDialog({
  open,
  preset,
  name,
  onClose,
  onLaunch
}: {
  open: boolean
  preset: LocalAgentPreset
  name: string
  onClose: () => void
  onLaunch: (options: { directory: string; terminal?: string }) => Promise<TerminalLaunchOutcome>
}) {
  const { t } = useTranslation()
  const [configs] = usePreference('feature.code_cli.configs')
  const [workspace, setWorkspace] = usePreference('feature.code_cli.workspace')
  const key = getLocalAgentCliToolId(preset.id) ?? preset.id
  const saved = configs[key]
  const terminals = useAvailableTerminals(open)
  const [chosenDirectory, setDirectory] = useState<string>()
  const [chosenTerminal, setTerminal] = useState<string>()
  const [launching, setLaunching] = useState(false)
  const [failure, setFailure] = useState<InlineErrorDetailInput | null>(null)
  const shared = resolveWorkspace(configs, key, workspace)
  const directory = chosenDirectory ?? shared.directory
  const terminal = chosenTerminal ?? saved?.terminal ?? terminals[0]?.id
  const close = () => {
    setDirectory(undefined)
    setTerminal(undefined)
    setFailure(null)
    onClose()
  }
  const selectFolder = async () => {
    try {
      const selected = await ipcApi.request('file.select_folder', {
        defaultPath: AbsoluteFilePathSchema.safeParse(directory).data
      })
      if (selected) setDirectory(selected)
    } catch (error) {
      toast.error(getErrorMessage(error))
    }
  }
  const launch = async () => {
    if (!directory || launching) return
    setLaunching(true)
    setFailure(null)
    try {
      const latest = await preferenceService.getMultiple(workspacePreferences)
      const { directoryHistory } = resolveWorkspace(latest.configs, key, latest.workspace)
      await preferenceService.setMultiple({
        'feature.code_cli.configs': {
          ...latest.configs,
          [key]: { providers: {}, current: null, ...latest.configs[key], terminal }
        },
        'feature.code_cli.workspace': {
          directory,
          directoryHistory: [directory, ...directoryHistory.filter((path) => path !== directory)]
        }
      })
      const outcome = await onLaunch({ directory, terminal })
      if (outcome.ok) close()
      else if (outcome.failure) setFailure(outcome.failure)
    } catch (error) {
      setFailure({
        error,
        message: t('code.launch.error'),
        source: 'local_agents',
        operation: 'local_agent.save_workspace'
      })
    } finally {
      setLaunching(false)
    }
  }
  const removeDirectory = async (path: string) => {
    try {
      const latest = await preferenceService.getMultiple(workspacePreferences)
      const shared = resolveWorkspace(latest.configs, key, latest.workspace)
      await setWorkspace({
        ...shared,
        directoryHistory: shared.directoryHistory.filter((entry) => entry !== path)
      })
    } catch (error) {
      toast.error(getErrorMessage(error))
    }
  }
  return (
    <AgentTerminalDialog
      open={open}
      toolName={name}
      directory={directory}
      directoryHistory={shared.directoryHistory}
      onSelectDirectory={setDirectory}
      onRemoveDirectory={(path) => void removeDirectory(path)}
      terminals={terminals}
      selectedTerminal={terminal}
      launching={launching}
      failure={failure}
      onClose={close}
      onSelectFolder={() => void selectFolder()}
      onSelectTerminal={setTerminal}
      onLaunch={() => void launch()}
    />
  )
}
