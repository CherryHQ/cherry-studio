#!/usr/bin/env node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

import { communityPackage } from '@cherrystudio/agent-plugin-format/archive'

import { communityPolicy, packageDirectory, verifyPackage } from './archive'
import { initProject } from './init'
import { validateProject } from './project'
import { publishPackage } from './publish'

const usage = `Usage: cherry-plugin <command>
  init [directory] [--name owner.plugin] [--worker] [--page] [--changesets]
  build [--watch]
  validate <plugin.json | directory>
  pack <directory> <output.tgz>
  verify <archive.tgz> [--integrity sha512-...]
  publish <archive.tgz> [--integrity sha512-...] [--dry-run | --retry] [--previous plugin.json]
  release [--dry-run]`

async function buildProject(watch = false) {
  const { build } = await import('vite')
  await build({ mode: 'server', build: watch ? { watch: {} } : {} })
}

async function release(dryRun = false) {
  const {
    manifest: { pluginId, version }
  } = validateProject('.')
  await buildProject()
  const output = dryRun ? mkdtempSync(join(tmpdir(), 'cherry-dry-run-')) : 'releases'
  try {
    const path = join(output, `${pluginId}-${version}.tgz`)
    const { integrity } = await packageDirectory('dist', path, communityPolicy)
    if (!dryRun) console.error(`Retained ${path} (${integrity})`)
    return await publishPackage('.', path, { integrity, dryRun })
  } finally {
    if (dryRun) rmSync(output, { recursive: true, force: true })
  }
}

async function run([command, ...args]: string[]) {
  if (command === '--help' || command === '-h' || !command) return console.log(usage)
  if (command === 'init') {
    const { positionals, values } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        name: { type: 'string' },
        worker: { type: 'boolean' },
        page: { type: 'boolean' },
        changesets: { type: 'boolean' }
      }
    })
    if (positionals.length > 1) throw new Error(usage)
    return initProject(resolve(positionals[0] ?? '.'), values)
  }
  if (command === 'build') {
    const { values } = parseArgs({ args, options: { watch: { type: 'boolean' } } })
    return buildProject(values.watch)
  }
  if (command === 'release') {
    const { values } = parseArgs({ args, options: { 'dry-run': { type: 'boolean' } } })
    return release(values['dry-run'])
  }
  if (command === 'validate' && args.length === 1) {
    const {
      manifest: { pluginId, version }
    } = validateProject(args[0])
    return { pluginId, package: communityPackage(pluginId), version }
  }
  if (command === 'pack' && args.length === 2) return packageDirectory(args[0], args[1], communityPolicy)
  if (command === 'publish') {
    const { positionals, values } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        integrity: { type: 'string' },
        'dry-run': { type: 'boolean' },
        retry: { type: 'boolean' },
        previous: { type: 'string' }
      }
    })
    if (positionals.length !== 1 || (values['dry-run'] && values.retry)) throw new Error(usage)
    return publishPackage('.', positionals[0], {
      integrity: values.integrity,
      dryRun: values['dry-run'],
      retry: values.retry,
      previous: values.previous
    })
  }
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
