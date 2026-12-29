import type { Meta, StoryObj } from '@storybook/react'

import { genUiMeta, type GenUiStoryArgs } from './gen-ui-story'

const meta: Meta<GenUiStoryArgs<'TableRow'>> = {
  title: 'Gen UI/TableRow',
  tags: ['autodocs'],
  ...genUiMeta('TableRow', (row) => [
    {
      id: 'table',
      type: 'Table',
      props: {
        columns: [
          { key: 'name', label: 'Job', width: 'fill' },
          { key: 'state', label: 'Status', width: 'content' }
        ]
      },
      children: ['story']
    },
    { ...row, children: ['name', 'status'] },
    { id: 'name', type: 'Text', props: { text: 'Build' } },
    { id: 'status', type: 'Badge', props: { label: 'Passed', tone: 'success' } }
  ])
}

export default meta
export const Default: StoryObj<typeof meta> = { args: {} }
