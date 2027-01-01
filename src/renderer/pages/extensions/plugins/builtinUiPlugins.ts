import type { UiPluginModule } from '@renderer/utils/pluginUi'

import { liveInterpreterUi } from './liveInterpreter/liveInterpreterUi'

const builtinUiPlugins: readonly UiPluginModule[] = [liveInterpreterUi]

/** Interface modules that ship with Cherry Studio, for every window that shows plugins. */
export const getBuiltinUiPlugins = () => builtinUiPlugins
