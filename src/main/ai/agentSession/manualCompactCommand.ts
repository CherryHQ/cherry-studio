export function getManualCompactionTurn(agentType: string, content: string, systemReminder: boolean) {
  if (systemReminder || agentType !== 'pi-durable') return undefined
  const trimmed = content.trim()
  if (!/^\/compact(?:\s|$)/.test(trimmed)) return undefined
  return { instructions: trimmed.slice('/compact'.length).trim() }
}
