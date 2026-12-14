/**
 * Framing for messages the scheduler injects into an agent session.
 *
 * Scheduled triggers are not user messages. Without framing, the agent reads the
 * stored instruction as a fresh user request and replies in the wrong perspective
 * (e.g. "Thanks for the reminder" for "Remind me to drink water"). Heartbeat and
 * regular scheduled tasks share this helper so the framing stays consistent.
 */

export type ScheduledTriggerKind = 'task' | 'heartbeat'

export function frameScheduledTrigger(input: {
  kind: ScheduledTriggerKind
  taskName?: string | null
  instruction: string
}): string {
  const instruction = input.instruction.trim()

  if (input.kind === 'heartbeat') {
    return [
      '[Heartbeat]',
      'This is a periodic heartbeat. The instructions below are from your heartbeat.md file.',
      'Process each item, take action where possible, and use the notify tool to alert the user of important results.',
      '',
      '---',
      instruction
    ].join('\n')
  }

  const lines = [
    '[System: Scheduled task trigger]',
    '',
    'This is an automated run fired by the scheduler. The user is NOT sending you a new message and does not read this run.',
    'The user previously set up this task and asked you to do the following at this time:',
    ''
  ]
  if (input.taskName?.trim()) lines.push(`  Task name: ${input.taskName.trim()}`)
  lines.push(`  User's instruction: "${instruction}"`, '')
  lines.push(
    "Now is the scheduled time. Carry out the user's instruction directly.",
    '',
    'When you are done, end the run with a final reply that is only a JSON object with two fields:',
    '- "summary": one sentence for the user about what this run did. It appears in the task\'s run history.',
    '- "report": what the Agent in the user\'s conversation should tell the user: the reminder to deliver, the results, or what needs the user\'s attention. Write it as information for that Agent, which relays it to the user. Use null when nothing is worth telling the user this time.',
    'Write nothing outside the JSON object.'
  )
  return lines.join('\n')
}
