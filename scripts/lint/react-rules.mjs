import react from '@eslint-react/eslint-plugin'

const { plugins } = react.configs['recommended-typescript']

export default {
  meta: { name: '@eslint-react' },
  rules: Object.fromEntries(
    Object.entries(plugins).flatMap(([namespace, { rules }]) => {
      const subplugin = namespace.split('/')[1]
      return Object.entries(rules).map(([name, rule]) => [subplugin ? `${subplugin}-${name}` : name, rule])
    })
  )
}
