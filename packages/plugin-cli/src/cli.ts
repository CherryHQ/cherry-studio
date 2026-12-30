#!/usr/bin/env node
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'

import { communityPackage } from '@cherrystudio/agent-plugin-format/archive'

import { communityPolicy, packageDirectory, verifyPackage } from './archive'
import { initProject } from './init'
import { validateProject } from './project'

const usage = `Usage: cherry-plugin <command>
  init [directory] [--name owner.plugin] [--worker] [--page]
  build [--watch]
  validate <plugin.json | directory>
  pack <directory> <output.tgz>
  verify <archive.tgz> [--integrity sha512-...]`

async function run([command, ...args]: string[]) {
  if (command === '--help' || command === '-h' || !command) return console.log(usage)
  if (command === 'init') {
    const { positionals, values } = parseArgs({
      args,
      allowPositionals: true,
      options: { name: { type: 'string' }, worker: { type: 'boolean' }, page: { type: 'boolean' } }
    })
    if (positionals.length > 1) throw new Error(usage)
    return initProject(resolve(positionals[0] ?? '.'), values)
  }
  if (command === 'build') {
    const { values } = parseArgs({ args, options: { watch: { type: 'boolean' } } })
    const { build } = await import('vite')
    await build({ mode: 'server', build: values.watch ? { watch: {} } : {} })
    return
  }
  if (command === 'validate' && args.length === 1) {
    const {
      manifest: { pluginId, version }
    } = validateProject(args[0])
    return { pluginId, package: communityPackage(pluginId), version }
  }
  if (command === 'pack' && args.length === 2) return packageDirectory(args[0], args[1], communityPolicy)
  if (command === 'verify') {
    const { positionals, values } = parseArgs({
      args,
      allowPositionals: true,
      options: { integrity: { type: 'string' } }
    })
    if (positionals.length !== 1) throw new Error(usage)
    return verifyPackage(positionals[0], communityPolicy, values.integrity)
  }
  throw new Error(usage)
}

run(process.argv.slice(2))
  .then((result) => {
    if (result) console.log(JSON.stringify(result, null, 2))
  })
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
