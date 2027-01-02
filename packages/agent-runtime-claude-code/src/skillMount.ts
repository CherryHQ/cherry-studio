import type { CliSkillMountAdapter } from '@cherrystudio/agent-runtime/stdio'

/**
 * Claude Code native `--plugin-dir` skill mount adapter.
 * Stages `.claude-plugin/plugin.json` and symlinked skill folders via host-provided safe primitives.
 */
export const claudeSkillMountAdapter: CliSkillMountAdapter = {
  async prepareSkillMount(ctx, host) {
    if (ctx.skills.length === 0) {
      return { kind: 'mcp-gateway', reason: 'no-skills' }
    }
    const subPath = `claude-${ctx.digest}`
    const { rootPath } = await host.stageSessionSkillsDir(ctx.skills, `${subPath}/skills`)
    // `rootPath` is `<mountRoot>/<subPath>/skills`; plugin manifest sits at `<mountRoot>/<subPath>/.claude-plugin/plugin.json`.
    await host.writeSessionFile(
      `${subPath}/.claude-plugin/plugin.json`,
      `${JSON.stringify({ name: 'cherry-agent-skills' }, null, 2)}\n`
    )
    const pluginPath = rootPath.replace(/[\\/]+skills[\\/]*$/, '')
    return { kind: 'claude-plugin', pluginPath }
  }
}
