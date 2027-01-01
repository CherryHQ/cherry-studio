import type { SettingsSearchEntry } from '../settingsSearch/types'

// Indexed rows = statically visible actionable rows (D8). Platform-gated rows
// (system title bar on Linux, transparent window on macOS) and config-gated
// rows (code-execution timeout, code-editor sub-switches) stay out — their
// anchors may not exist when jumping.
export const route = '/settings/appearance'

const inputGroup = 'settings.messages.input.title'
const messagesGroup = 'settings.messages.title'

export const entries: SettingsSearchEntry[] = [
  {
    anchorId: 'theme-mode',
    titleKey: 'settings.theme.title',
    groupKey: 'settings.theme.title',
    aliases: ['dark mode', '深色模式', '浅色模式', 'light mode']
  },
  {
    anchorId: 'theme-color-primary',
    titleKey: 'settings.theme.color_primary',
    groupKey: 'settings.theme.title'
  },
  {
    anchorId: 'zoom',
    titleKey: 'settings.zoom.title',
    groupKey: 'settings.general.common.sections.display'
  },
  {
    anchorId: 'menu-presentation-mode',
    titleKey: 'settings.general.common.menu.presentation_mode.title',
    groupKey: 'settings.general.common.sections.display'
  },
  {
    anchorId: 'chat-list-position',
    titleKey: 'settings.display.list_position.chat',
    groupKey: 'settings.general.common.sections.display',
    aliases: ['sidebar', '侧边栏']
  },
  {
    anchorId: 'work-list-position',
    titleKey: 'settings.display.list_position.work',
    groupKey: 'settings.general.common.sections.display'
  },
  {
    anchorId: 'font-global',
    titleKey: 'settings.display.font.global',
    groupKey: 'settings.display.font.title'
  },
  {
    anchorId: 'font-code',
    titleKey: 'settings.display.font.code',
    groupKey: 'settings.display.font.title'
  },
  {
    anchorId: 'code-execution-enabled',
    titleKey: 'chat.settings.code_execution.title',
    groupKey: 'chat.settings.code_execution.title'
  },
  {
    anchorId: 'code-image-tools',
    titleKey: 'chat.settings.code_image_tools.label',
    groupKey: 'chat.settings.code_execution.title'
  },
  {
    anchorId: 'custom-css',
    titleKey: 'settings.display.custom.css.label',
    groupKey: 'settings.display.custom.css.label',
    aliases: ['css']
  },
  {
    anchorId: 'send-shortcuts',
    titleKey: 'settings.messages.input.send_shortcuts',
    groupKey: inputGroup
  },
  {
    anchorId: 'newline-shortcuts',
    titleKey: 'settings.messages.input.newline_shortcuts',
    groupKey: inputGroup
  },
  {
    anchorId: 'steer-shortcuts',
    titleKey: 'settings.messages.input.steer_shortcuts',
    groupKey: inputGroup
  },
  {
    anchorId: 'history-recall',
    titleKey: 'settings.messages.input.history_recall',
    groupKey: inputGroup,
    aliases: ['input history', 'recall', 'up arrow', 'ctrl+up', '入力履歴', '输入历史']
  },
  {
    anchorId: 'spell-check',
    titleKey: 'settings.general.spell_check.label',
    groupKey: inputGroup
  },
  {
    anchorId: 'show-estimated-tokens',
    titleKey: 'settings.messages.input.show_estimated_tokens',
    groupKey: inputGroup
  },
  {
    anchorId: 'show-session-metrics',
    titleKey: 'settings.messages.show_session_metrics',
    groupKey: inputGroup
  },
  {
    anchorId: 'context-usage-format',
    titleKey: 'settings.messages.input.context_usage_format.label',
    groupKey: inputGroup
  },
  {
    anchorId: 'markdown-rendering-input-message',
    titleKey: 'settings.messages.markdown_rendering_input_message',
    groupKey: inputGroup
  },
  {
    anchorId: 'confirm-delete-message',
    titleKey: 'settings.messages.input.confirm_delete_message',
    groupKey: inputGroup
  },
  {
    anchorId: 'wide-mode',
    titleKey: 'settings.messages.wide_mode',
    groupKey: messagesGroup
  },
  {
    anchorId: 'narrow-mode-resizable',
    titleKey: 'settings.messages.narrow_mode_resizable.label',
    groupKey: messagesGroup,
    aliases: ['narrow width', 'resize width', 'drag width', '拖拽宽度', '对话宽度', '窄模式宽度']
  },
  {
    anchorId: 'use-serif-font',
    titleKey: 'settings.messages.use_serif_font',
    groupKey: messagesGroup,
    aliases: ['serif', 'serif font', 'message font', '字体', '衬线']
  },
  {
    anchorId: 'thought-auto-collapse',
    titleKey: 'chat.settings.thought_auto_collapse.label',
    groupKey: messagesGroup,
    aliases: ['thinking', '思维链']
  },
  {
    anchorId: 'expand-live-process',
    titleKey: 'settings.messages.expand_live_process.label',
    descriptionKey: 'settings.messages.expand_live_process.hint',
    groupKey: messagesGroup,
    aliases: ['tool calls', 'process group', '工具调用', '过程组', '实时展开']
  },
  {
    anchorId: 'user-message-default-expanded',
    titleKey: 'settings.messages.user_content.default_expanded.label',
    descriptionKey: 'settings.messages.user_content.default_expanded.hint',
    groupKey: messagesGroup
  },
  {
    anchorId: 'scroll-to-bottom-on-send',
    titleKey: 'settings.messages.scroll_to_bottom_on_send.label',
    descriptionKey: 'settings.messages.scroll_to_bottom_on_send.hint',
    groupKey: messagesGroup
  },
  {
    anchorId: 'show-message-outline',
    titleKey: 'settings.messages.show_message_outline',
    groupKey: messagesGroup
  },
  {
    anchorId: 'message-style',
    titleKey: 'message.message.style.label',
    groupKey: messagesGroup,
    aliases: ['bubble', 'bubble mode', 'message style', 'conversation bubbles', '气泡', '气泡样式', '对话样式']
  },
  {
    anchorId: 'show-message-header',
    titleKey: 'settings.messages.show_header.label',
    descriptionKey: 'settings.messages.show_header.hint',
    groupKey: messagesGroup,
    aliases: ['message header', 'avatar', 'model name', '消息头部', '头像', '模型名称']
  },
  {
    anchorId: 'multi-model-style',
    titleKey: 'message.message.multi_model_style.label',
    groupKey: messagesGroup
  },
  {
    anchorId: 'message-navigation',
    titleKey: 'settings.messages.navigation.label',
    groupKey: messagesGroup
  },
  {
    anchorId: 'message-font-size',
    titleKey: 'settings.font_size.title',
    groupKey: messagesGroup
  },
  {
    anchorId: 'math-single-dollar',
    titleKey: 'settings.math.single_dollar.label',
    groupKey: 'settings.math.title'
  },
  {
    anchorId: 'code-style',
    titleKey: 'message.message.code_style',
    groupKey: 'chat.settings.code.title'
  },
  {
    anchorId: 'code-editor-style',
    titleKey: 'chat.settings.code_editor.title',
    groupKey: 'chat.settings.code.title'
  },
  {
    anchorId: 'html-artifact-default-view',
    titleKey: 'chat.settings.html_artifact_default_view.label',
    groupKey: 'chat.settings.code.title'
  },
  {
    anchorId: 'code-fancy-block',
    titleKey: 'chat.settings.code_fancy_block.label',
    groupKey: 'chat.settings.code.title'
  },
  {
    anchorId: 'code-editor-enabled',
    titleKey: 'chat.settings.code_editor.title',
    groupKey: 'chat.settings.code.title'
  },
  {
    anchorId: 'show-line-numbers',
    titleKey: 'chat.settings.show_line_numbers',
    groupKey: 'chat.settings.code.title'
  },
  {
    anchorId: 'code-collapsible',
    titleKey: 'chat.settings.code_collapsible',
    groupKey: 'chat.settings.code.title'
  },
  {
    anchorId: 'code-wrappable',
    titleKey: 'chat.settings.code_wrappable',
    groupKey: 'chat.settings.code.title'
  }
]
