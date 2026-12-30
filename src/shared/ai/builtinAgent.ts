export const BUILTIN_AGENT_ROLE = {
  ASSISTANT: 'assistant',
  SUPPORT: 'support',
  DOCTOR: 'doctor'
} as const

export const CHERRY_SUPPORT_AGENT_ID = 'cherry-support'

export type BuiltinAgentRole = (typeof BUILTIN_AGENT_ROLE)[keyof typeof BUILTIN_AGENT_ROLE]

export function isProtectedBuiltinAgentRole(role: unknown): role is BuiltinAgentRole {
  return Object.values(BUILTIN_AGENT_ROLE).includes(role as BuiltinAgentRole)
}

/** A new role does not compile until it is listed here. */
const BUILTIN_AGENT_ROLE_DELETABLE: Record<BuiltinAgentRole, boolean> = {
  [BUILTIN_AGENT_ROLE.ASSISTANT]: true,
  [BUILTIN_AGENT_ROLE.SUPPORT]: true,
  [BUILTIN_AGENT_ROLE.DOCTOR]: false
}

/**
 * Whether the user may archive or delete an Agent with this `builtin_role`. Agents without a role
 * always can be; a role this version does not know cannot. Independent of `isProtectedBuiltinAgentRole`.
 */
export function isDeletableAgentRole(role: unknown): boolean {
  if (role === undefined || role === null) return true
  return isProtectedBuiltinAgentRole(role) && BUILTIN_AGENT_ROLE_DELETABLE[role]
}

/** Agents whose runtime ignores user-installed skills and only loads the skills bundled with them. */
export function isSealedBuiltinAgentRole(role: unknown): boolean {
  return role === BUILTIN_AGENT_ROLE.SUPPORT || role === BUILTIN_AGENT_ROLE.DOCTOR
}
