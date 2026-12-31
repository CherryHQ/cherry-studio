import semver from 'semver'

import github from '../../plugins/github/plugin.json' with { type: 'json' }
import git from '../../plugins/vcs/plugin.json' with { type: 'json' }

export const gitVersion = git.version
export const githubVersion = github.version
export const firstUpdate = semver.inc(githubVersion, 'minor')
export const incompatible = semver.inc(firstUpdate, 'minor')
export const liveUpdate = semver.inc(incompatible, 'minor')
export const restartUpdate = semver.inc(liveUpdate, 'minor')
