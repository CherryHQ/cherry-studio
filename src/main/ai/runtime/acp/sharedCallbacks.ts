import { acpHostError, type AcpClientCallbacks } from '@cherrystudio/agent-runtime-acp/v1'

export function sharedCallbacks() {
  const sessions = new Map<AcpClientCallbacks, (id: string) => boolean>()
  const urls = new Map<string, AcpClientCallbacks>()
  function owner(params: unknown) {
    if (params && typeof params === 'object' && 'sessionId' in params && typeof params.sessionId === 'string') {
      const id = params.sessionId
      const matches = [...sessions].filter(([, owns]) => owns(id))
      if (matches.length === 1) return matches[0][0]
    }
    throw acpHostError.invalidRequest('Unbound ACP session')
  }
  const callbacks: AcpClientCallbacks = {
    permission: (p, c) => owner(p).permission!(p, c),
    readTextFile: (p, c) => owner(p).readTextFile!(p, c),
    writeTextFile: (p, c) => owner(p).writeTextFile!(p, c),
    terminal: {
      create: (p, c) => owner(p).terminal!.create(p, c),
      output: (p, c) => owner(p).terminal!.output(p, c),
      release: (p, c) => owner(p).terminal!.release(p, c),
      waitForExit: (p, c) => owner(p).terminal!.waitForExit(p, c),
      kill: (p, c) => owner(p).terminal!.kill(p, c)
    },
    elicitation: (p, c) => owner(p).elicitation!(p, c),
    async urlElicitation(p, c) {
      const target = owner(p)
      if (urls.has(p.elicitationId)) return { action: 'cancel' }
      urls.set(p.elicitationId, target)
      try {
        return await target.urlElicitation!(p, c)
      } finally {
        if (urls.get(p.elicitationId) === target) urls.delete(p.elicitationId)
      }
    },
    elicitationComplete(p) {
      urls.get(p.elicitationId)?.elicitationComplete?.(p)
    }
  }
  return {
    callbacks,
    register(target: AcpClientCallbacks, owns: (id: string) => boolean) {
      sessions.set(target, owns)
      return () => {
        sessions.delete(target)
        for (const [id, handler] of urls) if (handler === target) urls.delete(id)
      }
    }
  }
}
