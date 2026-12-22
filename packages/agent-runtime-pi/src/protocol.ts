export interface PiImage {
  type: 'image'
  data: string
  mimeType: string
}
type Level = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
type Mode = 'all' | 'one-at-a-time'
type Model = { provider: string; id: string; name: string; contextWindow: number }
type Navigation = { cancelled: boolean }
type Queue = { disposition: 'handled' | 'queued' }
type Entry = { id: string; type: string; parentId: string | null; timestamp: string }
interface Tree {
  entry: Entry
  children: Tree[]
  label?: string
}

export interface PiCommands {
  prompt(
    message: string,
    images?: PiImage[],
    streamingBehavior?: 'steer' | 'followUp'
  ): Promise<{ disposition: 'started' | Queue['disposition'] }>
  steer(message: string, images?: PiImage[]): Promise<Queue>
  follow_up(message: string, images?: PiImage[]): Promise<Queue>
  abort(): Promise<void>
  clear_queue(): Promise<{ steering: string[]; followUp: string[] }>
  new_session(parentSession?: string): Promise<Navigation>
  get_state(): Promise<{
    sessionId: string
    sessionFile?: string
    sessionName?: string
    model?: Model
    thinkingLevel: Level
    isStreaming: boolean
    isCompacting: boolean
    steeringMode: Mode
    followUpMode: Mode
    autoCompactionEnabled: boolean
    messageCount: number
    pendingMessageCount: number
  }>
  set_model(provider: string, modelId: string): Promise<Model>
  cycle_model(): Promise<{ model: Model; thinkingLevel: Level; isScoped: boolean } | null>
  get_available_models(): Promise<{ models: Model[] }>
  set_thinking_level(level: Level): Promise<void>
  cycle_thinking_level(): Promise<{ level: Level } | null>
  get_available_thinking_levels(): Promise<{ levels: Level[] }>
  set_steering_mode(mode: Mode): Promise<void>
  set_follow_up_mode(mode: Mode): Promise<void>
  compact(
    customInstructions?: string
  ): Promise<{ summary: string; firstKeptEntryId: string; tokensBefore: number; details?: unknown }>
  set_auto_compaction(enabled: boolean): Promise<void>
  set_auto_retry(enabled: boolean): Promise<void>
  abort_retry(): Promise<void>
  bash(
    command: string,
    excludeFromContext?: boolean
  ): Promise<{
    output: string
    exitCode?: number
    cancelled: boolean
    truncated: boolean
    fullOutputPath?: string
    fullOutputError?: string
  }>
  abort_bash(): Promise<void>
  get_session_stats(): Promise<{
    sessionId: string
    sessionFile?: string
    userMessages: number
    assistantMessages: number
    toolCalls: number
    toolResults: number
    totalMessages: number
    tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number }
    cost: number
    contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null }
  }>
  export_html(outputPath?: string): Promise<{ path: string }>
  switch_session(sessionPath: string): Promise<Navigation>
  fork(entryId: string): Promise<Navigation & { text: string }>
  clone(): Promise<Navigation>
  get_fork_messages(): Promise<{ messages: { entryId: string; text: string }[] }>
  get_entries(since?: string): Promise<{ entries: Entry[]; leafId: string | null }>
  get_tree(): Promise<{ tree: Tree[]; leafId: string | null }>
  get_last_assistant_text(): Promise<{ text: string | null }>
  set_session_name(name: string): Promise<void>
  get_messages(): Promise<{ messages: { role: string; content?: unknown }[] }>
  get_commands(): Promise<{
    commands: { name: string; description?: string; source: 'extension' | 'prompt' | 'skill'; sourceInfo: unknown }[]
  }>
}
