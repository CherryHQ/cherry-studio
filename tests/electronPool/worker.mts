import { fromJSON, type SerovalJSON, toJSON } from 'seroval'

// Vitest's own fork entry keeps its exit and disconnect handling; only the channel encoding changes.
const send = process.send!.bind(process) as (message: unknown) => boolean
process.send = (message: unknown) => send(toJSON(message))

const emit = process.emit.bind(process) as (event: string, ...args: unknown[]) => boolean
process.emit = ((event: string, ...args: unknown[]) =>
  event === 'message' ? emit(event, fromJSON(args[0] as SerovalJSON)) : emit(event, ...args)) as typeof process.emit

// Tests start child processes through process.execPath. Point it at the system Node:
// without ELECTRON_RUN_AS_NODE in the child's environment, Electron opens as an app.
const [entrypoint, systemNode] = process.argv.splice(2)
process.execPath = systemNode
delete process.env.ELECTRON_RUN_AS_NODE

await import(entrypoint)
