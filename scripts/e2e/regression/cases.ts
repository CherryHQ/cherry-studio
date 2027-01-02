import type { Platform, RunMode } from './types'

export const REGRESSION_CASES = [
  {
    id: 'S-01',
    capabilities: [],
    phase: 'startup',
    title: 'Application startup smoke test',
    tasks: ['startup-smoke']
  },
  {
    id: 'APP-01',
    capabilities: [],
    phase: 'basicFeatures',
    title: 'Open a Mini App',
    tasks: ['mini-app', 'mini-app-smoke']
  },
  {
    id: 'N-01',
    capabilities: [],
    phase: 'basicFeatures',
    title: 'Create and save a note',
    tasks: ['notes', 'notes-smoke']
  },
  {
    id: 'MP-103',
    title: 'Pin Mini Apps to the sidebar or launchpad',
    tasks: ['mini-app', 'mini-app-pinning'],
    phase: 'basicFeatures',
    capabilities: []
  },
  {
    id: 'MARKET-01',
    title: 'Browse marketplace resources and open MCP management',
    tasks: ['marketplace', 'marketplace-smoke'],
    phase: 'basicFeatures',
    capabilities: []
  },
  {
    id: 'M-02',
    capabilities: [],
    phase: 'modelsAndAssistants',
    title: 'Configure a custom chat provider and send a message',
    tasks: ['settings', 'custom-provider-chat']
  },
  {
    id: 'M-03',
    capabilities: [],
    phase: 'modelsAndAssistants',
    title: 'Scroll provider models from outside the list without sticky groups',
    tasks: ['settings', 'provider-model-scroll']
  },
  {
    id: 'C-01',
    capabilities: [],
    phase: 'modelsAndAssistants',
    title: 'Create a custom assistant and chat',
    tasks: ['assistants', 'custom-assistant']
  },
  {
    id: 'C-03',
    capabilities: [],
    phase: 'modelsAndAssistants',
    title: 'Preserve a partial chat response after disconnect and restart',
    tasks: ['error-recovery', 'chat-stream-failure']
  },
  {
    id: 'C-04',
    capabilities: [],
    phase: 'modelsAndAssistants',
    title: 'Preserve a partial Claude Messages response after disconnect and restart',
    tasks: ['error-recovery', 'chat-stream-failure', 'claude-stream-failure']
  },
  {
    id: 'MP-42',
    capabilities: [],
    phase: 'modelsAndAssistants',
    title: 'Clear chat messages',
    tasks: ['chat-core', 'clear-chat-messages']
  },
  {
    id: 'MP-17',
    title: 'Error messages and one-click recovery',
    tasks: ['error-recovery', 'chat-error-recovery'],
    phase: 'modelsAndAssistants',
    capabilities: []
  },
  {
    id: 'T-01',
    capabilities: [],
    phase: 'translationSmoke',
    title: 'Translate text',
    tasks: ['translation', 'translation-smoke']
  },
  {
    id: 'T-02',
    capabilities: ['desktopAutomation'],
    phase: 'translationSmoke',
    title: 'Translate a PDF file',
    tasks: ['translation', 'translation-smoke']
  },
  {
    id: 'C-02',
    capabilities: ['desktopAutomation'],
    phase: 'desktopAssistants',
    title: 'Ask a question using Quick Assistant',
    tasks: ['system-integration', 'quick-assistant']
  },
  {
    id: 'K-01',
    capabilities: ['desktopAutomation'],
    phase: 'knowledge',
    title: 'Create a knowledge base, verify persistence, and answer with citations',
    tasks: ['knowledge', 'knowledge-smoke']
  },
  {
    id: 'MP-59',
    title: 'Create a knowledge base (name, embedding model, group)',
    tasks: ['knowledge'],
    phase: 'knowledge',
    capabilities: []
  },
  {
    id: 'MP-60',
    capabilities: ['desktopAutomation'],
    phase: 'knowledge',
    title: 'Process file sources until ready',
    tasks: ['knowledge']
  },
  {
    id: 'MP-61',
    title: 'Import directory sources',
    tasks: ['knowledge'],
    phase: 'knowledge',
    capabilities: ['desktopAutomation']
  },
  { id: 'MP-62', title: 'Fetch link sources', tasks: ['knowledge'], phase: 'knowledge', capabilities: [] },
  {
    id: 'MP-63',
    title: 'Note sources',
    tasks: ['knowledge'],
    phase: 'knowledge',
    capabilities: []
  },
  {
    id: 'MP-64',
    title: 'Resolve duplicate source names',
    tasks: ['knowledge'],
    phase: 'knowledge',
    capabilities: ['desktopAutomation']
  },
  {
    id: 'MP-65',
    title: 'Source actions (preview, chunks, reindex, delete)',
    tasks: ['knowledge'],
    phase: 'knowledge',
    capabilities: []
  },
  {
    id: 'MP-66',
    title: 'Retrieval settings and recall verification',
    tasks: ['knowledge'],
    phase: 'knowledge',
    capabilities: []
  },
  {
    id: 'MP-67',
    title: 'Rename, move, and delete knowledge bases',
    tasks: ['knowledge'],
    phase: 'knowledge',
    capabilities: []
  },
  {
    id: 'MCP-01',
    capabilities: ['npx'],
    phase: 'integrations',
    title: 'Create and use Everything MCP',
    tasks: ['mcp-skills', 'everything-mcp']
  },
  {
    id: 'A-02',
    capabilities: ['desktopAutomation'],
    phase: 'integrations',
    title: 'Import a Skill from a folder and verify it works',
    tasks: ['mcp-skills', 'skill-import']
  },
  {
    id: 'MP-139',
    title: 'Tool settings (web search, file processing)',
    tasks: ['mcp-skills'],
    phase: 'integrations',
    capabilities: []
  },
  {
    id: 'MP-138',
    title: 'Trigger skills in chat',
    tasks: ['mcp-skills'],
    phase: 'integrations',
    capabilities: []
  },
  {
    id: 'CODE-01',
    capabilities: ['desktopAutomation'],
    phase: 'codeTools',
    title: 'Launch Claude Code',
    tasks: ['code-tools', 'code-cli']
  },
  {
    id: 'CODE-03',
    capabilities: ['desktopAutomation'],
    phase: 'codeTools',
    title: 'Launch OpenClaw',
    tasks: ['code-tools', 'openclaw']
  },
  {
    id: 'MP-91',
    title: 'Prompt templates and enhancement',
    tasks: ['paintings'],
    phase: 'images',
    capabilities: []
  },
  {
    id: 'A-01',
    capabilities: ['desktopAutomation'],
    phase: 'agentRuntimes',
    title: 'Complete a basic file task with the default Agent',
    tasks: ['agents', 'agent-basic-task']
  },
  {
    id: 'A-03',
    capabilities: ['desktopAutomation'],
    phase: 'agentRuntimes',
    title: 'Claude Agent Runtime',
    tasks: ['agents', 'claude-agent-runtime']
  },
  {
    id: 'A-04',
    capabilities: ['desktopAutomation'],
    phase: 'agentRuntimes',
    title: 'Pi Runtime',
    tasks: ['agents', 'pi-runtime']
  },
  {
    id: 'MP-144',
    title: 'Send messages to a running Agent (steer, queue)',
    tasks: ['agents'],
    phase: 'agentRuntimes',
    capabilities: ['desktopAutomation']
  },
  {
    id: 'MP-19',
    title: 'Agent side preview (files, pasted text, generated files)',
    tasks: ['agents'],
    phase: 'agentRuntimes',
    capabilities: ['desktopAutomation']
  },
  {
    id: 'MP-51',
    title: 'Confirm each permission request (allow, deny)',
    tasks: ['agents'],
    phase: 'agentRuntimes',
    capabilities: ['desktopAutomation']
  },
  {
    id: 'MP-153',
    title: 'Global install requires tool approval (deny, allow)',
    tasks: ['agents'],
    phase: 'agentRuntimes',
    capabilities: ['desktopAutomation']
  },
  {
    id: 'MP-52',
    title: 'Sync Agent file edits with the side preview',
    tasks: ['agents'],
    phase: 'agentRuntimes',
    capabilities: ['desktopAutomation']
  },
  {
    id: 'MP-53',
    title: 'Rename, switch, and delete workspaces',
    tasks: ['agents'],
    phase: 'agentRuntimes',
    capabilities: []
  },
  {
    id: 'MP-54',
    title: 'Search, pin, and group Agent sessions',
    tasks: ['agents'],
    phase: 'agentRuntimes',
    capabilities: []
  },
  {
    id: 'MP-55',
    title: 'Side status panel (tasks, tools, context)',
    tasks: ['agents'],
    phase: 'agentRuntimes',
    capabilities: ['desktopAutomation']
  },
  {
    id: 'MP-152',
    title: 'Agent step panel ends a turn without a stale running task',
    tasks: ['agents', 'agent-basic-task'],
    phase: 'agentRuntimes',
    capabilities: []
  },
  {
    id: 'MP-58',
    title: 'Scheduled tasks (create, run now, pause, history)',
    tasks: ['scheduled-tasks'],
    phase: 'agentRuntimes',
    capabilities: []
  },
  {
    id: 'MP-05',
    title: 'Multiple topics and history persistence',
    tasks: ['topics'],
    phase: 'topics',
    capabilities: []
  },
  {
    id: 'MP-43',
    title: 'Rename topics and generate names automatically',
    tasks: ['topics'],
    phase: 'topics',
    capabilities: []
  },
  {
    id: 'MP-44',
    title: 'Pin topics and reorder by dragging',
    tasks: ['topics'],
    phase: 'topics',
    capabilities: []
  },
  {
    id: 'MP-45',
    title: 'Topic list grouping and display mode',
    tasks: ['topics', 'daily-20261211'],
    phase: 'topics',
    capabilities: []
  },
  { id: 'MP-46', title: 'Bulk delete and move topics', tasks: ['topics'], phase: 'topics', capabilities: [] },
  {
    id: 'MP-47',
    title: 'Export topics as Markdown, Word, or images',
    tasks: ['topics'],
    phase: 'topics',
    capabilities: ['desktopAutomation']
  },
  { id: 'MP-48', title: 'Save and restore chat drafts', tasks: ['topics'], phase: 'topics', capabilities: [] },
  {
    id: 'MP-09',
    title: 'Attach files and images',
    tasks: ['chat-core'],
    phase: 'chatCore',
    capabilities: ['desktopAutomation', 'screenCapture']
  },
  { id: 'MP-10', title: 'Web search', tasks: ['chat-core', 'chat-web-tools'], phase: 'chatCore', capabilities: [] },
  {
    id: 'MP-16',
    title: 'Polish prompts',
    tasks: ['chat-core', 'polish-prompts'],
    phase: 'chatCore',
    capabilities: []
  },
  {
    id: 'MP-18',
    title: 'Chat shortcuts (message queue, hover cards, attachment context menu, image preview)',
    tasks: ['chat-core'],
    phase: 'chatCore',
    capabilities: ['desktopAutomation']
  },
  {
    id: 'MP-27',
    capabilities: [],
    phase: 'chatCore',
    title: 'Input interactions (newlines, topic references, slash commands, height)',
    tasks: ['chat-core']
  },
  {
    id: 'MP-28',
    title: 'Message actions (copy, quote, edit and resend, regenerate, delete, read aloud)',
    tasks: ['chat-core'],
    phase: 'chatCore',
    capabilities: []
  },
  {
    id: 'MP-29',
    title: 'Branch messages and copy to a new chat',
    tasks: ['chat-core'],
    phase: 'chatCore',
    capabilities: []
  },
  {
    id: 'MP-30',
    title: 'Manage context (/context, /compact, /clear)',
    tasks: ['chat-core'],
    phase: 'chatCore',
    capabilities: []
  },
  {
    id: 'MP-31',
    title: 'Upload and parse document attachments',
    tasks: ['chat-core'],
    phase: 'chatCore',
    capabilities: ['systemFilePicker']
  },
  {
    id: 'MP-32',
    title: 'Image attachments and multimodal understanding',
    tasks: ['chat-core'],
    phase: 'chatCore',
    capabilities: []
  },
  {
    id: 'MP-33',
    title: 'Drag uploads, paste long text, and handle unsupported types',
    tasks: ['chat-core'],
    phase: 'chatCore',
    capabilities: []
  },
  {
    id: 'MP-35',
    title: 'Web search and URL fetching',
    tasks: ['chat-core', 'chat-web-tools'],
    phase: 'chatCore',
    capabilities: []
  },
  {
    id: 'MP-36',
    title: 'Reference MCP prompts and resources',
    tasks: ['chat-core'],
    phase: 'chatCore',
    capabilities: []
  },
  { id: 'MP-37', title: 'Generate images in chat', tasks: ['chat-core'], phase: 'chatCore', capabilities: [] },
  { id: 'MP-38', title: 'Search messages in chat', tasks: ['chat-core'], phase: 'chatCore', capabilities: [] },
  {
    id: 'MP-39',
    title: 'Message token and timing details',
    tasks: ['chat-core', 'message-token-details'],
    phase: 'chatCore',
    capabilities: []
  },
  {
    id: 'MP-40',
    title: 'Code block toolbar',
    tasks: ['chat-core', 'code-block-toolbar'],
    phase: 'chatCore',
    capabilities: ['desktopAutomation']
  },
  {
    id: 'MP-11',
    title: 'Notes and export',
    tasks: ['notes', 'notes-export'],
    phase: 'notes',
    capabilities: ['desktopAutomation']
  },
  {
    id: 'MP-74',
    title: 'Markdown editing, autosave, and conflicts',
    tasks: ['notes'],
    phase: 'notes',
    capabilities: []
  },
  {
    id: 'MP-75',
    title: 'Drag to import Markdown files or folders',
    tasks: ['notes'],
    phase: 'notes',
    capabilities: []
  },
  { id: 'MP-76', title: 'Search notes by name and content', tasks: ['notes'], phase: 'notes', capabilities: [] },
  {
    id: 'MP-77',
    title: 'Export notes to PDF or Word and print',
    tasks: ['notes'],
    phase: 'notes',
    capabilities: ['desktopAutomation']
  },
  {
    id: 'MP-78',
    title: 'Star and sort notes',
    tasks: ['notes'],
    phase: 'notes',
    capabilities: []
  },
  {
    id: 'MP-79',
    title: 'Export notes to a knowledge base',
    tasks: ['notes', 'note-knowledge-export'],
    phase: 'notes',
    capabilities: []
  },
  {
    id: 'MP-81',
    title: 'Translation history (favorite, reuse, delete, clear)',
    tasks: ['translation'],
    phase: 'translation',
    capabilities: []
  },
  {
    id: 'MP-82',
    title: 'Translate files by dragging documents',
    tasks: ['translation'],
    phase: 'translation',
    capabilities: ['desktopAutomation']
  },
  {
    id: 'MP-83',
    title: 'Translate images with OCR',
    tasks: ['translation'],
    phase: 'translation',
    capabilities: []
  },
  {
    id: 'MP-85',
    title: 'Custom languages',
    tasks: ['translation'],
    phase: 'translation',
    capabilities: []
  },
  {
    id: 'MP-86',
    title: 'Translation settings (model, auto-copy, detection method)',
    tasks: ['translation', 'translation-settings'],
    phase: 'translation',
    capabilities: []
  },
  {
    id: 'MP-104',
    capabilities: [],
    phase: 'settings',
    title: 'Open, search, and navigate settings sections',
    tasks: ['settings']
  },
  {
    id: 'SET-01',
    title: 'Keep settings search open and focused after pointer clear',
    tasks: ['settings', 'settings-search'],
    phase: 'settings',
    capabilities: []
  },
  {
    id: 'SET-02',
    title: 'Distinguish a blank settings search from a query with no matches',
    tasks: ['settings', 'settings-search'],
    phase: 'settings',
    capabilities: []
  },
  {
    id: 'MP-105',
    title: 'Theme, appearance, and window style',
    tasks: ['settings'],
    phase: 'settings',
    capabilities: []
  },
  {
    id: 'MP-106',
    title: 'Fonts, font size, and zoom',
    tasks: ['settings'],
    phase: 'settings',
    capabilities: []
  },
  {
    id: 'ZOOM-01',
    title: 'Ctrl-wheel interface zoom and persistence',
    tasks: ['settings'],
    phase: 'settings',
    capabilities: []
  },
  {
    id: 'MP-107',
    title: 'Message and input settings',
    tasks: ['settings', 'message-input-settings'],
    phase: 'settings',
    capabilities: []
  },
  { id: 'MP-108', title: 'Assign default models', tasks: ['settings'], phase: 'settings', capabilities: [] },
  {
    id: 'MP-109',
    title: 'Customize shortcuts and detect conflicts',
    tasks: ['settings', 'customize-shortcuts'],
    phase: 'settings',
    capabilities: []
  },
  {
    id: 'MP-110',
    title: 'Notification settings',
    tasks: ['settings', 'native-settings', 'native-notifications', 'native-recovery'],
    phase: 'settings',
    capabilities: ['desktopAutomation']
  },
  {
    id: 'MP-112',
    title: 'Network proxy settings',
    tasks: ['settings'],
    phase: 'settings',
    capabilities: ['lanInterface']
  },
  {
    id: 'MP-151',
    title: 'Channels: Feishu bot and group mentions-only toggle',
    tasks: ['settings'],
    phase: 'settings',
    capabilities: []
  },
  {
    id: 'MP-114',
    title: 'About page, update checks, and diagnostic export',
    tasks: ['settings'],
    phase: 'settings',
    capabilities: ['desktopAutomation']
  },
  {
    id: 'MP-147',
    title: 'Expand long user messages by default',
    tasks: ['settings'],
    phase: 'settings',
    capabilities: []
  },
  {
    id: 'MP-22',
    title: 'Edit, sort, pin, and delete assistants',
    tasks: ['assistants'],
    phase: 'assistants',
    capabilities: []
  },
  {
    id: 'MP-23',
    title: 'Export and import assistants',
    tasks: ['assistants'],
    phase: 'assistants',
    capabilities: ['desktopAutomation']
  },
  {
    id: 'MP-25',
    title: 'Move chats to other assistants',
    tasks: ['assistants'],
    phase: 'assistants',
    capabilities: []
  },
  {
    id: 'MP-26',
    title: 'Switch models in chat',
    tasks: ['assistants'],
    phase: 'assistants',
    capabilities: []
  },
  {
    id: 'MP-150',
    title: 'Preview RTF in Files and preserve Chat attachments',
    tasks: ['files'],
    phase: 'files',
    capabilities: ['desktopAutomation']
  },
  {
    id: 'MP-68',
    title: 'Upload files to the library',
    tasks: ['files', 'file-library-upload'],
    phase: 'files',
    capabilities: ['desktopAutomation']
  },
  { id: 'MP-69', title: 'Filter files by category and search', tasks: ['files'], phase: 'files', capabilities: [] },
  {
    id: 'MP-70',
    title: 'Preview files and open their location',
    tasks: ['files', 'file-library-preview'],
    phase: 'files',
    capabilities: ['desktopAutomation']
  },
  {
    id: 'MP-71',
    title: 'Rename, delete, and remove files',
    tasks: ['files'],
    phase: 'files',
    capabilities: []
  },
  {
    id: 'MP-115',
    title: 'Local backups and backup file management',
    tasks: ['data-backup'],
    phase: 'dataManagement',
    capabilities: []
  },
  {
    id: 'MP-116',
    title: 'Restore from a local backup',
    tasks: ['data-backup', 'native-recovery'],
    phase: 'dataManagement',
    capabilities: ['desktopAutomation']
  },
  {
    id: 'MP-117',
    title: 'Automatic backups and retention count',
    tasks: ['data-backup'],
    phase: 'dataManagement',
    capabilities: []
  },
  { id: 'MP-118', title: 'Clear cache by category', tasks: ['data-backup'], phase: 'dataManagement', capabilities: [] },
  {
    id: 'MP-119',
    title: 'Migrate the application data directory',
    tasks: ['data-backup'],
    phase: 'dataManagement',
    capabilities: ['desktopAutomation']
  },
  {
    id: 'MP-120',
    title: 'Import ChatGPT or Claude data',
    tasks: ['data-backup'],
    phase: 'dataManagement',
    capabilities: ['desktopAutomation']
  },
  {
    id: 'MP-122',
    title: 'Open and navigate web pages in the built-in browser',
    tasks: ['browser'],
    phase: 'browser',
    capabilities: []
  },
  { id: 'MP-123', title: 'Annotate web pages', tasks: ['browser'], phase: 'browser', capabilities: [] },
  {
    id: 'MP-125',
    title: 'Page load failures and local service disconnections',
    tasks: ['browser', 'browser-recovery'],
    phase: 'browser',
    capabilities: []
  },
  {
    id: 'MP-130',
    title: 'Pin and open launchpad items',
    tasks: ['system-integration'],
    phase: 'system',
    capabilities: []
  },
  {
    id: 'MP-131',
    title: 'Multiple tabs and windows',
    tasks: ['system-integration'],
    phase: 'system',
    capabilities: []
  },
  {
    id: 'MP-141',
    title: 'Device connections (phone pairing, network access)',
    tasks: ['system-integration'],
    phase: 'system',
    capabilities: []
  },
  {
    id: 'M-01',
    title: 'Authorize CherryIN and chat with a live model',
    tasks: ['cherryin-chat'],
    phase: 'cherryIn',
    capabilities: []
  },
  {
    id: 'MP-176',
    title: 'Knowledge file sources accept OpenDocument and RTF documents',
    tasks: ['knowledge', 'daily-20261211'],
    phase: 'knowledge',
    capabilities: ['desktopAutomation']
  },
  {
    id: 'MP-124',
    title: 'Conversation links open in the built-in browser',
    tasks: ['browser', 'daily-1218', 'daily-20261218'],
    phase: 'browser',
    capabilities: []
  },
  {
    id: 'MP-170',
    title: 'Agent memory viewer and editor (explicit save, draft protection, conflicts)',
    tasks: ['agents', 'daily-1218', 'daily-20261218'],
    phase: 'agentRuntimes',
    capabilities: ['desktopAutomation']
  },
  {
    id: 'MP-160',
    title: 'Delete a branch from Branch Management',
    tasks: ['chat-core', 'daily-1218', 'daily-20261218'],
    phase: 'chatCore',
    capabilities: []
  },
  {
    id: 'MP-41',
    title: 'HTML artifact preview renders a clickable page, opens externally and survives view switching',
    tasks: ['chat-core', 'daily-1219', 'daily-20261219'],
    phase: 'chatCore',
    capabilities: []
  },
  {
    id: 'MP-03',
    title: 'Custom provider lifecycle: setup, model check, billing multiplier, image pricing, persistence and deletion',
    tasks: ['settings', 'daily-1219', 'daily-20261219'],
    phase: 'settings',
    capabilities: []
  },
  {
    id: 'MP-06',
    title: 'Settings changes apply immediately, persist after restart, and every section opens',
    tasks: ['settings', 'daily-1219', 'daily-20261219'],
    phase: 'settings',
    capabilities: []
  },
  {
    id: 'MP-155',
    title: 'Resolve on-disk file conflicts from the side preview and Notes',
    tasks: ['agents', 'daily-1219', 'daily-20261219'],
    phase: 'agentRuntimes',
    capabilities: []
  },
  {
    id: 'MP-167',
    title: 'File pane Copy File puts the file itself on the system clipboard',
    tasks: ['agents', 'daily-1219', 'daily-20261219'],
    phase: 'agentRuntimes',
    capabilities: []
  },
  {
    id: 'MP-49',
    title: 'Create an Agent with a work directory that persists across restart',
    tasks: ['agents', 'daily-1220', 'daily-20261220'],
    phase: 'agentRuntimes',
    capabilities: ['systemFilePicker']
  },
  {
    id: 'MP-140',
    title: 'Computer Use permissions and desktop control toggle',
    tasks: ['system-integration', 'daily-1220', 'daily-20261220'],
    phase: 'system',
    capabilities: []
  },
  {
    id: 'MP-145',
    title:
      'Scheduled task created through an Agent conversation (Create with Agent draft, task card, view, run, delete)',
    tasks: ['agents', 'scheduled-tasks', 'daily-1220', 'daily-20261220'],
    phase: 'agentRuntimes',
    capabilities: []
  },
  {
    id: 'MP-56',
    title: 'Stopping a running Agent task cleans up its background process and keeps the session usable',
    tasks: ['agents', 'daily-1220', 'daily-20261220'],
    phase: 'agentRuntimes',
    capabilities: []
  },
  {
    id: 'MP-177',
    title: 'Context management flags a saved compression model that no longer exists',
    tasks: ['settings', 'daily-1221', 'daily-20261221'],
    phase: 'settings',
    capabilities: []
  },
  {
    id: 'MP-178',
    title: 'Mark edge Unicode whitespace in knowledge directory titles',
    tasks: ['knowledge', 'daily-1221', 'daily-20261221'],
    phase: 'knowledge',
    capabilities: ['desktopAutomation']
  },
  {
    id: 'MP-179',
    title: 'Launchpad app tile shows its full name on the first keyboard focus',
    tasks: ['mini-app', 'daily-1221', 'daily-20261221'],
    phase: 'basicFeatures',
    capabilities: []
  },
  {
    id: 'MP-180',
    title: 'Chat links to app routes keep their authored text and navigate buttons show readable labels',
    tasks: ['chat-core', 'daily-1221', 'daily-20261221'],
    phase: 'chatCore',
    capabilities: []
  },
  {
    id: 'MP-57',
    title:
      'Agent memory written by the Memory tool is refreshed on the Memory page, injected into new sessions and listed under context categories, and the tool is no longer discoverable once disabled',
    tasks: ['agents', 'daily-1221', 'daily-20261221'],
    phase: 'agentRuntimes',
    capabilities: []
  },
  {
    id: 'MP-183',
    title: 'Dropped unsupported files use the singular or plural rejection by count',
    tasks: ['chat-core', 'daily-1222', 'daily-20261222'],
    phase: 'chatCore',
    capabilities: []
  },
  {
    id: 'MP-182',
    title: 'MCP JSON import trust confirmation shows the working directory of each stdio server',
    tasks: ['mcp-skills', 'daily-1222', 'daily-20261222'],
    phase: 'integrations',
    capabilities: []
  },
  {
    id: 'MP-186',
    title: 'Manually added models keep their catalog classification until the user edits it',
    tasks: ['settings', 'daily-1222', 'daily-20261222'],
    phase: 'modelsAndAssistants',
    capabilities: []
  },
  {
    id: 'MP-185',
    title:
      'Agent workbench New tab launcher restores keyboard focus despite closed dialogs and menus, so tool quick keys work',
    tasks: ['agents', 'daily-1222', 'daily-20261222'],
    phase: 'agentRuntimes',
    capabilities: ['systemFilePicker']
  },
  {
    id: 'MP-184',
    title: 'Dedicated GPT-6 model icons match only at delimiter boundaries of the model id',
    tasks: ['settings', 'daily-1222', 'daily-20261222'],
    phase: 'modelsAndAssistants',
    capabilities: []
  },
  {
    id: 'MP-188',
    title:
      'Chat links labeled with their own encoded address show the localized page name and navigate with the decoded query',
    tasks: ['chat-core', 'daily-1223', 'daily-20261223'],
    phase: 'chatCore',
    capabilities: []
  },
  {
    id: 'MP-191',
    title:
      'Provider API Host rejects malformed address prefixes without persisting them and still saves a valid address',
    tasks: ['settings', 'daily-1223', 'daily-20261223'],
    phase: 'settings',
    capabilities: []
  },
  {
    id: 'MP-187',
    title: 'Model selector detail card shows all seven reasoning effort levels without truncation',
    tasks: ['settings', 'daily-1223', 'daily-20261223'],
    phase: 'modelsAndAssistants',
    capabilities: []
  },
  {
    id: 'MP-189',
    title: 'Archive and delete dialogs show bound scheduled task and conversation names verbatim',
    tasks: ['agents', 'scheduled-tasks', 'daily-1223', 'daily-20261223'],
    phase: 'agentRuntimes',
    capabilities: []
  },
  {
    id: 'MP-190',
    title: 'MCP JSON import dialog keeps its action buttons reachable when many validation errors are shown',
    tasks: ['mcp-skills', 'daily-1223', 'daily-20261223'],
    phase: 'integrations',
    capabilities: []
  },
  {
    id: 'MP-192',
    title:
      'MCP JSON import rejects a whole batch that repeats an existing server without partial imports and still imports a batch of new servers',
    tasks: ['mcp-skills', 'daily-1224', 'daily-20261224'],
    phase: 'integrations',
    capabilities: []
  },
  {
    id: 'MP-193',
    title: 'Context management flags a saved compression model that exists but cannot chat',
    tasks: ['settings', 'daily-1224', 'daily-20261224'],
    phase: 'settings',
    capabilities: []
  },
  {
    id: 'MP-195',
    title: 'Notes titles that already end in .md keep a single Markdown extension',
    tasks: ['notes', 'daily-1224', 'daily-20261224'],
    phase: 'notes',
    capabilities: []
  },
  {
    id: 'MP-194',
    title:
      'Rename custom conversation groups: reject names over the shared limit and keep the dialog open when saving fails',
    tasks: ['topics', 'daily-1224', 'daily-20261224'],
    phase: 'topics',
    capabilities: []
  },
  {
    id: 'MP-197',
    title:
      'Default HTML artifact view preference opens the source without mounting a preview until requested and Copy Source Code copies the whole document',
    tasks: ['chat-core', 'daily-1225', 'daily-20261225'],
    phase: 'chatCore',
    capabilities: []
  },
  {
    id: 'MP-198',
    title:
      'Scheduled task runs that are queued show as queued, not running, in the session list and the Overview Automations summary',
    tasks: ['agents', 'scheduled-tasks', 'daily-1225', 'daily-20261225'],
    phase: 'agentRuntimes',
    capabilities: []
  },
  {
    id: 'MP-199',
    title: 'Show each Agent logo on session rows when the list is grouped by work directory',
    tasks: ['agents', 'daily-1225', 'daily-20261225'],
    phase: 'agentRuntimes',
    capabilities: []
  },
  {
    id: 'MP-200',
    title:
      'Built-in assistant and product feedback avatars use the Cherry IP presets and the one-time upgrade replaces only the legacy defaults',
    tasks: ['assistants', 'daily-1225', 'daily-20261225'],
    phase: 'modelsAndAssistants',
    capabilities: []
  },
  {
    id: 'MP-201',
    title:
      'Scheduled tasks open a completed run conversation in the current tab, reuse an open conversation tab and keep a pinned tab when opening it in a new tab',
    tasks: ['agents', 'scheduled-tasks', 'daily-1225', 'daily-20261225'],
    phase: 'agentRuntimes',
    capabilities: []
  },
  {
    id: 'MP-203',
    title:
      'Branch Management previews keep the text after an embedded NUL character and still truncate long text or stay empty',
    tasks: ['chat-core', 'daily-1226', 'daily-20261226'],
    phase: 'chatCore',
    capabilities: []
  },
  {
    id: 'MP-204',
    title:
      'Scheduled run process dialog reveals a clipped task name on hover and keyboard focus, while a fitting name adds no tooltip or tab stop',
    tasks: ['agents', 'scheduled-tasks', 'daily-1226', 'daily-20261226'],
    phase: 'agentRuntimes',
    capabilities: []
  },
  {
    id: 'MP-205',
    title:
      'Re-selecting the Current Git branch in the branch picker is a silent no-op while the Git index is unreadable, while other targets still report the real failure',
    tasks: ['agents', 'daily-1226', 'daily-20261226'],
    phase: 'agentRuntimes',
    capabilities: []
  },
  {
    id: 'MP-206',
    title:
      'Saved MCP event watches show built-in pause and circuit-breaker reasons in the interface language while transport errors stay verbatim across language switches and reopening',
    tasks: ['mcp-skills', 'daily-1226', 'daily-20261226'],
    phase: 'integrations',
    capabilities: []
  },
  {
    id: 'MP-202',
    title:
      'Launchpad tile with a truncated name keeps its tooltip hidden during a keyboard drag and restores it on drop or cancel while the tile stays focused',
    tasks: ['mini-app', 'daily-1226', 'daily-20261226'],
    phase: 'basicFeatures',
    capabilities: []
  },
  {
    id: 'MP-207',
    title:
      'Error details show the saved HTTP status code exactly once when a failed chat message carries it without the number in the message text, and omit the row for missing or out-of-range statuses',
    tasks: ['chat-core', 'daily-1227', 'daily-20261227'],
    phase: 'chatCore',
    capabilities: []
  },
  {
    id: 'MP-208',
    title: 'Labs tab style defaults to floating tabs, switches to connected tabs and keeps the choice',
    tasks: ['settings', 'daily-1227', 'daily-20261227'],
    phase: 'settings',
    capabilities: []
  },
  {
    id: 'MP-209',
    title:
      'Agent workbench dock toggles move to the rightmost workbench header while it is open and return to the chat header when it closes, keeping the right and bottom docks independent',
    tasks: ['agents', 'daily-1227', 'daily-20261227'],
    phase: 'agentRuntimes',
    capabilities: []
  },
  {
    id: 'MP-210',
    title:
      'Reopening the profile avatar emoji picker with the mouse keeps it open until a selection, Escape or an outside click, which return focus to the avatar button or leave it on the clicked control',
    tasks: ['settings', 'daily-1227', 'daily-20261227'],
    phase: 'settings',
    capabilities: []
  },
  {
    id: 'MP-211',
    title: 'Agent plan history keeps the explicit hash-prefixed numeric task subject after a description-only update',
    tasks: ['agents', 'daily-1227', 'daily-20261227'],
    phase: 'agentRuntimes',
    capabilities: []
  },
  {
    id: 'MP-213',
    title: 'Scheduled task run lists group runs by actual local start day with one header per day, newest first',
    tasks: ['agents', 'daily-1228', 'daily-20261228'],
    phase: 'agentRuntimes',
    capabilities: []
  },
  {
    id: 'MP-215',
    title:
      'Resume of an MCP event trigger whose ttl has passed is refused with the expired warning and the record stays paused across reopening and restart, while an unexpired paused trigger still resumes',
    tasks: ['mcp-skills', 'daily-1228', 'daily-20261228'],
    phase: 'integrations',
    capabilities: []
  },
  {
    id: 'MP-216',
    title:
      'Plugin detail description with an unbroken URL shows Expand, reveals the full wrapped selectable text and collapses again while a fitting description shows no control',
    tasks: ['mcp-skills', 'daily-1228', 'daily-20261228'],
    phase: 'integrations',
    capabilities: []
  },
  {
    id: 'MP-214',
    title:
      'Agent workbench Bash output view keeps no action bar or footer buttons: Copy, Attach, Find, Run in background and Stop live in the header More menu without cursor settings, Find focuses its input, and completed commands lose the Agent badge',
    tasks: ['agents', 'daily-1228', 'daily-20261228'],
    phase: 'agentRuntimes',
    capabilities: []
  },
  {
    id: 'MP-212',
    title:
      'Agent prompt prediction shows the next prompt after a reply, fills the draft from the Tab badge click or the Tab key without sending, restores it after the draft is cleared or the task is reopened, dismisses it with Escape for that reply, and stops once Settings → General turns Prompt prediction off',
    tasks: ['agents', 'daily-1228', 'daily-20261228'],
    phase: 'agentRuntimes',
    capabilities: []
  },
  {
    id: 'MP-217',
    title:
      'Agent right-pane terminal keeps its last output after the shell exits with a Terminal ended status and a New terminal button that opens an inputtable shell in the same dock while the ended tab stays, and no stale rejected-input warning remains',
    tasks: ['agents', 'daily-1229', 'daily-20261229'],
    phase: 'agentRuntimes',
    capabilities: []
  },
  {
    id: 'MP-218',
    title:
      'Denied Agent Write and Bash tool rows keep the Denied decision and show the requested target: the file name as plain text without its contents or the full command as the preview title',
    tasks: ['agents', 'daily-1229', 'daily-20261229'],
    phase: 'agentRuntimes',
    capabilities: []
  },
  {
    id: 'MP-219',
    title:
      'Agent workbench keyboard close of the active tab focuses the remaining New tab trigger so the next Delete closes it as well, and a pointer close does not move focus to the active tab',
    tasks: ['agents', 'daily-1229', 'daily-20261229'],
    phase: 'agentRuntimes',
    capabilities: []
  },
  {
    id: 'MP-220',
    title:
      'A provider API key with a character outside U+0000–U+00FF shows a readable request header error in chat instead of a generic error or only the raw ByteString exception',
    tasks: ['chat-core', 'daily-1229', 'daily-20261229'],
    phase: 'chatCore',
    capabilities: []
  },
  {
    id: 'MP-222',
    title:
      "The scheduled task form shows its Session picker only for Use existing session, lists just the chosen Agent's own conversations, binds the saved task to the chosen conversation and its project, and lets the user change projects after choosing Create one on the first run",
    tasks: ['agents', 'daily-1229', 'daily-20261229'],
    phase: 'agentRuntimes',
    capabilities: []
  },
  {
    id: 'MP-223',
    title:
      'Edit Model price fields keep an incomplete numeric draft (1e- or a lone minus) on ArrowUp and ArrowDown instead of stepping onto the zero lower bound or from zero, restore the pre-edit price on blur without saving a guessed one, and still step an empty field onto the zero lower bound',
    tasks: ['settings', 'daily-1230', 'daily-20261230'],
    phase: 'settings',
    capabilities: []
  },
  {
    id: 'MP-224',
    title: 'Markdown export and copy keep nested code fences verbatim and only process the citations outside them',
    tasks: ['chat-core', 'daily-1230', 'daily-20261230'],
    phase: 'chatCore',
    capabilities: []
  },
  {
    id: 'MP-225',
    title:
      'A quota rejection that arrives with HTTP 400 shows only the quota diagnosis and recovery in the chat error card without the generic HTTP 400 request troubleshooting, while a plain bad request with the same status keeps that advice',
    tasks: ['chat-core', 'daily-1230', 'daily-20261230'],
    phase: 'chatCore',
    capabilities: []
  },
  {
    id: 'MP-226',
    title:
      'DashScope moderation HTTP 400 (code or type data_inspection_failed, the inappropriate-content sentence, or a data:-prefixed gateway frame) shows the content-filter diagnosis with the provider explanation and no HTTP 400 request advice or settings recovery, while an ordinary validation 400 keeps them',
    tasks: ['chat-core', 'daily-1230', 'daily-20261230'],
    phase: 'chatCore',
    capabilities: []
  },
  {
    id: 'MP-227',
    title:
      'Local Agents lists the built-in CodeBuddy runtime as WorkBuddy Code, keeps a user-defined name, maps the saved legacy default names and labels its CLI config files with the new name',
    tasks: ['settings', 'daily-1230', 'daily-20261230'],
    phase: 'settings',
    capabilities: []
  },
  {
    id: 'MP-228',
    title:
      'A streamed provider error whose message text starts with Error code: 400 but carries no structured status shows the HTTP 400 request diagnosis with Go to Settings and the provider text instead of the generic error, while an embedded or non-HTTP code (mid-sentence, 400ms, exited with code 429, 4000) keeps the generic diagnosis',
    tasks: ['chat-core', 'daily-1231', 'daily-20261231'],
    phase: 'chatCore',
    capabilities: []
  },
  {
    id: 'MP-230',
    title:
      'MCP JSON import deduplicates a configuration repeated inside one batch and imports it once, and still rejects a whole batch that repeats an installed server',
    tasks: ['mcp-skills', 'daily-1231', 'daily-20261231'],
    phase: 'integrations',
    capabilities: []
  },
  {
    id: 'MP-231',
    title:
      "An HTTP 400 whose current error is an ordinary parameter validation rejection keeps the bad-request diagnosis, HTTP 400 advice and settings recovery even when the same data:-prefixed SSE frame, gateway envelope or JSON body carries a previous attempt's moderation code or sentence, while a frame whose current error is the moderation rejection still shows the content-filter diagnosis",
    tasks: ['chat-core', 'daily-1231', 'daily-20261231'],
    phase: 'chatCore',
    capabilities: []
  },
  {
    id: 'MP-232',
    title:
      'Cleared secondary provider endpoint no longer offers Set as default, keeps the default chat host as its placeholder and saves without an empty host, while an account-managed endpoint without a host stays selectable',
    tasks: ['settings', 'daily-1231', 'daily-20261231'],
    phase: 'settings',
    capabilities: []
  },
  {
    id: 'MP-229',
    title:
      'Avatar picker popover in the assistant editor stays inside the viewport at the minimum window height, scrolls internally to its color row, and keeps unselected color swatches outlined while the selected one keeps only its ring',
    tasks: ['assistants', 'daily-1231', 'daily-20261231'],
    phase: 'assistants',
    capabilities: []
  },
  {
    id: 'MP-233',
    title:
      'Agent tool-approval card for a knowledge-base write (kb_manage add) lists the Knowledge base destinations per item: the knowledge base root without a folder, the folder title for a folder of the base, and readable warnings for a deleted folder or a folder of another knowledge base; Deny reports the rejection and writes nothing, Allow writes under the listed folder',
    tasks: ['agents', 'daily-0101', 'daily-20270101'],
    phase: 'agentRuntimes',
    capabilities: []
  },
  {
    id: 'MP-234',
    title:
      'Skills install dialog explains a source without skills in its header, directs MCP-only packages to Plugins and keeps the review header for packages with a skill',
    tasks: ['mcp-skills', 'daily-0101', 'daily-20270101'],
    phase: 'integrations',
    capabilities: []
  },
  {
    id: 'MP-236',
    title:
      'Dragging a Notes folder over itself or its own descendants shows no drop indicator on those rows and rejects the drop with a warning toast that leaves the folder tree unchanged, while a drop onto another folder still moves it',
    tasks: ['notes', 'daily-0101', 'daily-20270101'],
    phase: 'notes',
    capabilities: []
  },
  {
    id: 'MP-237',
    title:
      'Removing an MCP server from its detail page while its activation is still connecting shows the deletion toast and returns to the server list without the Start failed dialog, while the same startup failure without a removal still opens it',
    tasks: ['mcp-skills', 'daily-0101', 'daily-20270101'],
    phase: 'integrations',
    capabilities: []
  },
  {
    id: 'MP-238',
    title:
      'API Key Management drawer masks saved provider keys and starts every new or edited key as a password field that only its Show key / Hide key tooltip button reveals, without changing the value or saving until Save',
    tasks: ['settings', 'daily-0101', 'daily-20270101'],
    phase: 'settings',
    capabilities: []
  },
  {
    id: 'MP-239',
    title:
      'Markdown export with standardized or excluded citations keeps fenced code blocks nested in list items verbatim and four-space indented code indented, processes the list-item citations and keeps nested list indentation',
    tasks: ['chat-core', 'daily-0102', 'daily-20270102'],
    phase: 'chatCore',
    capabilities: []
  },
  {
    id: 'MP-240',
    title:
      'Markdown export of a topic with several cited answers standardizes each answer with message-scoped footnote labels so the footnotes of one answer neither override nor borrow the other answer, while a single-answer export keeps its plain footnote label',
    tasks: ['chat-core', 'daily-0102', 'daily-20270102'],
    phase: 'chatCore',
    capabilities: []
  },
  {
    id: 'MP-242',
    title:
      'Scheduled task editor shows a saved sub-minute Custom interval with its exact minutes (1.5 for 90000 ms, 1.99998 for 119999 ms) instead of 2, keeps the stored interval when saved unchanged, and saves 120000 ms once the value is changed to 2',
    tasks: ['agents', 'scheduled-tasks', 'daily-0102', 'daily-20270102'],
    phase: 'agentRuntimes',
    capabilities: []
  },
  {
    id: 'MP-243',
    title:
      "Archiving or permanently deleting the active Agent task selects the same Agent's neighbouring task in Agent and Time groupings instead of another Agent's latest task, which takes over only once the Agent has no task left",
    tasks: ['agents', 'daily-0102', 'daily-20270102'],
    phase: 'agentRuntimes',
    capabilities: []
  },
  {
    id: 'MP-241',
    title:
      'Editing and saving a nested code block in a chat reply (sh block inside a blockquote, code block indented inside a list item, four-space indented block) replaces only that block: the \\(a_i\\) formula delimiters, the - [x] Checked task and the blockquote > prefixes and list indent stay byte-for-byte, and the UI renders the new code with the rest of the message intact',
    tasks: ['chat-core', 'daily-0102', 'daily-20270102'],
    phase: 'chatCore',
    capabilities: []
  }
] as const

export type RegressionCase = (typeof REGRESSION_CASES)[number]
export type CaseId = RegressionCase['id']
export type TaskId = RegressionCase['tasks'][number]
export type PhaseId = RegressionCase['phase']
export type TaskSelection = 'all' | TaskId | readonly TaskId[]

export const TASK_IDS = [
  ...new Set([
    ...REGRESSION_CASES.map(({ tasks }) => tasks[0]),
    ...REGRESSION_CASES.flatMap(({ tasks }) => tasks.slice(1))
  ])
]
export const TASK_SELECTIONS = ['all', ...TASK_IDS] as const
export const PHASE_IDS = [...new Set(REGRESSION_CASES.map(({ phase }) => phase))]

export function parseTaskSelection(value: string): TaskSelection {
  if (value.trim() === 'all') return 'all'
  const tasks = [...new Set(value.split(',').map((task) => task.trim()))]
  if (tasks.some((task) => !TASK_IDS.includes(task as TaskId))) {
    throw new Error(`Invalid regression task selection: ${value}`)
  }
  return tasks.length === 1 ? (tasks[0] as TaskId) : (tasks as TaskId[])
}

export function serializeTaskSelection(selection: TaskSelection): string {
  return typeof selection === 'string' ? selection : selection.join(',')
}

export function resolveWorkflowTasks(inputs: Record<string, unknown>, mode: RunMode = 'branch') {
  const suite = inputs.suite ?? 'all'
  if (suite !== 'all' && suite !== 'regression' && suite !== 'smoke') {
    throw new Error(`Invalid E2E suite: ${suite}`)
  }
  if (suite === 'smoke' && mode === 'tag') {
    throw new Error('Standalone smoke requires a branch checkout')
  }

  const regression = suite !== 'smoke'
  const selection = regression ? parseTaskSelection(String(inputs.task ?? 'all')) : 'all'
  return {
    task: serializeTaskSelection(selection),
    regression: String(regression),
    prepare_mcp: regression && selectCases(selection).some(({ id }) => id === 'MCP-01') ? 'true' : 'false',
    smoke: suite !== 'regression' && mode === 'branch' ? 'all' : 'none'
  }
}

export function caseGrep(selection: TaskSelection): string | undefined {
  return selection === 'all'
    ? undefined
    : `\\[(?:${selectCases(selection)
        .map(({ id }) => id)
        .join('|')})\\]`
}

export function getCase(id: string): RegressionCase {
  const testCase = REGRESSION_CASES.find((candidate) => candidate.id === id)
  if (!testCase) throw new Error(`Unknown regression case: ${id}`)
  return testCase
}

export function selectCases(task: TaskSelection, phase?: PhaseId): RegressionCase[] {
  return REGRESSION_CASES.filter(
    (testCase) =>
      (task === 'all' ||
        testCase.tasks.some((candidate) =>
          typeof task === 'string' ? candidate === task : task.includes(candidate)
        )) &&
      (!phase || testCase.phase === phase)
  )
}

export function caseDefinition(id: CaseId) {
  const testCase = getCase(id)
  return [
    `[${id}] ${testCase.title}`,
    { tag: testCase.tasks.map((task) => `@${task}`), annotation: { type: 'regression-case', description: id } }
  ] as const
}

export function missingCapabilities(id: CaseId, capabilities: Record<string, { available: boolean }>): string[] {
  return getCase(id).capabilities.filter((name) => !capabilities[name]?.available)
}

/**
 * A case may be implemented for a subset of the platforms the regression
 * workflow runs on — native notification automation, System Events driven
 * tray and single-instance checks, and Terminal permission flows only exist on
 * macOS. Such cases declare `platforms`; runs on the other platform record
 * them as not applicable instead of executing a macOS-only implementation and
 * reporting an application failure.
 */
export function supportsPlatform(id: CaseId, platform: Platform): boolean {
  const { platforms } = getCase(id) as { platforms?: readonly Platform[] }
  return !platforms || platforms.includes(platform)
}
