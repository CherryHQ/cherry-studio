import agentsIcon from '@renderer/assets/images/apps/launchpad-agents.svg'
import apiGatewayIcon from '@renderer/assets/images/apps/launchpad-api-gateway.svg'
import archiveIcon from '@renderer/assets/images/apps/launchpad-archive.svg'
import assistantsIcon from '@renderer/assets/images/apps/launchpad-assistants.svg'
import codeToolsIcon from '@renderer/assets/images/apps/launchpad-code-tools.svg'
import filesIcon from '@renderer/assets/images/apps/launchpad-files.svg'
import knowledgeIcon from '@renderer/assets/images/apps/launchpad-knowledge.svg'
import marketplaceIcon from '@renderer/assets/images/apps/launchpad-marketplace.svg'
import miniAppIcon from '@renderer/assets/images/apps/launchpad-mini-app.svg'
import notesIcon from '@renderer/assets/images/apps/launchpad-notes.svg'
import paintingsIcon from '@renderer/assets/images/apps/launchpad-paintings.svg'
import phoneRemoteIcon from '@renderer/assets/images/apps/launchpad-phone-remote.svg'
import scheduledTasksIcon from '@renderer/assets/images/apps/launchpad-scheduled-tasks.svg'
import translateIcon from '@renderer/assets/images/apps/launchpad-translate.svg'
import type { SidebarAppId } from '@renderer/utils/sidebar'

export const LAUNCHPAD_APP_ICONS: Record<SidebarAppId, string | undefined> = {
  marketplace: marketplaceIcon,
  scheduled_tasks: scheduledTasksIcon,
  assistants: assistantsIcon,
  agents: agentsIcon,
  personal_assistant: undefined,
  projects: undefined,
  paintings: paintingsIcon,
  translate: translateIcon,
  mini_app: miniAppIcon,
  knowledge: knowledgeIcon,
  files: filesIcon,
  code_tools: codeToolsIcon,
  notes: notesIcon,
  api_gateway: apiGatewayIcon,
  phone_remote: phoneRemoteIcon,
  archive: archiveIcon
}
