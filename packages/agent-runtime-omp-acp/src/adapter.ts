import { acpConfigRecord, type AcpYamlModelProfile } from '@cherrystudio/agent-runtime-acp/profile'
import type { AcpHarnessAdapter } from '@cherrystudio/agent-runtime-acp/v1'

import { projectOmpToolCall } from './tools'

export const ompModelProfile: AcpYamlModelProfile<'omp-settings'> = {
  format: 'yaml',
  target: 'omp-settings',
  readModel(doc) {
    const provider = doc.getIn(['defaultProvider'])
    const model = doc.getIn(['defaultModel'])
    if (typeof model !== 'string' || !model) return undefined
    return typeof provider === 'string' && provider ? `${provider}/${model}` : model
  },
  writeModel(doc, model) {
    const slash = model?.indexOf('/') ?? -1
    if (model && slash > 0 && slash < model.length - 1) {
      doc.setIn(['defaultProvider'], model.slice(0, slash))
      doc.setIn(['defaultModel'], model.slice(slash + 1))
    } else {
      if (doc.hasIn(['defaultProvider'])) doc.deleteIn(['defaultProvider'])
      if (model !== undefined) doc.setIn(['defaultModel'], model)
      else if (doc.hasIn(['defaultModel'])) doc.deleteIn(['defaultModel'])
    }
  }
}

const ompMessageCommands = new Set(['annotate', 'commit', 'force', 'green', 'init', 'ratchet', 'review'])

export const ompAcpAdapter: AcpHarnessAdapter = {
  projectToolCall: projectOmpToolCall,
  bind: ({ agent, sessionId, initializeMetadata }) => {
    const steering = acpConfigRecord(initializeMetadata?.steering)
    return {
      describeCommand: ({ name }) => {
        if (/^skill:\S+$/.test(name)) return { skill: true }
        if (name === 'compact') return { argsAsMessage: true }
        return ompMessageCommands.has(name) ? { submitAsMessage: true } : undefined
      },
      ...(steering?.supported === true && {
        steer: {
          whenIdle: 'reject',
          async submit({ inputId, content }) {
            try {
              const response = acpConfigRecord(await agent.request('_session/steering', { sessionId, prompt: content }))
              if (response?.outcome === 'injected')
                return { status: 'acknowledged', inputId, facts: ['accepted', 'placed'] }
              if (response?.outcome === 'promptRequired')
                return {
                  status: 'rejected',
                  inputId,
                  error: { operation: 'steer', code: 'no-active-turn', message: 'OMP requires a new prompt' }
                }
              if (response?.outcome === 'failed')
                return {
                  status: 'rejected',
                  inputId,
                  error: {
                    operation: 'steer',
                    code: 'refused',
                    message:
                      typeof response.reason === 'string' && response.reason ? response.reason : 'OMP refused steer'
                  }
                }
            } catch (error) {
              if (error instanceof Error && 'code' in error && (error.code === -32601 || error.code === -32602))
                return {
                  status: 'rejected',
                  inputId,
                  error: { operation: 'steer', code: 'refused', message: error.message }
                }
            }
            return {
              status: 'unknown',
              inputId,
              error: { operation: 'steer', code: 'missing-receipt', message: 'OMP did not confirm steer admission' }
            }
          }
        }
      })
    }
  }
}
