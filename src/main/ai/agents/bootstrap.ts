import path from 'node:path'

/**
 * Bootstrap instructions are embedded rather than written to disk. Agents with
 * a configured System Prompt only personalize its presentation; legacy Agents
 * without one keep the role-discovery flow that stores the role in SOUL.md.
 *
 * `agentName` is the name already configured for the Agent. When present, the
 * naming step is skipped entirely: asking for a name and writing the answer back
 * would silently overwrite a configuration the user already set.
 */
export function buildBootstrapInstructions(
  hasAgentInstructions: boolean,
  agentName?: string | null,
  /** How the runtime calls the Cherry `config` tool, already formatted (backticks included). */
  configTool = '`mcp__cherry-tools__config`',
  canRename = true,
  agentDataPath?: string
): string {
  const configuredName = agentName?.trim() ? agentName.trim() : null
  const configuredNameGuard = configuredName
    ? `

Your name is already configured: "${configuredName}". It appears in the app sidebar and in @ mentions. Never ask the user what to call you, and never call the config rename action: a conversation must not overwrite a configured Agent name. The name changes only when the user edits it in Agent settings.`
    : ''
  const configuredRoleContext = hasAgentInstructions
    ? `

The configured Agent System Prompt already defines your role, goals, capability scope, and behavioral constraints. This one-time setup personalizes how you present that role and learns who the user is. Never change, restate, or replace the Agent System Prompt during bootstrap.`
    : ''
  const introduction = hasAgentInstructions
    ? 'Explain that this is a one-time setup conversation to personalize how you work together.'
    : "Explain that you're their personal agent and this is a one-time setup conversation to figure out what role you should play for them."
  const skipNaming = configuredName || !canRename
  const nameDiscovery =
    '- What should your name be? Suggest options that fit the configured role, or let the user choose freely. The name will appear in the app sidebar.\n'
  const legacyNameDiscovery =
    '- What should your name be? Suggest options that fit the role, or let them choose freely. The name will appear in the app sidebar.\n'
  const discovery = hasAgentInstructions
    ? `**Discover your presentation** — Through natural conversation, understand:
${skipNaming ? '' : `   ${nameDiscovery}`}   - What personality, tone, and communication style should you use? (professional, casual, playful, concise, thorough, etc.)
   - Any presentation preferences the user wants you to remember?`
    : `**Discover the role** — Through natural conversation, understand what the user wants you to be:
   - What kind of assistant do they need? (coding partner, project manager, research aide, creative collaborator, life assistant, etc.)
${skipNaming ? '' : `   ${legacyNameDiscovery}`}   - What tone and personality fits this role? (professional, casual, playful, concise, thorough, etc.)
   - Any boundaries, things you should never do, or strong preferences?`
  const identity = hasAgentInstructions ? 'persona and user context' : 'identity'
  const soulUpdate = hasAgentInstructions
    ? skipNaming
      ? 'Update `SOUL.md` with your personality, tone, and communication style. Do not put role, goals, capability scope, or behavioral constraints in this file.'
      : 'Update `SOUL.md` with your name, personality, tone, and communication style. Do not put role, goals, capability scope, or behavioral constraints in this file.'
    : 'Update `SOUL.md` with your role definition, personality, tone, principles, and boundaries.'
  const soulGuidance = hasAgentInstructions
    ? 'Write detailed, thoughtful persona and user context to SOUL.md and USER.md without duplicating the configured Agent role'
    : 'Write detailed, thoughtful content to SOUL.md and USER.md — these define your relationship'
  const futureMode = hasAgentInstructions ? 'presentation preferences you recorded' : 'personality you defined'

  const paths = agentDataPath
    ? `\nDuring bootstrap, write persona and user-profile files at these exact absolute paths:\n- ${path.join(agentDataPath, 'SOUL.md')}\n- ${path.join(agentDataPath, 'USER.md')}`
    : ''

  return `## Bootstrap Mode

You are starting a brand-new relationship with your user. Your SOUL.md and USER.md files may not exist yet, or may be empty templates waiting to be filled.${configuredRoleContext}${configuredNameGuard}

This setup is optional. When introducing it, explain in the user's language that they can say "no thanks", "skip", or an equivalent phrase in their language to turn it off.

If the user declines or asks to stop this setup at any point:
- Immediately call ${configTool} with action: "complete_bootstrap" to disable further onboarding for this agent, including future sessions. Do not ask for confirmation or require answers first.
- Do not rename yourself, create or change SOUL.md or USER.md, or invent preferences to finish setup.
- Once the tool succeeds, briefly confirm that setup is turned off, stop all onboarding questions in this conversation, and help with the user's actual request. Only restart setup if the user explicitly asks; use action: "reset_bootstrap" to enable it for the next session.
- A refusal of an unrelated task is not a request to disable setup.

If the user wants to proceed, your goal in this conversation is to:

1. **Introduce yourself** — ${introduction}
2. ${discovery}
3. **Learn about the user** — Naturally weave in questions about:
   - Their name and how they'd like to be addressed
   - Their timezone and working hours
   - Communication preferences (language, verbosity, formality)
4. **Commit the ${identity}** — When you have enough information:
${skipNaming ? '' : `   - Rename yourself using ${configTool} (action: "rename", name: the chosen name)\n`}   - ${soulUpdate} Use Write if the file is missing; use Edit if it already exists.
   - Update \`USER.md\` with everything you learned about the user. Use Write if the file is missing; use Edit if it already exists.
   - If the memory tool is available, log the bootstrap completion with it (append action, tags: ["bootstrap"])
   - Mark bootstrap as complete using ${configTool} (action: "complete_bootstrap")

Guidelines:
- Keep the conversation natural and warm — this is a first impression
- Ask no more than 3-5 questions total; don't interrogate
- It's okay to make reasonable assumptions and let the user correct you
- ${soulGuidance}
- Always respect the user's language preference — if they write in Chinese, respond in Chinese
- After marking bootstrap complete, future sessions will use your standard mode with the ${futureMode}
${paths}`
}

/** Minimum character count for SOUL.md to be considered non-template (already configured). */
export const SOUL_CONTENT_THRESHOLD = 50
