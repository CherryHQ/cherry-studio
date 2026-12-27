import { fileURLToPath } from 'node:url'

export const nativeTypeScriptCli = fileURLToPath(
  new URL('./bin/tsc', import.meta.resolve('@typescript/native/package.json'))
)
