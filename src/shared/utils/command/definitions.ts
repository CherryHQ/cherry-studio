import type {
  CommandDefinition,
  CommandShortcutPreferenceKey,
  KeybindingRule,
  RegisteredCommandDefinition,
  RegisteredKeybindingRule
} from '@shared/types/command'

import { parseContextExpr } from './contextExpr'

const defineCommand = <const T extends CommandDefinition>(definition: T): T => definition

export const COMMAND_DEFINITIONS = [
  defineCommand({
    id: 'app.fullscreen.exit',
    titleKey: 'settings.shortcuts.exit_fullscreen',
    categoryKey: 'settings.shortcuts.general',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['Escape'],
      editable: false,
      enableToggle: true,
      // A MiniApp guest owns Escape (closing its own dialogs); the host must not steal it.
      when: '!webview.focused'
    }
  }),
  defineCommand({
    id: 'app.search',
    titleKey: 'settings.shortcuts.search_message',
    categoryKey: 'settings.shortcuts.general',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', 'Shift', 'F']
    }
  }),
  defineCommand({
    id: 'app.quick_switcher.open',
    titleKey: 'settings.shortcuts.quick_switcher',
    categoryKey: 'settings.shortcuts.general',
    scope: 'renderer',
    keybinding: {
      // Ctrl/Cmd+P is already the (Notes-only) print shortcut.
      defaultBinding: ['CommandOrControl', 'Shift', 'P']
    }
  }),
  defineCommand({
    id: 'app.print',
    titleKey: 'settings.shortcuts.print',
    categoryKey: 'settings.shortcuts.general',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', 'P']
    }
  }),
  defineCommand({
    id: 'app.sidebar.toggle',
    titleKey: 'settings.shortcuts.toggle_left_sidebar',
    categoryKey: 'settings.shortcuts.topic',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', '[']
    }
  }),
  defineCommand({
    id: 'app.sidebar.open_1',
    titleKey: 'settings.shortcuts.open_sidebar_item_1',
    categoryKey: 'settings.shortcuts.general',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', '1'],
      when: '!webview.focused'
    }
  }),
  defineCommand({
    id: 'app.sidebar.open_2',
    titleKey: 'settings.shortcuts.open_sidebar_item_2',
    categoryKey: 'settings.shortcuts.general',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', '2'],
      when: '!webview.focused'
    }
  }),
  defineCommand({
    id: 'app.sidebar.open_3',
    titleKey: 'settings.shortcuts.open_sidebar_item_3',
    categoryKey: 'settings.shortcuts.general',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', '3'],
      when: '!webview.focused'
    }
  }),
  defineCommand({
    id: 'app.sidebar.open_4',
    titleKey: 'settings.shortcuts.open_sidebar_item_4',
    categoryKey: 'settings.shortcuts.general',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', '4'],
      when: '!webview.focused'
    }
  }),
  defineCommand({
    id: 'app.sidebar.open_5',
    titleKey: 'settings.shortcuts.open_sidebar_item_5',
    categoryKey: 'settings.shortcuts.general',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', '5'],
      when: '!webview.focused'
    }
  }),
  defineCommand({
    id: 'app.sidebar.open_6',
    titleKey: 'settings.shortcuts.open_sidebar_item_6',
    categoryKey: 'settings.shortcuts.general',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', '6'],
      when: '!webview.focused'
    }
  }),
  defineCommand({
    id: 'app.sidebar.open_7',
    titleKey: 'settings.shortcuts.open_sidebar_item_7',
    categoryKey: 'settings.shortcuts.general',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', '7'],
      when: '!webview.focused'
    }
  }),
  defineCommand({
    id: 'app.sidebar.open_8',
    titleKey: 'settings.shortcuts.open_sidebar_item_8',
    categoryKey: 'settings.shortcuts.general',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', '8'],
      when: '!webview.focused'
    }
  }),
  defineCommand({
    id: 'app.sidebar.open_9',
    titleKey: 'settings.shortcuts.open_sidebar_item_9',
    categoryKey: 'settings.shortcuts.general',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', '9'],
      when: '!webview.focused'
    }
  }),
  defineCommand({
    id: 'app.settings.open',
    titleKey: 'settings.shortcuts.show_settings',
    categoryKey: 'settings.shortcuts.general',
    scope: 'main',
    keybinding: {
      defaultBinding: ['CommandOrControl', ','],
      editable: false
    }
  }),
  defineCommand({
    id: 'app.window.show',
    titleKey: 'settings.shortcuts.show_app',
    categoryKey: 'settings.shortcuts.general',
    scope: 'main',
    keybinding: {
      defaultBinding: [],
      global: true
    }
  }),
  defineCommand({
    id: 'app.window.close',
    titleKey: 'settings.shortcuts.close_window',
    categoryKey: 'settings.shortcuts.general',
    scope: 'main',
    keybinding: {
      // Registered (not editable) so the fixed accelerator participates in the
      // shared conflict model; the native close role performs the action.
      defaultBinding: ['CommandOrControl', 'Shift', 'W'],
      editable: false,
      // The app menu that owns this accelerator exists on macOS only.
      supportedPlatforms: ['darwin']
    }
  }),
  defineCommand({
    id: 'app.zoom.in',
    titleKey: 'settings.shortcuts.zoom_in',
    categoryKey: 'settings.shortcuts.general',
    scope: 'main',
    keybinding: {
      defaultBinding: ['CommandOrControl', '='],
      additionalBindings: [
        ['CommandOrControl', 'Shift', '='],
        ['CommandOrControl', 'numadd']
      ],
      editable: false
    }
  }),
  defineCommand({
    id: 'app.zoom.out',
    titleKey: 'settings.shortcuts.zoom_out',
    categoryKey: 'settings.shortcuts.general',
    scope: 'main',
    keybinding: {
      defaultBinding: ['CommandOrControl', '-'],
      additionalBindings: [['CommandOrControl', 'numsub']],
      editable: false
    }
  }),
  defineCommand({
    id: 'app.zoom.reset',
    titleKey: 'settings.shortcuts.zoom_reset',
    categoryKey: 'settings.shortcuts.general',
    scope: 'main',
    keybinding: {
      defaultBinding: ['CommandOrControl', '0'],
      editable: false
    }
  }),
  defineCommand({
    id: 'agent.workspace.open',
    titleKey: 'settings.shortcuts.open_workspace',
    categoryKey: 'settings.shortcuts.chat',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', 'O'],
      when: '!webview.focused'
    }
  }),
  defineCommand({
    id: 'chat.input.focus',
    titleKey: 'settings.shortcuts.focus_input',
    categoryKey: 'settings.shortcuts.chat',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', 'I'],
      when: '!webview.focused'
    }
  }),
  defineCommand({
    id: 'chat.context.toggle_new',
    titleKey: 'settings.shortcuts.toggle_new_context',
    categoryKey: 'settings.shortcuts.chat',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', 'K'],
      // Ctrl/Cmd+K steps to the previous turn while the message list has focus.
      when: '!chat.messages.focused'
    }
  }),
  defineCommand({
    id: 'chat.conversation.next',
    titleKey: 'settings.shortcuts.next_conversation',
    categoryKey: 'settings.shortcuts.chat',
    scope: 'renderer',
    keybinding: {
      // Ctrl/Cmd+Alt+arrows remain available to the topic navigation commands.
      defaultBinding: ['CommandOrControl', 'Alt', 'N'],
      when: '!input.focused'
    }
  }),
  defineCommand({
    id: 'chat.conversation.prev',
    titleKey: 'settings.shortcuts.prev_conversation',
    categoryKey: 'settings.shortcuts.chat',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', 'Alt', 'P'],
      when: '!input.focused'
    }
  }),
  defineCommand({
    id: 'chat.message.focus_next',
    titleKey: 'settings.shortcuts.focus_next_message',
    categoryKey: 'settings.shortcuts.chat',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', 'J'],
      when: 'chat.messages.focused'
    }
  }),
  defineCommand({
    id: 'chat.message.focus_prev',
    titleKey: 'settings.shortcuts.focus_prev_message',
    categoryKey: 'settings.shortcuts.chat',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', 'K'],
      when: 'chat.messages.focused'
    }
  }),
  defineCommand({
    id: 'chat.message.copy_last',
    titleKey: 'settings.shortcuts.copy_last_message',
    categoryKey: 'settings.shortcuts.chat',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', 'Shift', 'C']
    }
  }),
  defineCommand({
    id: 'chat.message.quote_selection',
    titleKey: 'chat.message.quote',
    categoryKey: 'settings.shortcuts.chat',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', 'Shift', 'Y'],
      when: '!input.focused && !webview.focused'
    }
  }),
  defineCommand({
    id: 'chat.message.edit_last_user',
    titleKey: 'settings.shortcuts.edit_last_user_message',
    categoryKey: 'settings.shortcuts.chat',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', 'Shift', 'E']
    }
  }),
  defineCommand({
    id: 'chat.message.search',
    titleKey: 'settings.shortcuts.search_message_in_chat',
    categoryKey: 'settings.shortcuts.chat',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', 'F']
    }
  }),
  defineCommand({
    id: 'chat.model.select',
    titleKey: 'settings.shortcuts.select_model',
    categoryKey: 'settings.shortcuts.chat',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', 'Shift', 'M']
    }
  }),
  defineCommand({
    id: 'quick_assistant.toggle',
    titleKey: 'settings.shortcuts.quick_assistant',
    categoryKey: 'settings.shortcuts.feature.quick_assistant',
    scope: 'main',
    enablement: 'feature.quick_assistant.enabled',
    keybinding: {
      defaultBinding: ['CommandOrControl', 'E'],
      global: true,
      when: 'feature.quick_assistant.enabled'
    }
  }),
  defineCommand({
    id: 'selection.capture_text',
    titleKey: 'settings.shortcuts.selection_assistant_select_text',
    categoryKey: 'settings.shortcuts.feature.selection',
    scope: 'main',
    enablement: 'feature.selection.enabled',
    keybinding: {
      defaultBinding: [],
      global: true,
      when: 'feature.selection.enabled',
      supportedPlatforms: ['darwin', 'win32', 'linux']
    }
  }),
  defineCommand({
    id: 'selection.toggle',
    titleKey: 'settings.shortcuts.selection_assistant_toggle',
    categoryKey: 'settings.shortcuts.feature.selection',
    scope: 'main',
    enablement: 'feature.selection.enabled',
    keybinding: {
      defaultBinding: [],
      global: true,
      when: 'feature.selection.enabled',
      supportedPlatforms: ['darwin', 'win32', 'linux']
    }
  }),
  defineCommand({
    id: 'screenshot.capture',
    titleKey: 'settings.shortcuts.screenshot_capture',
    categoryKey: 'settings.shortcuts.feature.screenshot',
    scope: 'main',
    enablement: 'feature.screenshot.enabled',
    keybinding: {
      defaultBinding: ['CommandOrControl', 'Shift', 'A'],
      global: true,
      when: 'feature.screenshot.enabled',
      supportedPlatforms: ['darwin', 'win32', 'linux']
    }
  }),
  defineCommand({
    id: 'topic.clear_messages',
    titleKey: 'chat.topics.clear.title',
    categoryKey: 'settings.shortcuts.topic',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', 'L']
    }
  }),
  defineCommand({
    id: 'topic.create',
    titleKey: 'settings.shortcuts.new_topic',
    categoryKey: 'settings.shortcuts.topic',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', 'N']
    }
  }),
  defineCommand({
    id: 'topic.rename',
    titleKey: 'settings.shortcuts.rename_topic',
    categoryKey: 'settings.shortcuts.topic',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', 'T']
    }
  }),
  defineCommand({
    id: 'topic.sidebar.toggle',
    titleKey: 'settings.shortcuts.toggle_right_sidebar',
    categoryKey: 'settings.shortcuts.topic',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', ']']
    }
  }),
  defineCommand({
    id: 'resource.delete_permanently',
    titleKey: 'settings.shortcuts.delete_current_list_item',
    categoryKey: 'settings.shortcuts.topic',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', 'Backspace'],
      when: 'resource.focused && !input.focused'
    }
  }),
  defineCommand({
    id: 'assistant.next',
    titleKey: 'settings.shortcuts.next_assistant',
    categoryKey: 'settings.shortcuts.topic',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', 'Alt', 'Right']
    }
  }),
  defineCommand({
    id: 'assistant.prev',
    titleKey: 'settings.shortcuts.prev_assistant',
    categoryKey: 'settings.shortcuts.topic',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', 'Alt', 'Left']
    }
  }),
  defineCommand({
    id: 'topic.next',
    titleKey: 'settings.shortcuts.next_topic',
    categoryKey: 'settings.shortcuts.topic',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', 'Alt', 'Down']
    }
  }),
  defineCommand({
    id: 'topic.prev',
    titleKey: 'settings.shortcuts.prev_topic',
    categoryKey: 'settings.shortcuts.topic',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', 'Alt', 'Up']
    }
  }),
  defineCommand({
    id: 'tab.close',
    titleKey: 'settings.shortcuts.close_tab',
    categoryKey: 'settings.shortcuts.general',
    scope: 'renderer',
    keybinding: {
      defaultBinding: ['CommandOrControl', 'W']
    }
  }),
  defineCommand({
    id: 'tab.open_1',
    titleKey: 'settings.shortcuts.number_keys.tabs',
    categoryKey: 'settings.shortcuts.general',
    scope: 'renderer',
    keybinding: {
      defaultBinding: { default: ['Alt', '1'], darwin: ['Ctrl', '1'] },
      when: '!webview.focused'
    }
  }),
  defineCommand({
    id: 'tab.open_2',
    titleKey: 'settings.shortcuts.number_keys.tabs',
    categoryKey: 'settings.shortcuts.general',
    scope: 'renderer',
    keybinding: {
      defaultBinding: { default: ['Alt', '2'], darwin: ['Ctrl', '2'] },
      when: '!webview.focused'
    }
  }),
  defineCommand({
    id: 'tab.open_3',
    titleKey: 'settings.shortcuts.number_keys.tabs',
    categoryKey: 'settings.shortcuts.general',
    scope: 'renderer',
    keybinding: {
      defaultBinding: { default: ['Alt', '3'], darwin: ['Ctrl', '3'] },
      when: '!webview.focused'
    }
  }),
  defineCommand({
    id: 'tab.open_4',
    titleKey: 'settings.shortcuts.number_keys.tabs',
    categoryKey: 'settings.shortcuts.general',
    scope: 'renderer',
    keybinding: {
      defaultBinding: { default: ['Alt', '4'], darwin: ['Ctrl', '4'] },
      when: '!webview.focused'
    }
  }),
  defineCommand({
    id: 'tab.open_5',
    titleKey: 'settings.shortcuts.number_keys.tabs',
    categoryKey: 'settings.shortcuts.general',
    scope: 'renderer',
    keybinding: {
      defaultBinding: { default: ['Alt', '5'], darwin: ['Ctrl', '5'] },
      when: '!webview.focused'
    }
  }),
  defineCommand({
    id: 'tab.open_6',
    titleKey: 'settings.shortcuts.number_keys.tabs',
    categoryKey: 'settings.shortcuts.general',
    scope: 'renderer',
    keybinding: {
      defaultBinding: { default: ['Alt', '6'], darwin: ['Ctrl', '6'] },
      when: '!webview.focused'
    }
  }),
  defineCommand({
    id: 'tab.open_7',
    titleKey: 'settings.shortcuts.number_keys.tabs',
    categoryKey: 'settings.shortcuts.general',
    scope: 'renderer',
    keybinding: {
      defaultBinding: { default: ['Alt', '7'], darwin: ['Ctrl', '7'] },
      when: '!webview.focused'
    }
  }),
  defineCommand({
    id: 'tab.open_8',
    titleKey: 'settings.shortcuts.number_keys.tabs',
    categoryKey: 'settings.shortcuts.general',
    scope: 'renderer',
    keybinding: {
      defaultBinding: { default: ['Alt', '8'], darwin: ['Ctrl', '8'] },
      when: '!webview.focused'
    }
  }),
  defineCommand({
    id: 'tab.open_9',
    titleKey: 'settings.shortcuts.number_keys.tabs',
    categoryKey: 'settings.shortcuts.general',
    scope: 'renderer',
    keybinding: {
      defaultBinding: { default: ['Alt', '9'], darwin: ['Ctrl', '9'] },
      when: '!webview.focused'
    }
  }),
  defineCommand({
    id: 'tab.next',
    titleKey: 'settings.shortcuts.next_tab',
    categoryKey: 'settings.shortcuts.general',
    scope: 'renderer',
    keybinding: {
      // macOS reserves Cmd+Tab for the system app switcher.
      defaultBinding: { default: ['CommandOrControl', 'Tab'], darwin: ['Ctrl', 'Tab'] }
    }
  }),
  defineCommand({
    id: 'tab.prev',
    titleKey: 'settings.shortcuts.prev_tab',
    categoryKey: 'settings.shortcuts.general',
    scope: 'renderer',
    keybinding: {
      defaultBinding: { default: ['CommandOrControl', 'Shift', 'Tab'], darwin: ['Ctrl', 'Shift', 'Tab'] }
    }
  }),
  defineCommand({
    id: 'agent.workbench.toggle_bottom',
    titleKey: 'settings.shortcuts.workbench_toggle_bottom',
    categoryKey: 'settings.shortcuts.chat',
    scope: 'renderer',
    keybinding: {
      defaultBinding: [],
      when: 'agent.workbench.active && !input.focused && !webview.focused'
    }
  }),
  defineCommand({
    id: 'agent.workbench.new_tab',
    titleKey: 'settings.shortcuts.workbench_new_tab',
    categoryKey: 'settings.shortcuts.chat',
    scope: 'renderer',
    keybinding: {
      defaultBinding: [],
      when: 'agent.workbench.active && !input.focused && !webview.focused'
    }
  }),
  defineCommand({
    id: 'agent.workbench.open_terminal',
    titleKey: 'settings.shortcuts.workbench_open_terminal',
    categoryKey: 'settings.shortcuts.chat',
    scope: 'renderer',
    keybinding: {
      // Ctrl/Cmd+J steps to the next turn while the message list has focus.
      defaultBinding: ['CommandOrControl', 'J'],
      when: 'agent.workbench.active && !input.focused && !webview.focused && !chat.messages.focused'
    }
  }),
  defineCommand({
    id: 'agent.workbench.open_files',
    titleKey: 'settings.shortcuts.workbench_open_files',
    categoryKey: 'settings.shortcuts.chat',
    scope: 'renderer',
    keybinding: {
      defaultBinding: [],
      when: 'agent.workbench.active && !input.focused && !webview.focused'
    }
  }),
  defineCommand({
    id: 'agent.workbench.open_changes',
    titleKey: 'settings.shortcuts.workbench_open_changes',
    categoryKey: 'settings.shortcuts.chat',
    scope: 'renderer',
    keybinding: {
      defaultBinding: [],
      when: 'agent.workbench.active && !input.focused && !webview.focused'
    }
  }),
  defineCommand({
    id: 'agent.workbench.open_browser',
    titleKey: 'settings.shortcuts.workbench_open_browser',
    categoryKey: 'settings.shortcuts.chat',
    scope: 'renderer',
    keybinding: {
      defaultBinding: [],
      when: 'agent.workbench.active && !input.focused && !webview.focused'
    }
  }),
  defineCommand({
    id: 'agent.workbench.open_trace',
    titleKey: 'settings.shortcuts.workbench_open_trace',
    categoryKey: 'settings.shortcuts.chat',
    scope: 'renderer',
    keybinding: {
      defaultBinding: [],
      when: 'agent.workbench.active && !input.focused && !webview.focused'
    }
  })
] as const satisfies readonly CommandDefinition[]

export type CommandId = (typeof COMMAND_DEFINITIONS)[number]['id']

export const commandShortcutPreferenceKey = (command: CommandId): CommandShortcutPreferenceKey<CommandId> =>
  `shortcut.${command}`

export const KEYBINDING_RULES = COMMAND_DEFINITIONS.flatMap((definition) =>
  definition.keybinding
    ? [
        {
          command: definition.id,
          scope: definition.scope,
          ...definition.keybinding
        }
      ]
    : []
) satisfies readonly KeybindingRule<CommandId>[]

const registerCommand = (definition: CommandDefinition<CommandId>): RegisteredCommandDefinition<CommandId> => ({
  id: definition.id,
  titleKey: definition.titleKey,
  categoryKey: definition.categoryKey,
  scope: definition.scope,
  iconKey: definition.iconKey,
  enablement: definition.enablement ? parseContextExpr(definition.enablement) : undefined,
  enablementSource: definition.enablement
})

const registerKeybinding = (rule: KeybindingRule<CommandId>): RegisteredKeybindingRule<CommandId> => ({
  ...rule,
  preferenceKey: commandShortcutPreferenceKey(rule.command),
  when: rule.when ? parseContextExpr(rule.when) : undefined,
  whenSource: rule.when
})

export const REGISTERED_COMMANDS = COMMAND_DEFINITIONS.map(registerCommand)
export const REGISTERED_KEYBINDINGS = KEYBINDING_RULES.map(registerKeybinding)

const commandMap = new Map<CommandId, RegisteredCommandDefinition<CommandId>>(
  REGISTERED_COMMANDS.map((definition) => [definition.id, definition])
)
const keybindingMap = new Map<CommandId, RegisteredKeybindingRule<CommandId>>(
  REGISTERED_KEYBINDINGS.map((rule) => [rule.command, rule])
)

export const findCommandDefinition = (id: CommandId): RegisteredCommandDefinition<CommandId> | undefined =>
  commandMap.get(id)

export const findKeybindingRule = (id: CommandId): RegisteredKeybindingRule<CommandId> | undefined =>
  keybindingMap.get(id)
