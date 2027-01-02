import { createHash } from 'node:crypto'

const RESPONSES_TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]+$/
const RESPONSES_TOOL_NAME_MAX_LENGTH = 64
const TOOL_NAME_HASH_LENGTH = 12

export function isBlankToolName(name: unknown): boolean {
  return typeof name !== 'string' || name.trim().length === 0
}

export function isResponsesCompatibleToolName(name: string): boolean {
  return name.length <= RESPONSES_TOOL_NAME_MAX_LENGTH && RESPONSES_TOOL_NAME_PATTERN.test(name)
}

export function buildResponsesToolName(name: string, reserved: ReadonlyMap<string, unknown>): string {
  const sanitized = Array.from(name, (char) => (RESPONSES_TOOL_NAME_PATTERN.test(char) ? char : '_')).join('') || '_'
  const prefix = sanitized.slice(0, RESPONSES_TOOL_NAME_MAX_LENGTH - TOOL_NAME_HASH_LENGTH - 1)
  for (let attempt = 0; ; attempt++) {
    const hash = createHash('sha1').update(`${name}\0${attempt}`).digest('hex').slice(0, TOOL_NAME_HASH_LENGTH)
    const candidate = `${prefix}_${hash}`
    if (!reserved.has(candidate)) return candidate
  }
}
