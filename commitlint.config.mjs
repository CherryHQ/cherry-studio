/** @type {import('@commitlint/types').UserConfig} */
export default {
  extends: ['@commitlint/config-conventional'],
  rules: {
    'type-enum': [
      2,
      'always',
      ['build', 'chore', 'ci', 'docs', 'feat', 'fix', 'hotfix', 'perf', 'refactor', 'revert', 'style', 'test']
    ],
    'scope-case': [2, 'always', 'kebab-case'],
    'subject-empty': [2, 'never'],
    'header-max-length': [2, 'always', 120]
  },
  ignores: [
    (message) => message.startsWith('Revert "'),
    (message) => message.startsWith('🤖 Daily Auto I18N'),
    (message) => /^Merge (?:pull request|branch|remote-tracking branch)/.test(message),
    (message) => /^chore: version packages(?:\s|$)/.test(message)
  ]
}
