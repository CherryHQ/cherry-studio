// Each adapter exercises the same user choices. Expectations are independent of the policy implementation.
export const mcpApprovalCases = [
  ['default', false, 'auto', 'deny'],
  ['default', true, 'auto', 'allow'],
  ['default', true, 'prompt', 'ask'],
  ['acceptEdits', true, 'auto', 'allow'],
  ['acceptEdits', true, 'prompt', 'ask'],
  ['auto', true, 'auto', 'allow'],
  ['auto', true, 'prompt', 'ask'],
  ['bypassPermissions', true, 'auto', 'allow'],
  ['bypassPermissions', true, 'prompt', 'allow'],
  ['bypassPermissions', false, 'auto', 'deny'],
  ['plan', true, 'auto', 'deny'],
  ['plan', true, 'prompt', 'deny']
] as const
