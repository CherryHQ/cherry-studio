import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { TooltipProvider } from '@cherrystudio/ui'
import SidebarShortcutIcon from '@renderer/components/icons/SidebarShortcutIcon'
import { useSidebarShortcuts } from '@renderer/hooks/useSidebarShortcuts'
import { createSidebarShortcutTarget, SIDEBAR_SHORTCUT_PROVIDER_IDS } from '@renderer/utils/sidebar'
import { CodeCli } from '@shared/types/codeCli'

import { LocalAgentCliConfig } from './components/LocalAgentCliConfig'
import { LocalAgentDetails, LocalAgentDirectory } from './components/LocalAgentDirectory'
import { ManagedLocalAgentDetails } from './components/ManagedLocalAgentDetails'
import type { OpenClawStartupError } from './hooks/useOpenClawGatewayController'

export default function LocalAgentsPage({ routePath }: { routePath?: '/app/local-agents' }) {
  const { t } = useTranslation()
  const { isPinned, setPinned } = useSidebarShortcuts()
  const openClawStartupErrorState = useState<OpenClawStartupError | null>(null)
  return (
    <TooltipProvider delayDuration={800}>
      <LocalAgentDirectory
        routePath={routePath}
        getRowMenuItems={(id, tool, name) => {
          const target = createSidebarShortcutTarget(
            tool ? SIDEBAR_SHORTCUT_PROVIDER_IDS.CODE_CLI : SIDEBAR_SHORTCUT_PROVIDER_IDS.LOCAL_AGENT,
            tool ?? id
          )
          const pinned = isPinned(target)
          return [
            {
              type: 'command',
              id: `code-cli.toggle-sidebar.${id}`,
              label: t(pinned ? 'miniApp.remove_from_sidebar' : 'miniApp.add_to_sidebar'),
              icon: <SidebarShortcutIcon size={14} pinned={pinned} />,
              run: () => setPinned(target, !pinned, name)
            }
          ]
        }}
        renderCliConfig={(tool, onDirtyChange) => (
          <LocalAgentCliConfig key={tool} tool={tool} onDirtyChange={onDirtyChange} />
        )}
        renderDetails={(props) =>
          props.preset?.id === 'deepseek-harness' || props.preset?.id === 'openclaw' ? (
            <ManagedLocalAgentDetails
              key={props.preset.id}
              {...props}
              openClawStartupErrorState={openClawStartupErrorState}
              tool={props.preset.id === 'openclaw' ? CodeCli.OPENCLAW : CodeCli.DEEPSEEK_HARNESS}
            />
          ) : (
            <LocalAgentDetails key={props.preset?.id ?? props.agent?.id ?? 'custom-new'} {...props} />
          )
        }
      />
    </TooltipProvider>
  )
}
