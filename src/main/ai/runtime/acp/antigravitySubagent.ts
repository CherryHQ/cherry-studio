import fs from 'node:fs/promises'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'

import {
  ANTIGRAVITY_UUID_PATTERN,
  type AntigravitySwarmBoardMessage,
  type AntigravitySwarmMemberSnapshot,
  type AntigravitySwarmPlanSnapshot,
  type AntigravitySwarmPlanThread,
  type AntigravitySwarmWatcher,
  type AntigravityTranscriptWatcher
} from '@cherrystudio/agent-runtime-antigravity-acp'

const DEFAULT_POLL_INTERVAL_MS = 300
const MAX_CHUNK_BYTES = 4 * 1024 * 1024
const MAX_MEMBERS_BYTES = 2 * 1024 * 1024

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readOptionalString(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed) return trimmed
    }
  }
  return undefined
}

function parseMembersSnapshot(raw: string): { title?: string; members: AntigravitySwarmMemberSnapshot[] } | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!isPlainRecord(parsed) || !isPlainRecord(parsed.members)) return undefined
  const title = readOptionalString(parsed, 'title')
  const members: AntigravitySwarmMemberSnapshot[] = []
  for (const [name, value] of Object.entries(parsed.members)) {
    if (!name.trim() || !isPlainRecord(value)) continue
    const conversationId = readOptionalString(value, 'conversation_id', 'conversationId')
    if (!conversationId || !ANTIGRAVITY_UUID_PATTERN.test(conversationId)) continue
    const rawParentId = readOptionalString(
      value,
      'spawner_conversation_id',
      'parent_conversation_id',
      'parentConversationId'
    )
    const parentConversationId = rawParentId && ANTIGRAVITY_UUID_PATTERN.test(rawParentId) ? rawParentId : undefined
    const role = readOptionalString(value, 'role')
    const phase = readOptionalString(value, 'phase')
    const desiredState = readOptionalString(value, 'desired_state', 'desiredState')
    const wakeMode = readOptionalString(value, 'wake_mode', 'wakeMode')
    const model = readOptionalString(value, 'applied_model', 'model', 'desired_model')
    const workspaceMode = readOptionalString(value, 'workspace_mode', 'workspaceMode')
    const workspace = readOptionalString(value, 'workspace')
    members.push({
      name: name.trim(),
      conversationId,
      ...(parentConversationId && { parentConversationId }),
      ...(role && { role }),
      ...(phase && { phase }),
      ...(desiredState && { desiredState }),
      ...(wakeMode && { wakeMode }),
      ...(typeof value.killed === 'boolean' && { killed: value.killed }),
      ...(model && { model }),
      ...(workspaceMode && { workspaceMode }),
      ...(workspace && { workspace })
    })
  }
  return { ...(title && { title }), members }
}

function parsePlanSnapshot(raw: string): AntigravitySwarmPlanSnapshot | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!isPlainRecord(parsed)) return undefined
  const goalRecord = isPlainRecord(parsed.goal) ? parsed.goal : undefined
  const goalTitle = goalRecord ? readOptionalString(goalRecord, 'title') : undefined
  const goalLine = goalRecord ? readOptionalString(goalRecord, 'line') : undefined
  const tasks: Record<string, string> = {}
  if (isPlainRecord(parsed.tasks)) {
    for (const [key, value] of Object.entries(parsed.tasks)) {
      if (key.trim() && typeof value === 'string' && value.trim()) {
        tasks[key.trim()] = value.trim()
      }
    }
  }
  const threads: AntigravitySwarmPlanThread[] = []
  if (Array.isArray(parsed.threads)) {
    for (const item of parsed.threads) {
      if (!isPlainRecord(item)) continue
      const id = readOptionalString(item, 'id')
      const title = readOptionalString(item, 'title')
      const goal = readOptionalString(item, 'goal')
      const taskNames = Array.isArray(item.tasks)
        ? item.tasks
            .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
            .map((entry) => entry.trim())
        : []
      if (!id || !title || taskNames.length === 0) continue
      threads.push({ id, title, ...(goal && { goal }), tasks: taskNames })
    }
  }
  if (!goalTitle && !goalLine && Object.keys(tasks).length === 0 && threads.length === 0) return undefined
  return {
    ...((goalTitle || goalLine) && {
      goal: { ...(goalTitle && { title: goalTitle }), ...(goalLine && { line: goalLine }) }
    }),
    ...(Object.keys(tasks).length > 0 && { tasks }),
    ...(threads.length > 0 && { threads })
  }
}

function parseBoardLine(line: string): AntigravitySwarmBoardMessage | undefined {
  const trimmed = line.trim()
  if (!trimmed || !trimmed.startsWith('{')) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return undefined
  }
  if (!isPlainRecord(parsed)) return undefined
  if (typeof parsed.seq !== 'number' || !Number.isFinite(parsed.seq)) return undefined
  const agent = readOptionalString(parsed, 'agent')
  if (!agent || typeof parsed.text !== 'string') return undefined
  const time = readOptionalString(parsed, 'time')
  const kind = readOptionalString(parsed, 'kind')
  const channel = readOptionalString(parsed, 'channel')
  return {
    seq: parsed.seq,
    agent,
    text: parsed.text,
    ...(time && { time }),
    ...(kind && { kind }),
    ...(channel && { channel })
  }
}

export function createAntigravityTranscriptWatcher(
  brainDir: string | (() => string),
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS
): AntigravityTranscriptWatcher {
  return (sessionId, onLines) => {
    if (!ANTIGRAVITY_UUID_PATTERN.test(sessionId)) return () => {}
    const resolvedDir = typeof brainDir === 'function' ? brainDir() : brainDir
    const transcriptPath = path.join(resolvedDir, sessionId, '.system_generated', 'logs', 'transcript.jsonl')
    const decoder = new StringDecoder('utf8')
    let offset = 0
    let remainder = ''
    let reading = false
    let pendingRead = false
    let disposed = false

    const poll = async (): Promise<void> => {
      if (disposed) return
      if (reading) {
        pendingRead = true
        return
      }
      reading = true
      let handle: fs.FileHandle | undefined
      try {
        handle = await fs.open(transcriptPath, 'r')
        const { size } = await handle.stat()
        if (size < offset) {
          offset = 0
          remainder = ''
        }
        while (!disposed && size > offset) {
          const toRead = Math.min(size - offset, MAX_CHUNK_BYTES)
          const buffer = Buffer.allocUnsafe(toRead)
          const { bytesRead } = await handle.read(buffer, 0, toRead, offset)
          if (bytesRead <= 0) break
          offset += bytesRead
          remainder += decoder.write(buffer.subarray(0, bytesRead))
          const parts = remainder.split(/\r?\n/)
          remainder = parts.pop() ?? ''
          const lines = parts.filter((line) => line.length > 0)
          if (lines.length > 0 && !disposed) onLines(lines)
        }
      } catch {
        // Transcript files appear lazily while Antigravity initializes a session or child.
      } finally {
        await handle?.close().catch(() => {})
        reading = false
        if (pendingRead && !disposed) {
          pendingRead = false
          void poll()
        }
      }
    }

    const timer = setInterval(() => {
      void poll()
    }, pollIntervalMs)
    timer.unref?.()
    void poll()

    return () => {
      disposed = true
      clearInterval(timer)
    }
  }
}

export function createAntigravitySwarmWatcher(
  brainDir: string | (() => string),
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS
): AntigravitySwarmWatcher {
  return (sessionId, onEvent) => {
    if (!ANTIGRAVITY_UUID_PATTERN.test(sessionId)) return () => {}
    const resolvedDir = typeof brainDir === 'function' ? brainDir() : brainDir
    const swarmDir = path.join(resolvedDir, sessionId, '.system_generated', 'swarm')
    const membersPath = path.join(swarmDir, 'members.json')
    const planPath = path.join(swarmDir, 'plan.json')
    const boardPath = path.join(swarmDir, 'board.jsonl')
    const decoder = new StringDecoder('utf8')
    let lastMembersMtimeMs = -1
    let lastMembersSize = -1
    let lastMembersRaw = ''
    let lastPlanMtimeMs = -1
    let lastPlanSize = -1
    let lastPlanRaw = ''
    let boardOffset = 0
    let boardRemainder = ''
    let reading = false
    let pendingRead = false
    let disposed = false

    const pollMembers = async (): Promise<void> => {
      try {
        const stat = await fs.stat(membersPath)
        if (stat.size <= 0 || stat.size > MAX_MEMBERS_BYTES) return
        if (stat.mtimeMs === lastMembersMtimeMs && stat.size === lastMembersSize) return
        const raw = await fs.readFile(membersPath, 'utf8')
        if (disposed) return
        lastMembersMtimeMs = stat.mtimeMs
        lastMembersSize = stat.size
        if (raw === lastMembersRaw) return
        const snapshot = parseMembersSnapshot(raw)
        if (!snapshot) return
        lastMembersRaw = raw
        onEvent({ kind: 'members', ...(snapshot.title && { title: snapshot.title }), members: snapshot.members })
      } catch {
        // Swarm roster files appear lazily once a session initializes a swarm.
      }
    }

    const pollPlan = async (): Promise<void> => {
      try {
        const stat = await fs.stat(planPath)
        if (stat.size <= 0 || stat.size > MAX_MEMBERS_BYTES) return
        if (stat.mtimeMs === lastPlanMtimeMs && stat.size === lastPlanSize) return
        const raw = await fs.readFile(planPath, 'utf8')
        if (disposed) return
        lastPlanMtimeMs = stat.mtimeMs
        lastPlanSize = stat.size
        if (raw === lastPlanRaw) return
        const plan = parsePlanSnapshot(raw)
        if (!plan) return
        lastPlanRaw = raw
        onEvent({ kind: 'plan', plan })
      } catch {
        // Swarm plan files are optional and written by the coordinator after adding workers.
      }
    }

    const pollBoard = async (): Promise<void> => {
      let handle: fs.FileHandle | undefined
      try {
        handle = await fs.open(boardPath, 'r')
        const { size } = await handle.stat()
        if (size < boardOffset) {
          boardOffset = 0
          boardRemainder = ''
        }
        while (!disposed && size > boardOffset) {
          const toRead = Math.min(size - boardOffset, MAX_CHUNK_BYTES)
          const buffer = Buffer.allocUnsafe(toRead)
          const { bytesRead } = await handle.read(buffer, 0, toRead, boardOffset)
          if (bytesRead <= 0) break
          boardOffset += bytesRead
          boardRemainder += decoder.write(buffer.subarray(0, bytesRead))
          const parts = boardRemainder.split(/\r?\n/)
          boardRemainder = parts.pop() ?? ''
          const messages: AntigravitySwarmBoardMessage[] = []
          for (const line of parts) {
            const parsed = parseBoardLine(line)
            if (parsed) messages.push(parsed)
          }
          if (messages.length > 0 && !disposed) onEvent({ kind: 'board', messages })
        }
      } catch {
        // Swarm board files appear lazily once the first brief or message is posted.
      } finally {
        await handle?.close().catch(() => {})
      }
    }

    const poll = async (): Promise<void> => {
      if (disposed) return
      if (reading) {
        pendingRead = true
        return
      }
      reading = true
      try {
        await pollPlan()
        if (!disposed) await pollMembers()
        if (!disposed) await pollBoard()
      } finally {
        reading = false
        if (pendingRead && !disposed) {
          pendingRead = false
          void poll()
        }
      }
    }

    const timer = setInterval(() => {
      void poll()
    }, pollIntervalMs)
    timer.unref?.()
    void poll()

    return () => {
      disposed = true
      clearInterval(timer)
    }
  }
}
