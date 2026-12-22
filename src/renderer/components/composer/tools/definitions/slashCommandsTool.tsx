import {
  BookOpen,
  CalendarClock,
  ClipboardList,
  Command,
  Globe,
  Lightbulb,
  type LucideIcon,
  MessageSquarePlus,
  MessagesSquare,
  Network,
  Settings2,
  Shrink,
  Target,
  ToolCase,
  UsersRound,
  Workflow,
  Zap
} from 'lucide-react'

import { getQuickPanelSearchAliases } from '@renderer/components/composer/quickPanel'
import { createComposerSkillCommandToken } from '@renderer/components/composer/tokens'
import type { ComposerToolLauncher } from '@renderer/components/composer/toolLauncher'
import { defineTool, TopicType } from '@renderer/components/composer/tools/types'
import { type QuickPanelInputAdapter } from '@renderer/components/QuickPanel'
import { findLocalPlanModeOption } from '@renderer/utils/agent/localAgentLabels'

import { getBuiltinSlashCommands } from './agentSlashCommands'
import { getLocalAgentSlashCommandUi, type LocalAgentSlashCommandIcon } from './localAgentSlashCommandPresentations'

const SLASH_COMMAND_DESCRIPTION_KEYS: Record<string, string> = {
  '/clear': 'chat.input.slash_commands.commands.clear',
  '/compact': 'chat.input.slash_commands.commands.compact',
  '/context': 'chat.input.slash_commands.commands.context',
  '/goal': 'chat.input.slash_commands.commands.goal',
  '/insights': 'chat.input.slash_commands.commands.insights',
  '/list-agents': 'chat.input.slash_commands.commands.list_agents',
  '/plan': 'chat.input.slash_commands.commands.plan',
  '/recap': 'chat.input.slash_commands.commands.recap',
  '/security-review': 'chat.input.slash_commands.commands.security_review',
  '/team-onboarding': 'chat.input.slash_commands.commands.team_onboarding',
  '/usage': 'chat.input.slash_commands.commands.usage'
}

const PLAN_COMMAND_PRESENTATION = {
  title: 'chat.input.slash_commands.commands.plan_title',
  description: SLASH_COMMAND_DESCRIPTION_KEYS['/plan'],
  icon: ClipboardList
}

const SLASH_COMMAND_ICONS = {
  'book-open': BookOpen,
  'calendar-clock': CalendarClock,
  'clipboard-list': ClipboardList,
  globe: Globe,
  lightbulb: Lightbulb,
  'message-square-plus': MessageSquarePlus,
  'messages-square': MessagesSquare,
  network: Network,
  'settings-2': Settings2,
  shrink: Shrink,
  target: Target,
  'users-round': UsersRound,
  workflow: Workflow,
  zap: Zap
} as const satisfies Record<LocalAgentSlashCommandIcon, LucideIcon>

export function getBuiltinSlashCommandDescriptionKey(command: string): string | undefined {
  return SLASH_COMMAND_DESCRIPTION_KEYS[command]
}

/**
 * Helper function to insert slash command through the composer adapter.
 * @param command - The command to insert (e.g., "/clear")
 */
export const insertSlashCommand = (
  command: string,
  onTextChange: (updater: (prev: string) => string) => void,
  inputAdapter?: QuickPanelInputAdapter
) => {
  if (inputAdapter) {
    inputAdapter.insertText(`${command} `)
    inputAdapter.focus()
    return
  }

  onTextChange((prev: string) => {
    const separator = prev.length > 0 && !/\s$/.test(prev) ? ' ' : ''
    return `${prev}${separator}${command} `
  })
}

/**
 * Slash Commands Tool
 *
 * Integrates Agent Session slash commands into the Inputbar.
 * Provides both a button UI and Composer menu integration.
 * Only visible in Agent Session (TopicType.Session).
 *
 * Menu structure:
 * - "/" root suggestion: each slash command is a flat root-panel row (no submenu).
 */
const slashCommandsTool = defineTool({
  key: 'slash_commands',
  label: (t) => t('chat.input.slash_commands.title'),

  // Only visible in Agent Session
  visibleInScopes: [TopicType.Session],

  dependencies: {
    actions: ['onTextChange'] as const
  },

  composer: {
    menuItems: {
      createItems: (context) => {
        const { session, actions, t } = context
        const slashCommandsLabel = t('chat.input.slash_commands.title')
        const slashCommandUi = getLocalAgentSlashCommandUi(session?.localPermission?.presetId)
        const hidePlanInRoot =
          slashCommandUi?.hidePlanWhenModeTogglePresent === true &&
          Boolean(findLocalPlanModeOption(session?.localPermission?.mode))
        // Prefer the live SDK catalog for this session (custom commands included); fall back to the
        // static builtin list before the runtime has reported one (e.g. first paint, no run yet).
        const liveCommands = session?.slashCommands?.length ? session.slashCommands : undefined
        const slashCommands: NonNullable<typeof liveCommands> =
          liveCommands ?? getBuiltinSlashCommands(session?.agentType)

        if (slashCommands.length === 0) {
          return []
        }

        // Goal is a mode entry; other slash commands remain trailing root suggestions.
        const commandLaunchers: ComposerToolLauncher[] = slashCommands.map((cmd, index) => {
          const isBuiltin = !liveCommands || cmd.builtin === true
          const isGoal = cmd.command === '/goal' && isBuiltin
          const isPlan = cmd.command === '/plan' && !cmd.skill && cmd.builtin !== false
          const presetPresentation = cmd.builtin !== false ? slashCommandUi?.presentations?.[cmd.command] : undefined
          const presentation = presetPresentation
            ? {
                title: presetPresentation.titleKey,
                description: presetPresentation.descriptionKey,
                icon: SLASH_COMMAND_ICONS[presetPresentation.icon]
              }
            : isPlan
              ? PLAN_COMMAND_PRESENTATION
              : undefined
          // Keep the native command available for typed completion alongside the dedicated mode toggle.
          const completionOnly = hidePlanInRoot && cmd.builtin !== false && cmd.command === '/plan'
          const descriptionKey =
            presentation?.description ??
            (isBuiltin && session?.agentType !== 'local'
              ? getBuiltinSlashCommandDescriptionKey(cmd.command)
              : undefined)
          const name = cmd.command.replace(/^\//, '')
          const skillToken = cmd.skill ? createComposerSkillCommandToken(cmd.command, cmd.description) : undefined
          const label = skillToken
            ? cmd.command
            : isGoal
              ? t('agent.input.goal_mode.title')
              : presentation
                ? t(presentation.title, name)
                : name
          const Icon = skillToken ? ToolCase : (presentation?.icon ?? (isGoal ? Target : Command))

          return {
            id: `slash-command:${cmd.command}`,
            kind: 'command' as const,
            sources: isGoal ? ['popover', 'root-panel'] : completionOnly ? [] : ['root-panel'],
            rootPanelPlacement: isGoal ? undefined : 'trailing',
            order: isGoal ? 79.5 : 20 + (index + 1) / 100,
            label,
            description: descriptionKey ? t(descriptionKey, cmd.description || '') : cmd.description || '',
            searchAliases: [
              slashCommandsLabel,
              cmd.command,
              ...(name === label ? [] : [name]),
              ...(skillToken && cmd.rawDescription && cmd.rawDescription !== cmd.description
                ? [cmd.rawDescription]
                : []),
              ...(skillToken && skillToken.label !== name ? [skillToken.label] : []),
              ...(descriptionKey ? getQuickPanelSearchAliases(t, descriptionKey) : [])
            ],
            icon: <Icon size={16} />,
            action: ({ inputAdapter }) => {
              if (skillToken && inputAdapter?.insertToken) {
                inputAdapter.insertToken(skillToken)
                inputAdapter.focus()
                return
              }
              if (isGoal) {
                if (inputAdapter) {
                  if (!/^\/goal(?:\s|$)/.test(inputAdapter.getText())) {
                    inputAdapter.insertText('/goal ', { position: 'start' })
                  }
                  inputAdapter.focus()
                } else {
                  actions.onTextChange((prev) => (/^\/goal(?:\s|$)/.test(prev) ? prev : `/goal ${prev}`))
                }
                return
              }
              insertSlashCommand(cmd.command, actions.onTextChange, inputAdapter)
            }
          }
        })

        return commandLaunchers
      }
    }
  }
})

// Register the tool

export default slashCommandsTool
