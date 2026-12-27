import { useTranslation } from 'react-i18next'

import { TooltipProvider } from '@cherrystudio/ui'
import SidebarShortcutIcon from '@renderer/components/icons/SidebarShortcutIcon'
import { useSidebarShortcuts } from '@renderer/hooks/useSidebarShortcuts'
import { createSidebarShortcutTarget, SIDEBAR_SHORTCUT_PROVIDER_IDS } from '@renderer/utils/sidebar'
import { CodeCli } from '@shared/types/codeCli'

import { LocalAgentCliConfig } from './components/LocalAgentCliConfig'
import { LocalAgentDetails, LocalAgentDirectory } from './components/LocalAgentDirectory'
import { ManagedLocalAgentDetails } from './components/ManagedLocalAgentDetails'

export default function LocalAgentsPage({ routePath }: { routePath?: '/app/local-agents' }) {
  const { t } = useTranslation()
  const { isPinned, setPinned } = useSidebarShortcuts()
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
        renderCliConfig={(tool, agent) => (
          <LocalAgentCliConfig key={agent?.localRuntime?.providerId ?? tool} tool={tool} agent={agent} />
        )}
        renderDetails={(props) =>
          !props.secondary &&
          !props.agent?.localRuntime?.executableOverride &&
          !props.agent?.localRuntime?.env.DSH_HOME &&
          !props.agent?.localRuntime?.env.OPENCLAW_STATE_DIR &&
          !props.agent?.localRuntime?.env.OPENCLAW_CONFIG_PATH &&
          !props.agent?.localRuntime?.env.OPENCLAW_GATEWAY_URL &&
          (props.preset?.id === 'deepseek-harness' || props.preset?.id === 'openclaw') ? (
            <ManagedLocalAgentDetails
              key={props.agent?.id ?? props.preset.id}
              {...props}
              tool={props.preset.id === 'openclaw' ? CodeCli.OPENCLAW : CodeCli.DEEPSEEK_HARNESS}
            />
          ) : (
            <LocalAgentDetails key={props.agent?.id ?? props.preset?.id ?? 'custom-new'} {...props} />
          )
        }
      />
    </TooltipProvider>
  )
}
