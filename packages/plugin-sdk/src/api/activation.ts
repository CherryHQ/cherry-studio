import { type AbortSignalLike, PluginError, PluginErrorCode } from '../shared'

export type Activation = ReturnType<typeof createActivation>

export function createActivation(lifetime: AbortSignalLike) {
  function assertActive() {
    if (lifetime.aborted) throw new PluginError(PluginErrorCode.UNAVAILABLE, 'Plugin has been disabled')
  }
  function bind<Args extends unknown[], Result>(call: (...args: Args) => Promise<Result>) {
    return async (...args: Args) => {
      assertActive()
      return call(...args)
    }
  }
  return { lifetime, assertActive, bind }
}
