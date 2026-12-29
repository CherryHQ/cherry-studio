import { InMemoryTaskStore } from '@main/ai/mcp/extensions/tasks'

const sharedCherryBuiltinTaskStore = new InMemoryTaskStore()

/** Process-scoped SEP-2663 store shared by in-process Cherry built-in MCP servers so detached tasks survive session close. */
export function getCherryBuiltinTaskStore(): InMemoryTaskStore {
  return sharedCherryBuiltinTaskStore
}

export function closeCherryBuiltinTaskStore(): void {
  sharedCherryBuiltinTaskStore.close()
}
