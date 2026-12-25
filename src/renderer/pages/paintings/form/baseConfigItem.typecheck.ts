import type { BaseConfigItem } from './baseConfigItem'

function acceptConfigItem(_item: BaseConfigItem): void {}

// @ts-expect-error slider defaults must be numeric
acceptConfigItem({ type: 'slider', key: 'strength', min: 0, max: 1, initialValue: '0.5' })

// @ts-expect-error sliders require both range bounds
acceptConfigItem({ type: 'slider', key: 'strength', initialValue: 0.5 })

// @ts-expect-error input fields cannot carry slider constraints
acceptConfigItem({ type: 'input', key: 'seed', min: 0, max: 10 })

// @ts-expect-error select fields require an option source
acceptConfigItem({ type: 'select', key: 'quality' })

// @ts-expect-error custom-size fields require their backing keys and validation
acceptConfigItem({ type: 'customSize', key: 'customSize' })

export function assertDiscriminatedFields(item: BaseConfigItem): void {
  if (item.type === 'slider') {
    item.initialValue satisfies number
    item.min satisfies number
    item.max satisfies number
  }

  if (item.type === 'select') {
    item.options
    item.initialValue satisfies string | undefined
  }

  if (item.type === 'customSize') {
    item.widthKey satisfies string
    item.heightKey satisfies string
    item.sizeKey satisfies string
    item.validation
  }
}
