import { describe, expect, it } from 'vitest'

import { BUILTIN_AGENT_ROLE, isDeletableAgentRole, isProtectedBuiltinAgentRole } from '../builtinAgent'

describe('isDeletableAgentRole', () => {
  it.each([
    { role: undefined, deletable: true },
    { role: null, deletable: true },
    { role: BUILTIN_AGENT_ROLE.ASSISTANT, deletable: true },
    { role: BUILTIN_AGENT_ROLE.SUPPORT, deletable: true },
    { role: BUILTIN_AGENT_ROLE.DOCTOR, deletable: false },
    { role: 'role-from-a-newer-version', deletable: false },
    { role: 'toString', deletable: false }
  ])('is $deletable for role $role', ({ role, deletable }) => {
    expect(isDeletableAgentRole(role)).toBe(deletable)
  })

  it('leaves every built-in role protected, so deletable ones keep their other restrictions', () => {
    expect(Object.values(BUILTIN_AGENT_ROLE).filter((role) => !isProtectedBuiltinAgentRole(role))).toEqual([])
  })
})
