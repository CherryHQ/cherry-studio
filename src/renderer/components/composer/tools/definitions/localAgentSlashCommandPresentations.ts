export type LocalAgentSlashCommandIcon =
  | 'book-open'
  | 'calendar-clock'
  | 'clipboard-list'
  | 'globe'
  | 'lightbulb'
  | 'message-square-plus'
  | 'messages-square'
  | 'network'
  | 'settings-2'
  | 'shrink'
  | 'target'
  | 'users-round'
  | 'workflow'
  | 'zap'

export interface LocalAgentSlashCommandPresentation {
  titleKey: string
  descriptionKey: string
  icon: LocalAgentSlashCommandIcon
}

export interface LocalAgentSlashCommandUi {
  hidePlanWhenModeTogglePresent?: boolean
  presentations?: Record<string, LocalAgentSlashCommandPresentation>
}

const SLASH_COMMAND_UI_BY_PRESET: Record<string, LocalAgentSlashCommandUi> = {
  'antigravity-acp': {
    hidePlanWhenModeTogglePresent: true,
    presentations: {
      '/agy-customizations': {
        titleKey: 'chat.input.slash_commands.antigravity.customizations_title',
        descriptionKey: 'chat.input.slash_commands.antigravity.customizations',
        icon: 'settings-2'
      },
      '/antigravity-guide': {
        titleKey: 'chat.input.slash_commands.antigravity.guide_title',
        descriptionKey: 'chat.input.slash_commands.antigravity.guide',
        icon: 'book-open'
      },
      '/boost': {
        titleKey: 'chat.input.slash_commands.antigravity.boost_title',
        descriptionKey: 'chat.input.slash_commands.antigravity.boost',
        icon: 'zap'
      },
      '/browser': {
        titleKey: 'chat.input.slash_commands.antigravity.browser_title',
        descriptionKey: 'chat.input.slash_commands.antigravity.browser',
        icon: 'globe'
      },
      '/btw': {
        titleKey: 'chat.input.slash_commands.antigravity.btw_title',
        descriptionKey: 'chat.input.slash_commands.antigravity.btw',
        icon: 'message-square-plus'
      },
      '/compact': {
        titleKey: 'chat.input.slash_commands.antigravity.compact_title',
        descriptionKey: 'chat.input.slash_commands.commands.compact',
        icon: 'shrink'
      },
      '/goal': {
        titleKey: 'chat.input.slash_commands.antigravity.goal_title',
        descriptionKey: 'chat.input.slash_commands.antigravity.goal',
        icon: 'target'
      },
      '/grill-me': {
        titleKey: 'chat.input.slash_commands.antigravity.grill_me_title',
        descriptionKey: 'chat.input.slash_commands.antigravity.grill_me',
        icon: 'messages-square'
      },
      '/learn': {
        titleKey: 'chat.input.slash_commands.antigravity.learn_title',
        descriptionKey: 'chat.input.slash_commands.antigravity.learn',
        icon: 'lightbulb'
      },
      '/plan': {
        titleKey: 'chat.input.slash_commands.commands.plan_title',
        descriptionKey: 'chat.input.slash_commands.antigravity.plan',
        icon: 'clipboard-list'
      },
      '/run-workflow': {
        titleKey: 'chat.input.slash_commands.antigravity.workflow_title',
        descriptionKey: 'chat.input.slash_commands.antigravity.workflow',
        icon: 'workflow'
      },
      '/schedule': {
        titleKey: 'chat.input.slash_commands.antigravity.schedule_title',
        descriptionKey: 'chat.input.slash_commands.antigravity.schedule',
        icon: 'calendar-clock'
      },
      '/swarm': {
        titleKey: 'chat.input.slash_commands.antigravity.swarm_title',
        descriptionKey: 'chat.input.slash_commands.antigravity.swarm',
        icon: 'network'
      },
      '/teamwork': {
        titleKey: 'chat.input.slash_commands.antigravity.teamwork_title',
        descriptionKey: 'chat.input.slash_commands.antigravity.teamwork',
        icon: 'users-round'
      }
    }
  }
}

export function getLocalAgentSlashCommandUi(presetId: string | undefined): LocalAgentSlashCommandUi | undefined {
  return presetId ? SLASH_COMMAND_UI_BY_PRESET[presetId] : undefined
}
