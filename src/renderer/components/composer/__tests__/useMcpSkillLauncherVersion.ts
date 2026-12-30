import { useEffect } from 'react'

import { useQuickPanelSession } from '@renderer/components/QuickPanel'
import { useMcpSkills } from '@renderer/hooks/useMcpSkills'

import { useComposerToolDispatch, useComposerToolLauncherVersion } from '../ComposerToolRuntime'
import { ComposerPanelSymbol } from '../quickPanel'

export function useMcpSkillLauncherVersion() {
  const { toolsRegistry } = useComposerToolDispatch()
  const version = useComposerToolLauncherVersion()
  const { isVisible, symbol } = useQuickPanelSession()
  const catalogs = useMcpSkills(['server'], isVisible && symbol === ComposerPanelSymbol.Root)

  // AgentComposer registers new launchers when showing or hiding the cached skill catalog.
  useEffect(
    () =>
      toolsRegistry.registerLaunchers(
        'agent-skills',
        catalogs.map(({ serverId }) => ({
          id: serverId,
          label: serverId,
          kind: 'command',
          icon: 'skill',
          sources: ['root-panel']
        }))
      ),
    [toolsRegistry, catalogs]
  )

  return version
}
